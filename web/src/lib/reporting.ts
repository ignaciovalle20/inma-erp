import { createClient } from "@/lib/supabase/server";
import {
  getProjectCostStatus,
  getClients,
  getProjects,
  getBusinessAreas,
  getUserCompanies,
  getSession,
} from "@/lib/dal";
import {
  getConversionRate,
  getRateTable,
  type ReportCurrency,
} from "@/lib/exchangeRates";
import { selectAll } from "@/lib/pagination";
import { attributeSale, loadAttributionAllocations } from "@/lib/salesAttribution";
import {
  combineSummaries,
  convertOn,
  emptySummary,
  summarizeMoney,
  type MoneySummary,
} from "@/lib/multiCurrency";
import {
  generalNet,
  recurringExpensePeriodCost,
  type RecurringExpensePeriodCost,
} from "@/lib/recurringExpenses";

/**
 * Story 6.1: Monthly Result Report -- the shared calculation engine
 * Epic 6's later reports (6.2 especially) will also call. Computes a
 * single company's net sales, direct margin, and operating result for
 * one calendar month, purely from underlying documents -- never a
 * manually entered figure.
 *
 * All figures use `net_amount` (tax-excluded) on both sides --
 * recoverable VAT is never profit or expense, in this or any other
 * report in this file (`cost_allocations` are shares of net_amount too,
 * by SQL invariant, 20261101010000). A voided sales
 * document is excluded entirely; a `credit_note` is included but
 * subtracted, via `signedSalesAmount` -- `net_amount` itself is always
 * stored positive regardless of document_type. Direct costs are
 * `cost_documents` where `classification = 'direct'`; general costs
 * are `cost_documents` where `classification = 'general'` (summed by
 * total net_amount, not broken down by `cost_allocations` target --
 * that's Story 6.2's concern) plus the period's total
 * `personnel_costs.amount` (allocated or not -- at company level the
 * money is spent either way).
 *
 * `period` must be the first day of the month (e.g. "2026-09-01"),
 * matching `getProjectCostStatus`'s own convention and
 * `personnel_costs.period`'s check constraint.
 *
 * Mixed-currency documents within one company are out of scope (see
 * spec Decisions) -- every figure here is a plain sum in the company's
 * own currency, no conversion.
 */
/**
 * Story 6.6: a document's *effective* period for reporting is
 * `recognized_period` when a user has explicitly reassigned it, else
 * (the default, unchanged case) its own `document_date`'s month. Every
 * report figure (6.1-6.4) must use this consistently, or a reassigned
 * document would move in some reports but not others.
 *
 * Returns a PostgREST `.or()` filter string expressing that as a single
 * OR of two mutually exclusive cases:
 *   - `recognized_period` is null AND `document_date` falls in [start, end)
 *   - `recognized_period` itself falls in [start, end)
 * `start`/`end` are an inclusive/exclusive month range (see monthRange).
 * Pass `{ foreignTable: "cost_documents" }` as this filter's third
 * `.or()` argument when the query embeds `cost_documents` (e.g. via
 * `cost_allocations!inner`) rather than querying it directly.
 */
function effectivePeriodFilter(start: string, end: string): string {
  return (
    `and(recognized_period.is.null,document_date.gte.${start},document_date.lt.${end}),` +
    `and(recognized_period.gte.${start},recognized_period.lt.${end})`
  );
}

/**
 * H03 fix: `create_sales_document` rejects zero/negative line amounts
 * for every document_type (see the epic2/story1 review patch), so
 * `net_amount` is always stored positive -- a credit_note's amount
 * must be subtracted here at read time, or it inflates sales instead
 * of reducing them. Every other document_type (invoice, receipt,
 * manual) adds as before.
 */
function signedSalesAmount(row: {
  net_amount: number | string | null;
  document_type: string;
}): number {
  const amount = Number(row.net_amount ?? 0);
  return row.document_type === "credit_note" ? -amount : amount;
}

/**
 * Point 5 (docs/verificacion-contable-2026-10-04.md): a cost document that is
 * the Microsoft invoice of a month with an MS licenses pool is "cubierto por
 * pool" (cost_documents.covered_by_cost_pool_id, a computed column -- see
 * migration 20261004050000). The pool already carries that cost, so no
 * report adds the document again. Rows without the field (older fixtures)
 * count as not covered.
 */
function notCoveredByPool<T extends { covered_by_cost_pool_id?: string | null }>(row: T): boolean {
  return !row.covered_by_cost_pool_id;
}

/** Same rule for a cost_allocations row, through its cost document. */
function allocationNotCoveredByPool(row: {
  cost_documents?: { covered_by_cost_pool_id?: string | null } | { covered_by_cost_pool_id?: string | null }[] | null;
}): boolean {
  const document = Array.isArray(row.cost_documents) ? row.cost_documents[0] : row.cost_documents;
  return !document?.covered_by_cost_pool_id;
}

/**
 * An amount in some currency, with the exchange rate stored on its own
 * document (`exchange_rate`: units of the company's currency per unit of
 * `currency`, fixed when the document was created or imported -- see
 * migration 20261004030000) and the month it belongs to.
 */
type FxAmount = {
  amount: number;
  currency: string;
  rate: number | string | null | undefined;
  month: string;
  /** The document's own date (picks the USD rate); the month when there is none. */
  date?: string;
};

/**
 * Converts every figure into the company's currency
 * (docs/verificacion-contable-2026-10-04.md, P03 -> point 3): with the rate
 * stored on the document, never with whatever the month's snapshot says
 * today. A row without a stored rate (a source with no rate of its own, like
 * payroll, or a document whose date has no snapshot at all) uses the
 * snapshot of its date's month or the nearest earlier one (lib/multiCurrency.ts),
 * and only then the month's live rate; that rate is resolved once per
 * (currency, month) actually needed. When no rate exists, the amount is
 * excluded (not zeroed) and its month is reported in `pendingMonths`: the
 * caller must show the total as incomplete, never as a lower figure.
 *
 * `summarize` hands a list to the shared multi-currency helper with the very
 * rates `convert` used, so its local total always equals `sum`; it adds the
 * per-currency subtotals and the USD total.
 */
async function createConverter(companyCurrency: string, amounts: FxAmount[]) {
  const table = await getRateTable();
  const dateOf = (a: FxAmount) => a.date ?? a.month;
  const hasStoredRate = (a: FxAmount) => a.rate !== null && a.rate !== undefined;
  const tableRate = (a: FxAmount) => convertOn(table, 1, a.currency, companyCurrency, dateOf(a));
  const needsFallback = (a: FxAmount) =>
    a.currency !== companyCurrency && !hasStoredRate(a) && tableRate(a) === null;
  const pairs = new Set(amounts.filter(needsFallback).map((a) => `${a.currency}:${a.month}`));
  const fallback = new Map<string, number | null>();
  await Promise.all(
    [...pairs].map(async (pair) => {
      const [currency, month] = pair.split(":");
      fallback.set(
        pair,
        await getConversionRate(currency as ReportCurrency, companyCurrency as ReportCurrency, month),
      );
    }),
  );

  const rateFor = (a: FxAmount): number | null => {
    if (a.currency === companyCurrency) return 1;
    if (hasStoredRate(a)) return Number(a.rate);
    return tableRate(a) ?? fallback.get(`${a.currency}:${a.month}`) ?? null;
  };

  const pendingMonths = new Set<string>();
  const convert = (a: FxAmount): number => {
    // Nothing to convert (a billed cycle's revenue, a cost period's): never "pending".
    if (a.amount === 0) return 0;
    const rate = rateFor(a);
    if (rate === null) {
      pendingMonths.add(a.month);
      return 0;
    }
    return a.amount * rate;
  };
  /** Like convert, but null (not 0) when there is no rate: for a figure shown on its own. */
  const convertOrNull = (a: FxAmount): number | null => {
    if (a.amount === 0) return 0;
    if (rateFor(a) === null) {
      pendingMonths.add(a.month);
      return null;
    }
    return convert(a);
  };
  const sum = (list: FxAmount[]) => list.reduce((total, a) => total + convert(a), 0);
  const summarize = (list: FxAmount[]): MoneySummary =>
    summarizeMoney(
      list.map((a) => ({ amount: a.amount, currency: a.currency, date: dateOf(a), rateToLocal: rateFor(a) })),
      companyCurrency,
      table,
    );

  return { convert, convertOrNull, sum, summarize, pendingMonths };
}

/**
 * The headline figures of a month, each per currency and as a combined total
 * in the company's currency and in USD (lib/multiCurrency.ts). Margins are
 * the same subtractions as the figures in the company's currency.
 */
export type ResultSummaries = {
  netSales: MoneySummary;
  directCosts: MoneySummary;
  directMargin: MoneySummary;
  generalCosts: MoneySummary;
  operatingResult: MoneySummary;
};

function emptyResultSummaries(currency: string): ResultSummaries {
  return {
    netSales: emptySummary(currency),
    directCosts: emptySummary(currency),
    directMargin: emptySummary(currency),
    generalCosts: emptySummary(currency),
    operatingResult: emptySummary(currency),
  };
}

function resultSummaries(
  currency: string,
  netSales: MoneySummary,
  directCosts: MoneySummary,
  generalCosts: MoneySummary,
): ResultSummaries {
  const directMargin = combineSummaries(currency, [{ summary: netSales }, { summary: directCosts, sign: -1 }]);
  return {
    netSales,
    directCosts,
    directMargin,
    generalCosts,
    operatingResult: combineSummaries(currency, [{ summary: directMargin }, { summary: generalCosts, sign: -1 }]),
  };
}

/**
 * The readable text of a failed query (the Supabase client hands back an
 * object with .message; anything else is turned into text as it is).
 */
function errorText(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * The failed queries of a report as lines a person can read ("las ventas:
 * <message>"), and each one logged for the server. A report used to log the
 * error and add up whatever came back: the screen showed a normal-looking
 * figure with nothing saying part of it was missing (docs/plan-sistema-v3.md, B5).
 */
function failedQueries(queries: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [label, error] of Object.entries(queries)) {
    if (!error) continue;
    console.error(error);
    lines.push(`${label}: ${errorText(error)}`);
  }
  return lines;
}

/**
 * Recurring services in every report (docs/verificacion-contable-2026-10-04.md).
 *
 * One row per cycle that is invoiced or collected -- revenue is recognised
 * from a real action, never from a pending forecast. Recurring services are
 * not `trabajos`: their figures land on the client and area of the service,
 * and in the company's monthly result, never on a project.
 *
 * - Revenue: the cycle's amount, unless it is billed with invoices
 *   (confirmed sales_allocations, or the older sales_document_id link):
 *   those invoices are sales_documents rows every report already counts
 *   (split by allocation, lib/salesAttribution.ts), so the cycle's revenue
 *   would be counted twice.
 * - Cost of a pooled service (MS licenses): its share of the split supplier
 *   invoice, on the cycle (0 until the pool is split; never guessed).
 * - Cost of any other service: by COST PERIOD (recurring_service_cost_periods,
 *   20261020010000), independent of how the service is sold -- each month for
 *   a cost paid monthly, each anniversary for one paid yearly. A period counts
 *   its confirmed purchase invoices (cost_service_allocations, each with its
 *   own document's stored rate), else its expected amount (the fixed cost, an
 *   estimate, with the period's stored rate), in the period's month, on the
 *   service's client and area. An annual sale is still counted whole in its
 *   cycle's month: only the cost follows its own calendar. Those invoices are
 *   never also a general cost (generalNet).
 * - Month of a cycle: a billed cycle follows its (first) invoice
 *   (recognized_period, else document_date); otherwise the month it was
 *   invoiced (invoiced_at), else its due date, else its period.
 * - Currency: revenue carries the cycle's stored rate; a pool share carries
 *   the pool's (point 3).
 */
type RecurringLedgerRow = {
  month: string;
  clientId: string;
  areaId: string | null;
  revenue: FxAmount;
  costs: FxAmount[];
  /** What the row is, for the drill-down list of the month (getRecurringMonthDetail). */
  source: RecurringLedgerSource;
};

/**
 * Where a ledger row comes from: a sale cycle, a cost period of a service, or
 * an MS pool share. Only for showing the row; the figures above are the math.
 */
export type RecurringLedgerSource = {
  kind: "cycle" | "cost_period" | "pool_share";
  serviceId: string | null;
  serviceName: string | null;
  clientName: string | null;
  /** The cycle's / cost period's / pool's own period ("YYYY-MM-DD"). */
  period: string;
  /** The cycle's state (invoiced / collected); null for costs. */
  status: string | null;
  /** True when the cycle is billed with invoices: its revenue is in those sales documents. */
  billedWithInvoice: boolean;
};

type RecurringOccurrenceRecord = {
  id?: string;
  status?: string;
  recurring_service_id?: string;
  amount: number | string;
  currency: string;
  exchange_rate?: number | string | null;
  period: string;
  invoiced_at: string | null;
  invoice_due_date: string | null;
  sales_document_id: string | null;
  sales_documents:
    | { document_date: string; recognized_period: string | null }
    | { document_date: string; recognized_period: string | null }[]
    | null;
  /** Invoices allocated to the period (sales_allocations, the source of truth). */
  sales_allocations?:
    | {
        status: string;
        sales_documents:
          | { document_date: string; recognized_period: string | null; voided?: boolean }
          | { document_date: string; recognized_period: string | null; voided?: boolean }[]
          | null;
      }[]
    | null;
  recurring_services:
    | RecurringServiceRecord
    | RecurringServiceRecord[]
    | null;
};

type RecurringServiceRecord = {
  client_id: string;
  business_area_id: string | null;
  uses_cost_pool: boolean;
  /** Only to name the row in the drill-down. */
  name?: string | null;
  clients?: { name: string | null } | { name: string | null }[] | null;
};

function serviceSource(
  service: RecurringServiceRecord | null,
  serviceId: string | null | undefined,
): Pick<RecurringLedgerSource, "serviceId" | "serviceName" | "clientName"> {
  return {
    serviceId: serviceId ?? null,
    serviceName: service?.name ?? null,
    clientName: firstOf(service?.clients)?.name ?? null,
  };
}

// recurring_services' name and client name only label the drill-down rows.
const SERVICE_COLUMNS = "client_id, business_area_id, uses_cost_pool, name, clients(name)";

const RECURRING_LEDGER_COLUMNS =
  `id, status, recurring_service_id, amount, currency, exchange_rate, period, invoiced_at, invoice_due_date, sales_document_id, sales_documents(document_date, recognized_period), sales_allocations(status, sales_documents(document_date, recognized_period, voided)), recurring_services!inner(company_id, ${SERVICE_COLUMNS})`;

type CostPeriodDocument = { currency: string; exchange_rate?: number | string | null; document_date: string };

type RecurringCostPeriodRecord = {
  recurring_service_id?: string;
  period: string;
  expected_amount: number | string;
  currency: string;
  exchange_rate?: number | string | null;
  recurring_services: RecurringServiceRecord | RecurringServiceRecord[] | null;
  cost_service_allocations?:
    | { amount: number | string; status: string; cost_documents: CostPeriodDocument | CostPeriodDocument[] | null }[]
    | null;
};

const RECURRING_COST_PERIOD_COLUMNS =
  `recurring_service_id, period, expected_amount, currency, exchange_rate, recurring_services!inner(company_id, ${SERVICE_COLUMNS}), cost_service_allocations(amount, status, cost_documents(currency, exchange_rate, document_date))`;

/**
 * A cost document's part that is still a general cost (lib/recurringExpenses.ts
 * generalNet): its net minus what is allocated to recurring service cost
 * periods (service_allocated_amount) -- that part is already the services'
 * cost --, minus what the technician charges it backs carry
 * (technician_linked_amount, 20261028010000) -- each charge's own cost counts
 * in its job and in the month of the charge -- and minus a recurring expense
 * period it is linked to (recurring_expense_linked_amount, 20261219010000) --
 * that period counts it. Every cost_documents query of a report selects
 * COST_DOCUMENT_REPORT_COLUMNS so the three are always there.
 */
const COST_DOCUMENT_REPORT_COLUMNS =
  "net_amount, classification, currency, exchange_rate, document_date, recognized_period, covered_by_cost_pool_id, service_allocated_amount, technician_linked_amount, recurring_expense_linked_amount";

/**
 * Recurring expenses (gastos recurrentes operativos, 20261219010000): one
 * row per period that adds to its month's GENERAL costs -- the linked
 * invoice, else the amount confirmed without one, else the expected amount
 * (an estimate); a voided period adds nothing (lib/recurringExpenses.ts).
 * The month is always the period's own, like the services' cost periods.
 */
type RecurringExpenseLedgerRow = {
  month: string;
  cost: FxAmount;
  /** The period's expected amount (its own currency and rate): the "esperado" total. */
  expected: FxAmount;
  basis: RecurringExpensePeriodCost["basis"];
  source: RecurringExpenseSource;
};

export type RecurringExpenseSource = {
  periodId: string;
  expenseId: string;
  description: string;
  category: string | null;
  supplierName: string | null;
  /** "YYYY-MM-01" */
  period: string;
  status: string;
  expectedAmount: number;
  confirmedAmount: number | null;
  /** The period's own currency (expected / confirmed). */
  periodCurrency: string;
  costDocumentId: string | null;
  documentLabel: string | null;
};

type RecurringExpensePeriodRecord = {
  id: string;
  recurring_expense_id: string;
  period: string;
  status: string;
  expected_amount: number | string;
  confirmed_amount: number | string | null;
  currency: string;
  exchange_rate: number | string | null;
  cost_document_id: string | null;
  cost_documents:
    | {
        net_amount: number | string | null;
        currency: string;
        exchange_rate: number | string | null;
        document_date: string;
        source_document_type?: string | null;
        document_number?: string | null;
      }
    | null;
  recurring_expenses:
    | { description: string; category: string | null; suppliers: { name: string | null } | null }
    | null;
};

const RECURRING_EXPENSE_PERIOD_COLUMNS =
  "id, recurring_expense_id, period, status, expected_amount, confirmed_amount, currency, exchange_rate, cost_document_id, cost_documents(net_amount, currency, exchange_rate, document_date, source_document_type, document_number), recurring_expenses(description, category, suppliers(name))";

function toRecurringExpenseLedgerRows(records: RecurringExpensePeriodRecord[]): RecurringExpenseLedgerRow[] {
  const rows: RecurringExpenseLedgerRow[] = [];
  for (const record of records) {
    const month = monthKey(record.period);
    const expense = firstOf(record.recurring_expenses);
    const document = firstOf(record.cost_documents);
    const source: RecurringExpenseSource = {
      periodId: record.id,
      expenseId: record.recurring_expense_id,
      description: expense?.description ?? "Gasto recurrente",
      category: expense?.category ?? null,
      supplierName: firstOf(expense?.suppliers)?.name ?? null,
      period: record.period,
      status: record.status,
      expectedAmount: Number(record.expected_amount ?? 0),
      confirmedAmount:
        record.confirmed_amount === null || record.confirmed_amount === undefined ? null : Number(record.confirmed_amount),
      periodCurrency: record.currency,
      costDocumentId: record.cost_document_id,
      documentLabel: document
        ? [document.source_document_type, document.document_number].filter(Boolean).join(" ") || null
        : null,
    };
    const cost = recurringExpensePeriodCost(record);
    rows.push({
      month,
      cost: cost
        ? { amount: cost.amount, currency: cost.currency, rate: cost.rate, month, date: cost.date }
        : { amount: 0, currency: record.currency, rate: record.exchange_rate, month, date: record.period },
      expected: {
        amount: Number(record.expected_amount ?? 0),
        currency: record.currency,
        rate: record.exchange_rate,
        month,
        date: record.period,
      },
      basis: cost?.basis ?? "estimated",
      source,
    });
  }
  return rows;
}

/** The company's recurring expense periods of [from, to) (months "YYYY-MM-01"). */
async function recurringExpenseLedgerQuery(
  supabase: Awaited<ReturnType<typeof createClient>>,
  companyId: string,
  from: string,
  to: string,
): Promise<{ data: RecurringExpenseLedgerRow[]; error: unknown }> {
  const { data, error } = await selectAll(
    supabase
      .from("recurring_expense_periods")
      .select(RECURRING_EXPENSE_PERIOD_COLUMNS)
      .eq("company_id", companyId)
      .gte("period", from)
      .lt("period", to),
  );
  return {
    data: toRecurringExpenseLedgerRows((data ?? []) as unknown as RecurringExpensePeriodRecord[]),
    error,
  };
}

/** The ledger's figures that count (a voided period adds nothing). */
function expenseAmounts(rows: RecurringExpenseLedgerRow[]): FxAmount[] {
  return rows.filter((row) => row.source.status !== "voided" && row.cost.amount !== 0).map((row) => row.cost);
}

function estimatedExpenseAmounts(rows: RecurringExpenseLedgerRow[]): FxAmount[] {
  return rows
    .filter((row) => row.source.status !== "voided" && row.basis === "estimated" && row.cost.amount !== 0)
    .map((row) => row.cost);
}

/** One ledger row per cost period of a non-pooled service (see the comment above). */
function toCostPeriodLedgerRows(records: RecurringCostPeriodRecord[]): RecurringLedgerRow[] {
  const rows: RecurringLedgerRow[] = [];
  for (const record of records) {
    const service = firstOf(record.recurring_services);
    if (!service || service.uses_cost_pool) continue;
    const month = monthKey(record.period);
    const confirmed = (record.cost_service_allocations ?? []).filter((allocation) => allocation.status === "confirmed");
    const costs: FxAmount[] =
      confirmed.length > 0
        ? confirmed.map((allocation) => {
            const document = firstOf(allocation.cost_documents);
            return {
              amount: Number(allocation.amount ?? 0),
              currency: document?.currency ?? record.currency,
              rate: document?.exchange_rate ?? null,
              month,
              date: document?.document_date ?? record.period,
            };
          })
        : [
            {
              amount: Number(record.expected_amount ?? 0),
              currency: record.currency,
              rate: record.exchange_rate ?? null,
              month,
              date: record.period,
            },
          ];
    rows.push({
      month,
      clientId: service.client_id,
      areaId: service.business_area_id,
      revenue: { amount: 0, currency: record.currency, rate: record.exchange_rate ?? null, month, date: record.period },
      costs,
      source: {
        kind: "cost_period",
        ...serviceSource(service, record.recurring_service_id),
        period: record.period,
        status: null,
        billedWithInvoice: false,
      },
    });
  }
  return rows;
}

function firstOf<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function toRecurringLedgerRows(records: RecurringOccurrenceRecord[]): RecurringLedgerRow[] {
  const rows: RecurringLedgerRow[] = [];
  for (const record of records) {
    const service = firstOf(record.recurring_services);
    if (!service) continue;
    // Billed with invoices: by its confirmed allocations (a period can have
    // several invoices; it lands with the first one). A cycle linked the old
    // way (sales_document_id, no allocation) keeps that invoice.
    const allocatedDates = (record.sales_allocations ?? [])
      .filter((allocation) => allocation.status === "confirmed")
      .map((allocation) => firstOf(allocation.sales_documents))
      .filter((doc): doc is { document_date: string; recognized_period: string | null; voided?: boolean } =>
        Boolean(doc && !doc.voided),
      )
      .map((doc) => doc.recognized_period ?? doc.document_date)
      .sort();
    const legacyInvoice = record.sales_document_id ? firstOf(record.sales_documents) : null;
    const invoice =
      allocatedDates.length > 0
        ? { date: allocatedDates[0] }
        : legacyInvoice
          ? { date: legacyInvoice.recognized_period ?? legacyInvoice.document_date }
          : null;
    const date = invoice
      ? invoice.date
      : (record.invoiced_at ?? record.invoice_due_date ?? record.period);
    if (!date) continue;

    const month = monthKey(date);
    const own = { currency: record.currency, rate: record.exchange_rate ?? null, month, date };
    // No cost rides on the cycle: a pooled service's share is counted in the
    // pool's month (toPoolShareLedgerRows), every other service's cost by its
    // cost periods (toCostPeriodLedgerRows).
    rows.push({
      month,
      clientId: service.client_id,
      areaId: service.business_area_id,
      revenue: { ...own, amount: invoice ? 0 : Number(record.amount ?? 0) },
      costs: [],
      source: {
        kind: "cycle",
        ...serviceSource(service, record.recurring_service_id),
        period: record.period,
        status: record.status ?? null,
        billedWithInvoice: Boolean(invoice),
      },
    });
  }
  return rows;
}

type PoolShareRecord = {
  allocated_amount: number | string;
  currency: string;
  recurring_service_cost_pools:
    | { company_id: string; period: string; exchange_rate: number | string | null }
    | { company_id: string; period: string; exchange_rate: number | string | null }[]
    | null;
  recurring_service_occurrences: PoolShareOccurrence | PoolShareOccurrence[] | null;
};

type PoolShareOccurrence = {
  recurring_service_id?: string;
  recurring_services: RecurringServiceRecord | RecurringServiceRecord[] | null;
};

const POOL_SHARE_COLUMNS =
  `allocated_amount, currency, recurring_service_cost_pools!inner(company_id, period, exchange_rate), recurring_service_occurrences!inner(recurring_service_id, recurring_services(${SERVICE_COLUMNS}))`;

/**
 * The MS licenses pool's cost (fix-math 2026-11, point 1): each share in the
 * POOL's month -- the month of the supplier's invoice, the one the pool
 * replaces in the reports -- on the client and area of its service, whatever
 * the state of the sale cycle. It used to ride on the cycle and only count
 * once the cycle was invoiced or collected, in the invoice's month: the
 * supplier's invoice was already left out, so until then the cost was in no
 * month, and a cycle never invoiced lost it for good. Every share counts, so
 * a month's shares add up exactly to the invoice.
 */
function toPoolShareLedgerRows(records: PoolShareRecord[]): RecurringLedgerRow[] {
  const rows: RecurringLedgerRow[] = [];
  for (const record of records) {
    const pool = firstOf(record.recurring_service_cost_pools);
    const occurrence = firstOf(record.recurring_service_occurrences);
    const service = occurrence ? firstOf(occurrence.recurring_services) : null;
    if (!pool) continue;
    const month = monthKey(pool.period);
    const amount = Number(record.allocated_amount ?? 0);
    rows.push({
      month,
      clientId: service?.client_id ?? "",
      areaId: service?.business_area_id ?? null,
      revenue: { amount: 0, currency: record.currency, rate: pool.exchange_rate ?? null, month, date: pool.period },
      costs: [{ amount, currency: record.currency, rate: pool.exchange_rate ?? null, month, date: pool.period }],
      source: {
        kind: "pool_share",
        ...serviceSource(service, occurrence?.recurring_service_id),
        period: pool.period,
        status: null,
        billedWithInvoice: false,
      },
    });
  }
  return rows;
}

/**
 * The company's whole recurring ledger: invoiced/collected cycles (revenue),
 * MS pool shares (in the pool's month) and cost periods (every other
 * service's cost). Callers keep the months they need.
 */
async function recurringLedgerQuery(
  supabase: Awaited<ReturnType<typeof createClient>>,
  companyId: string,
): Promise<{ data: RecurringLedgerRow[]; error: unknown }> {
  const [occurrences, costPeriods, poolShares] = await Promise.all([
    selectAll(supabase
      .from("recurring_service_occurrences")
      .select(RECURRING_LEDGER_COLUMNS)
      .eq("recurring_services.company_id", companyId)
      .in("status", ["invoiced", "collected"])),
    selectAll(supabase
      .from("recurring_service_cost_periods")
      .select(RECURRING_COST_PERIOD_COLUMNS)
      .eq("company_id", companyId)),
    selectAll(supabase
      .from("recurring_service_cost_allocations")
      .select(POOL_SHARE_COLUMNS)
      .eq("recurring_service_cost_pools.company_id", companyId)),
  ]);
  return {
    data: [
      ...toRecurringLedgerRows((occurrences.data ?? []) as RecurringOccurrenceRecord[]),
      ...toCostPeriodLedgerRows((costPeriods.data ?? []) as RecurringCostPeriodRecord[]),
      ...toPoolShareLedgerRows((poolShares.data ?? []) as unknown as PoolShareRecord[]),
    ],
    error: occurrences.error ?? costPeriods.error ?? poolShares.error ?? null,
  };
}

/** The ledger's revenue figures (a row with none -- billed cycle, cost period -- adds nothing). */
function ledgerRevenue(rows: RecurringLedgerRow[]): FxAmount[] {
  return rows.map((row) => row.revenue).filter((amount) => amount.amount !== 0);
}

export type MonthlyResult = {
  netSales: number;
  directCosts: number;
  directMargin: number;
  generalCosts: number;
  // Story 6.4: generalCosts' own two components, broken out for the
  // drill-down link -- generalCosts blends cost_documents
  // (classification='general', linkable to a filtered cost list) with
  // personnel_costs (not linkable to an aggregate list, see spec
  // Decisions). generalCostDocuments + generalPersonnelCosts ===
  // generalCosts always; this never changes the totals, only exposes
  // the split that already existed inside the calculation.
  generalCostDocuments: number;
  generalPersonnelCosts: number;
  /**
   * Recurring expenses of the month (gastos recurrentes, 20261219010000):
   * the third component of generalCosts --
   * generalCostDocuments + generalPersonnelCosts + generalRecurringExpenses
   * === generalCosts. A linked invoice is here and NOT in
   * generalCostDocuments (generalNet).
   */
  generalRecurringExpenses: number;
  /** The part of generalRecurringExpenses that is still an estimate (no invoice, not confirmed). */
  generalRecurringExpensesEstimated: number;
  operatingResult: number;
  pendingProjectCount: number;
  /**
   * true when at least one of the underlying queries returned an error
   * (network, RLS, timeout, ...). The figures above still sum whatever
   * rows *did* come back -- never a guess -- so a `true` here means the
   * total may be understated, not that it is necessarily wrong. Never
   * infer this from the figures being zero; a legitimately empty month
   * also produces zero and must NOT set this flag.
   */
  hasError: boolean;
  /** What failed, in words, when hasError is true (shown by the screen, not only "something failed"). */
  errors?: string[];
  /**
   * H02 fix: true when a sales/cost/personnel document carried a
   * currency other than the company's own and no conversion rate could
   * be resolved for this period -- that document's amount was excluded
   * (not zeroed) from every figure above, so they may be understated.
   * Never inferred from the figures themselves; a legitimately
   * currency-uniform, fully-resolved month also looks like `false`.
   */
  currencyConversionPending: boolean;
  /**
   * Recurring services recognised this month (see toRecurringLedgerRows):
   * already included in netSales and directCosts -- broken out so the
   * screens can show them, never added a second time.
   */
  recurringRevenue: number;
  recurringCosts: number;
  /** The same figures per currency and in local currency + USD (see ResultSummaries). */
  summaries: ResultSummaries;
};

export async function computeMonthlyResult(
  companyId: string,
  period: string,
): Promise<MonthlyResult> {
  const user = await getSession();

  const zero: MonthlyResult = {
    netSales: 0,
    directCosts: 0,
    directMargin: 0,
    generalCosts: 0,
    generalCostDocuments: 0,
    generalPersonnelCosts: 0,
    generalRecurringExpenses: 0,
    generalRecurringExpensesEstimated: 0,
    operatingResult: 0,
    pendingProjectCount: 0,
    hasError: false,
    currencyConversionPending: false,
    recurringRevenue: 0,
    recurringCosts: 0,
    summaries: emptyResultSummaries("?"),
  };

  if (!user) {
    return zero;
  }

  const supabase = await createClient();

  const periodDate = new Date(period);
  const monthStart = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth(), 1),
  );
  const monthEnd = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth() + 1, 1),
  );
  const monthStartStr = monthStart.toISOString().slice(0, 10);
  const monthEndStr = monthEnd.toISOString().slice(0, 10);

  let projectStatusError: unknown = null;

  const [
    { data: companyRow, error: companyError },
    { data: salesRows, error: salesError },
    { data: costRows, error: costError },
    { data: personnelIdRows, error: personnelIdError },
    projectsWithStatus,
    { data: recurringRecords, error: recurringError },
    { data: expenseRecords, error: expenseError },
  ] = await Promise.all([
    supabase.from("companies").select("currency").eq("id", companyId).maybeSingle(),
    selectAll(supabase
      .from("sales_documents")
      .select("net_amount, document_type, currency, exchange_rate, document_date, recognized_period")
      .eq("company_id", companyId)
      .eq("voided", false)
      .or(effectivePeriodFilter(monthStartStr, monthEndStr))),
    selectAll(supabase
      .from("cost_documents")
      .select(COST_DOCUMENT_REPORT_COLUMNS)
      .eq("company_id", companyId)
      .or(effectivePeriodFilter(monthStartStr, monthEndStr))),
    supabase.from("personnel").select("id").eq("company_id", companyId),
    getProjectCostStatus(companyId, monthStartStr).catch((error: unknown) => {
      projectStatusError = error;
      return [];
    }),
    recurringLedgerQuery(supabase, companyId),
    recurringExpenseLedgerQuery(supabase, companyId, monthStartStr, monthEndStr),
  ]);

  // Falls back to a currency no company can actually have (the check
  // constraint only allows CLP/UYU/USD) only if the company row itself
  // couldn't be read -- RLS/membership already guarantee it exists for
  // every real caller, so this path is unreachable in practice; it
  // just avoids treating every document as "same currency" by guessing.
  const companyCurrency = (companyRow?.currency ?? "?") as string;

  const personnelIds = (personnelIdRows ?? []).map((row) => row.id);

  let personnelRows: { amount: number | string; currency: string }[] = [];
  let personnelError: unknown = null;
  if (personnelIds.length > 0) {
    const { data, error } = await selectAll(supabase
      .from("personnel_costs")
      .select("amount, currency")
      .in("personnel_id", personnelIds)
      .eq("period", monthStartStr));

    // Reported with the rest below (failedQueries logs it and puts it on screen).
    personnelError = error;
    personnelRows = data ?? [];
  }

  const errors = failedQueries({
    "la empresa": companyError,
    "las ventas": salesError,
    "los costos": costError,
    "el personal": personnelIdError,
    "el costo del personal": personnelError,
    "el estado de costo de los proyectos": projectStatusError,
    "los servicios recurrentes": recurringError,
    "los gastos recurrentes": expenseError,
  });
  const hasError = errors.length > 0;

  const inMonth = (
    amount: number,
    currency: string,
    rate?: number | string | null,
    date?: string | null,
  ): FxAmount => ({
    amount,
    currency,
    rate: rate ?? null,
    month: monthStartStr,
    date: date ?? monthStartStr,
  });

  const recurringRows = (recurringRecords ?? []).filter((row) => row.month === monthStartStr);
  const recurringRevenueAmounts = ledgerRevenue(recurringRows);
  const recurringCostAmounts = recurringRows.flatMap((row) => row.costs);
  const salesAmounts = (salesRows ?? []).map((row) =>
    inMonth(signedSalesAmount(row), row.currency, row.exchange_rate, row.document_date),
  );
  // A purchase invoice allocated to services counts there (cost periods),
  // only its remainder as a general cost.
  const costAmounts = (classification: string) =>
    (costRows ?? [])
      .filter(notCoveredByPool)
      .filter((row) => row.classification === classification)
      .map((row) => inMonth(generalNet(row), row.currency, row.exchange_rate, row.document_date))
      .filter((amount) => amount.amount !== 0);
  const directCostAmounts = costAmounts("direct");
  const generalCostAmounts = costAmounts("general");
  // Payroll has no rate of its own: always the month's.
  const personnelAmounts = personnelRows.map((row) => inMonth(Number(row.amount ?? 0), row.currency));
  // Recurring expenses: each period once (invoice / confirmed / estimate).
  const expenseRows = (expenseRecords ?? []).filter((row) => row.month === monthStartStr);
  const recurringExpenseAmounts = expenseAmounts(expenseRows);

  const fx = await createConverter(companyCurrency, [
    ...recurringRevenueAmounts,
    ...recurringCostAmounts,
    ...salesAmounts,
    ...directCostAmounts,
    ...generalCostAmounts,
    ...personnelAmounts,
    ...recurringExpenseAmounts,
  ]);

  const recurringRevenue = fx.sum(recurringRevenueAmounts);
  const recurringCosts = fx.sum(recurringCostAmounts);
  const netSales = fx.sum(salesAmounts) + recurringRevenue;

  // A recurring service's cost (fixed cost, or its share of the MS invoice)
  // is direct: it belongs to one client's sale, like a job's own costs.
  const directCosts = fx.sum(directCostAmounts) + recurringCosts;
  const generalCostDocuments = fx.sum(generalCostAmounts);
  const personnelCosts = fx.sum(personnelAmounts);
  const generalRecurringExpenses = fx.sum(recurringExpenseAmounts);
  const generalRecurringExpensesEstimated = fx.sum(estimatedExpenseAmounts(expenseRows));
  const currencyConversionPending = fx.pendingMonths.size > 0;

  const generalCosts = generalCostDocuments + personnelCosts + generalRecurringExpenses;
  const directMargin = netSales - directCosts;
  const operatingResult = directMargin - generalCosts;

  const pendingProjectCount = projectsWithStatus.filter(
    (project) => project.cost_status === "pending",
  ).length;

  return {
    netSales,
    directCosts,
    directMargin,
    generalCosts,
    generalCostDocuments,
    generalPersonnelCosts: personnelCosts,
    generalRecurringExpenses,
    generalRecurringExpensesEstimated,
    operatingResult,
    pendingProjectCount,
    hasError,
    errors,
    currencyConversionPending,
    recurringRevenue,
    recurringCosts,
    summaries: resultSummaries(
      companyCurrency,
      fx.summarize([...salesAmounts, ...recurringRevenueAmounts]),
      fx.summarize([...directCostAmounts, ...recurringCostAmounts]),
      fx.summarize([...generalCostAmounts, ...personnelAmounts, ...recurringExpenseAmounts]),
    ),
  };
}

/** One figure of the recurring drill-down: a cycle's revenue or one cost of a service. */
export type RecurringMonthLine = RecurringLedgerSource & {
  amount: number;
  currency: string;
  /** In the company's currency, with the very rate the report used; null when there is none. */
  converted: number | null;
};

export type RecurringMonthDetail = {
  currency: string;
  /** Cycles whose revenue counts on their own (no invoice): Σ converted = MonthlyResult.recurringRevenue. */
  revenue: RecurringMonthLine[];
  /** Services' costs of the month: Σ converted = MonthlyResult.recurringCosts. */
  costs: RecurringMonthLine[];
  revenueTotal: number;
  costTotal: number;
  /** Cycles of the month billed with invoices: their revenue is in those sales documents, not here. */
  billedWithInvoice: RecurringLedgerSource[];
  currencyConversionPending: boolean;
  hasError: boolean;
  errors: string[];
};

/**
 * The drill-down of the recurring part of a month (the "Servicios
 * recurrentes" rows of the monthly result): every cycle and cost the report
 * added, from the same ledger (recurringLedgerQuery) and with the same rates,
 * so its totals are exactly MonthlyResult.recurringRevenue / recurringCosts.
 * The sales list cannot show them: a cycle without an invoice is no sales
 * document.
 */
export async function getRecurringMonthDetail(
  companyId: string,
  period: string,
): Promise<RecurringMonthDetail> {
  const empty: RecurringMonthDetail = {
    currency: "?",
    revenue: [],
    costs: [],
    revenueTotal: 0,
    costTotal: 0,
    billedWithInvoice: [],
    currencyConversionPending: false,
    hasError: false,
    errors: [],
  };
  const user = await getSession();
  if (!user) return empty;

  const supabase = await createClient();
  const monthStartStr = monthKey(period);
  const [{ data: companyRow, error: companyError }, { data: ledger, error: ledgerError }] = await Promise.all([
    supabase.from("companies").select("currency").eq("id", companyId).maybeSingle(),
    recurringLedgerQuery(supabase, companyId),
  ]);
  const errors = failedQueries({ "la empresa": companyError, "los servicios recurrentes": ledgerError });
  const currency = (companyRow?.currency ?? "?") as string;

  const rows = (ledger ?? []).filter((row) => row.month === monthStartStr);
  const revenueAmounts = ledgerRevenue(rows);
  const costAmounts = rows.flatMap((row) => row.costs);
  const fx = await createConverter(currency, [...revenueAmounts, ...costAmounts]);

  const line = (row: RecurringLedgerRow, amount: FxAmount): RecurringMonthLine => ({
    ...row.source,
    amount: amount.amount,
    currency: amount.currency,
    converted: fx.convertOrNull(amount),
  });
  const byName = (a: RecurringMonthLine, b: RecurringMonthLine) =>
    (a.clientName ?? "").localeCompare(b.clientName ?? "", "es") ||
    (a.serviceName ?? "").localeCompare(b.serviceName ?? "", "es");

  const revenue = rows.filter((row) => row.revenue.amount !== 0).map((row) => line(row, row.revenue)).sort(byName);
  const costs = rows
    .flatMap((row) => row.costs.filter((amount) => amount.amount !== 0).map((amount) => line(row, amount)))
    .sort(byName);

  return {
    currency,
    revenue,
    costs,
    revenueTotal: fx.sum(revenueAmounts),
    costTotal: fx.sum(costAmounts),
    billedWithInvoice: rows
      .filter((row) => row.source.kind === "cycle" && row.source.billedWithInvoice)
      .map((row) => row.source),
    currencyConversionPending: fx.pendingMonths.size > 0,
    hasError: errors.length > 0,
    errors,
  };
}

/** One period of the recurring expenses drill-down, with the figure the report added. */
export type RecurringExpenseMonthLine = RecurringExpenseSource & {
  basis: RecurringExpensePeriodCost["basis"] | "voided";
  /** What the period adds, in `currency` (the invoice's for a linked one); 0 when voided. */
  amount: number;
  currency: string;
  /** In the company's currency with the report's rate; null when there is none. */
  converted: number | null;
};

export type RecurringExpenseMonthDetail = {
  currency: string;
  lines: RecurringExpenseMonthLine[];
  /** Σ converted = MonthlyResult.generalRecurringExpenses. */
  total: number;
  /** Expected amount of every period that is not voided. */
  expectedTotal: number;
  /** Confirmed without an invoice. */
  confirmedTotal: number;
  /** Linked invoices. */
  realTotal: number;
  /** Still an estimate. */
  estimatedTotal: number;
  currencyConversionPending: boolean;
  hasError: boolean;
  errors: string[];
};

/**
 * The recurring expenses of a month (the "Gastos recurrentes" row of the
 * general costs, and the module's month view): every period with what it
 * adds, from the same ledger and rates as computeMonthlyResult, so `total`
 * is exactly MonthlyResult.generalRecurringExpenses.
 */
export async function getRecurringExpenseMonthDetail(
  companyId: string,
  period: string,
): Promise<RecurringExpenseMonthDetail> {
  const empty: RecurringExpenseMonthDetail = {
    currency: "?",
    lines: [],
    total: 0,
    expectedTotal: 0,
    confirmedTotal: 0,
    realTotal: 0,
    estimatedTotal: 0,
    currencyConversionPending: false,
    hasError: false,
    errors: [],
  };
  const user = await getSession();
  if (!user) return empty;

  const supabase = await createClient();
  const monthStartStr = monthKey(period);
  const { end } = monthRange(monthStartStr);
  const [{ data: companyRow, error: companyError }, { data: ledger, error: ledgerError }] = await Promise.all([
    supabase.from("companies").select("currency").eq("id", companyId).maybeSingle(),
    recurringExpenseLedgerQuery(supabase, companyId, monthStartStr, end),
  ]);
  const errors = failedQueries({ "la empresa": companyError, "los gastos recurrentes": ledgerError });
  const currency = (companyRow?.currency ?? "?") as string;

  const rows = (ledger ?? []).filter((row) => row.month === monthStartStr);
  const counted = rows.filter((row) => row.source.status !== "voided");
  const amounts = expenseAmounts(rows);
  const fx = await createConverter(currency, [...amounts, ...counted.map((row) => row.expected)]);
  const sumOf = (basis: RecurringExpensePeriodCost["basis"]) =>
    fx.sum(counted.filter((row) => row.basis === basis).map((row) => row.cost));

  const lines: RecurringExpenseMonthLine[] = rows
    .map((row) => {
      const voided = row.source.status === "voided";
      return {
        ...row.source,
        basis: voided ? ("voided" as const) : row.basis,
        amount: voided ? 0 : row.cost.amount,
        currency: row.cost.currency,
        converted: voided ? 0 : fx.convertOrNull(row.cost),
      };
    })
    .sort(
      (a, b) =>
        (a.category ?? "").localeCompare(b.category ?? "", "es") ||
        a.description.localeCompare(b.description, "es"),
    );

  return {
    currency,
    lines,
    total: fx.sum(amounts),
    expectedTotal: fx.sum(counted.map((row) => row.expected)),
    confirmedTotal: sumOf("confirmed"),
    realTotal: sumOf("invoice"),
    estimatedTotal: sumOf("estimated"),
    currencyConversionPending: fx.pendingMonths.size > 0,
    hasError: errors.length > 0,
    errors,
  };
}

/**
 * Redesign helper: last `months` calendar months of computeMonthlyResult,
 * oldest first, ending at `period`. Same math as computeMonthlyResult
 * (used for a single month elsewhere, e.g. the consolidated report),
 * but fetches each underlying table once for the whole range and
 * buckets rows by month in memory, instead of re-querying per month --
 * calling computeMonthlyResult `months` times fanned out into
 * `months` x ~5 round trips (plus computeMonthlyResult's own nested
 * getProjectCostStatus call, itself 2 more) for the dashboard's
 * 12-month chart alone.
 */
export type MonthlySeriesPoint = MonthlyResult & { period: string };

/** First-of-month UTC key ("YYYY-MM-01") for an arbitrary date string. */
function monthKey(dateStr: string): string {
  const d = new Date(dateStr);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
  ).toISOString().slice(0, 10);
}

export async function getMonthlySeries(
  companyId: string,
  period: string,
  months = 12,
): Promise<MonthlySeriesPoint[]> {
  const user = await getSession();

  const periodDate = new Date(period);
  const periods: string[] = [];
  for (let i = months - 1; i >= 0; i -= 1) {
    const d = new Date(
      Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth() - i, 1),
    );
    periods.push(d.toISOString().slice(0, 10));
  }

  const zero: MonthlyResult = {
    netSales: 0,
    directCosts: 0,
    directMargin: 0,
    generalCosts: 0,
    generalCostDocuments: 0,
    generalPersonnelCosts: 0,
    generalRecurringExpenses: 0,
    generalRecurringExpensesEstimated: 0,
    operatingResult: 0,
    pendingProjectCount: 0,
    hasError: false,
    currencyConversionPending: false,
    recurringRevenue: 0,
    recurringCosts: 0,
    summaries: emptyResultSummaries("?"),
  };

  if (!user) {
    return periods.map((p) => ({ period: p, ...zero }));
  }

  const rangeStart = periods[0];
  const rangeEnd = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth() + 1, 1),
  )
    .toISOString()
    .slice(0, 10);

  const supabase = await createClient();

  // Wave 1: everything that only needs companyId -- including
  // getProjects, which wave 2's project-status queries need resolved
  // first (activeProjectIds), but which doesn't itself depend on
  // anything below. Firing it alongside these (instead of awaiting it
  // on its own beforehand) turns what was 3 sequential network round
  // trips into 2. personnel_costs is joined straight to personnel here
  // (personnel!inner(company_id)) instead of a separate "get personnel
  // ids for this company" query feeding an `.in(...)` filter -- same
  // rows, one fewer round trip.
  const [
    { data: companyRow, error: companyError },
    { data: salesRows, error: salesError },
    { data: costRows, error: costError },
    { data: personnelRows, error: personnelError },
    projects,
    { data: recurringRecords, error: recurringError },
    { data: expenseRecords, error: expenseError },
  ] = await Promise.all([
    supabase.from("companies").select("currency").eq("id", companyId).maybeSingle(),
    selectAll(supabase
      .from("sales_documents")
      .select("net_amount, document_type, currency, exchange_rate, document_date, recognized_period")
      .eq("company_id", companyId)
      .eq("voided", false)
      .or(effectivePeriodFilter(rangeStart, rangeEnd))),
    selectAll(supabase
      .from("cost_documents")
      .select(COST_DOCUMENT_REPORT_COLUMNS)
      .eq("company_id", companyId)
      .or(effectivePeriodFilter(rangeStart, rangeEnd))),
    selectAll(supabase
      .from("personnel_costs")
      .select("amount, currency, period, personnel!inner(company_id)")
      .eq("personnel.company_id", companyId)
      .gte("period", rangeStart)
      .lt("period", rangeEnd)),
    getProjects(companyId),
    recurringLedgerQuery(supabase, companyId),
    recurringExpenseLedgerQuery(supabase, companyId, rangeStart, rangeEnd),
  ]);


  // See computeMonthlyResult's identical comment: unreachable for any
  // real caller (RLS/membership already guarantee the row exists).
  const companyCurrency = (companyRow?.currency ?? "?") as string;

  // "active" -> "en_ejecucion" (direct migration, docs/cambios-flujo-v2.md 4.1).
  const activeProjects = projects.filter((project) => project.status === "en_ejecucion");
  const activeProjectIds = activeProjects.map((project) => project.id);

  const [
    { data: costDateRows, error: costDateError },
    { data: confirmationRows, error: confirmationError },
  ] = await Promise.all([
    activeProjectIds.length > 0
      ? selectAll(supabase
          .from("cost_documents")
          .select("project_id, document_date")
          .in("project_id", activeProjectIds)
          .gte("document_date", rangeStart)
          .lt("document_date", rangeEnd))
      : Promise.resolve({ data: [], error: null }),
    activeProjectIds.length > 0
      ? supabase
          .from("project_cost_confirmations")
          .select("project_id, period")
          .in("project_id", activeProjectIds)
          .gte("period", rangeStart)
          .lt("period", rangeEnd)
      : Promise.resolve({ data: [], error: null }),
  ]);


  // These 5 queries are each fetched once for the whole range, then
  // bucketed by month in memory (see this function's own doc comment)
  // -- a failure in any one of them taints every month it could have
  // contributed rows to, so every returned point carries the same flag
  // rather than trying to guess which specific months were affected.
  const errors = failedQueries({
    "la empresa": companyError,
    "las ventas": salesError,
    "los costos": costError,
    "el costo del personal": personnelError,
    "las fechas de costo de los proyectos": costDateError,
    "las confirmaciones de costo cero": confirmationError,
    "los servicios recurrentes": recurringError,
    "los gastos recurrentes": expenseError,
  });
  const hasError = errors.length > 0;

  // Each row lands in its own effective month and converts with the rate
  // stored on its document; only a row without one falls back to its own
  // month's rate (see createConverter).
  const salesAmounts: FxAmount[] = (salesRows ?? []).map((row) => ({
    month: monthKey(row.recognized_period ?? row.document_date),
    date: row.document_date,
    currency: row.currency,
    rate: row.exchange_rate,
    amount: signedSalesAmount(row),
  }));

  const directCostAmounts: FxAmount[] = [];
  const generalCostDocAmounts: FxAmount[] = [];
  for (const row of (costRows ?? []).filter(notCoveredByPool)) {
    const amount: FxAmount = {
      month: monthKey(row.recognized_period ?? row.document_date),
      date: row.document_date,
      currency: row.currency,
      rate: row.exchange_rate,
      // Allocated to recurring services: counted by their cost periods.
      amount: generalNet(row),
    };
    if (amount.amount === 0) continue;
    (row.classification === "direct" ? directCostAmounts : generalCostDocAmounts).push(amount);
  }

  const personnelAmounts: FxAmount[] = (personnelRows ?? []).map((row) => ({
    month: row.period,
    currency: row.currency,
    rate: null,
    amount: Number(row.amount ?? 0),
  }));

  const recurringLedger = (recurringRecords ?? []).filter(
    (row) => row.month >= rangeStart && row.month < rangeEnd,
  );
  const recurringRevenueAmounts = ledgerRevenue(recurringLedger);
  const recurringCostAmounts = recurringLedger.flatMap((row) => row.costs);

  const expenseLedger = (expenseRecords ?? []).filter((row) => row.month >= rangeStart && row.month < rangeEnd);
  const recurringExpenseAmounts = expenseAmounts(expenseLedger);
  const estimatedRecurringExpenseAmounts = estimatedExpenseAmounts(expenseLedger);

  const fx = await createConverter(companyCurrency, [
    ...salesAmounts,
    ...directCostAmounts,
    ...generalCostDocAmounts,
    ...personnelAmounts,
    ...recurringRevenueAmounts,
    ...recurringCostAmounts,
    ...recurringExpenseAmounts,
  ]);
  const pendingMonths = fx.pendingMonths;
  const byMonth = (amounts: FxAmount[]) => {
    const totals = new Map<string, number>();
    for (const a of amounts) totals.set(a.month, (totals.get(a.month) ?? 0) + fx.convert(a));
    return totals;
  };

  const netSalesByMonth = byMonth(salesAmounts);
  const directCostsByMonth = byMonth(directCostAmounts);
  const generalCostDocsByMonth = byMonth(generalCostDocAmounts);
  const recurringRevenueByMonth = byMonth(recurringRevenueAmounts);
  const recurringCostsByMonth = byMonth(recurringCostAmounts);
  const personnelCostsByMonth = byMonth(personnelAmounts);
  const recurringExpensesByMonth = byMonth(recurringExpenseAmounts);
  const estimatedRecurringExpensesByMonth = byMonth(estimatedRecurringExpenseAmounts);

  const projectsWithCostsByMonth = new Map<string, Set<string>>();
  for (const row of costDateRows ?? []) {
    if (!row.project_id) continue;
    const key = monthKey(row.document_date);
    if (!projectsWithCostsByMonth.has(key)) {
      projectsWithCostsByMonth.set(key, new Set());
    }
    projectsWithCostsByMonth.get(key)!.add(row.project_id);
  }

  const confirmedZeroByMonth = new Map<string, Set<string>>();
  for (const row of confirmationRows ?? []) {
    if (!row.project_id) continue;
    if (!confirmedZeroByMonth.has(row.period)) {
      confirmedZeroByMonth.set(row.period, new Set());
    }
    confirmedZeroByMonth.get(row.period)!.add(row.project_id);
  }

  return periods.map((p) => {
    const recurringRevenue = recurringRevenueByMonth.get(p) ?? 0;
    const recurringCosts = recurringCostsByMonth.get(p) ?? 0;
    const netSales = (netSalesByMonth.get(p) ?? 0) + recurringRevenue;
    const directCosts = (directCostsByMonth.get(p) ?? 0) + recurringCosts;
    const generalCostDocuments = generalCostDocsByMonth.get(p) ?? 0;
    const generalPersonnelCosts = personnelCostsByMonth.get(p) ?? 0;
    const generalRecurringExpenses = recurringExpensesByMonth.get(p) ?? 0;
    const generalRecurringExpensesEstimated = estimatedRecurringExpensesByMonth.get(p) ?? 0;
    const generalCosts = generalCostDocuments + generalPersonnelCosts + generalRecurringExpenses;
    const directMargin = netSales - directCosts;
    const operatingResult = directMargin - generalCosts;

    const withCosts = projectsWithCostsByMonth.get(p);
    const confirmedZero = confirmedZeroByMonth.get(p);
    const pendingProjectCount = activeProjects.filter((project) => {
      if (withCosts?.has(project.id)) return false;
      if (confirmedZero?.has(project.id)) return false;
      return true;
    }).length;

    const ofMonth = (amounts: FxAmount[]) => amounts.filter((a) => a.month === p);

    return {
      period: p,
      netSales,
      directCosts,
      directMargin,
      generalCosts,
      generalCostDocuments,
      generalPersonnelCosts,
      generalRecurringExpenses,
      generalRecurringExpensesEstimated,
      operatingResult,
      pendingProjectCount,
      hasError,
      errors,
      currencyConversionPending: pendingMonths.has(p),
      recurringRevenue,
      recurringCosts,
      summaries: resultSummaries(
        companyCurrency,
        fx.summarize([...ofMonth(salesAmounts), ...ofMonth(recurringRevenueAmounts)]),
        fx.summarize([...ofMonth(directCostAmounts), ...ofMonth(recurringCostAmounts)]),
        fx.summarize([
          ...ofMonth(generalCostDocAmounts),
          ...ofMonth(personnelAmounts),
          ...ofMonth(recurringExpenseAmounts),
        ]),
      ),
    };
  });
}

/**
 * Story 6.2: Profitability by Client, Project & Area
 *
 * These functions reuse Story 6.1's exact rules -- `net_amount` only,
 * non-voided sales only, tax never counted as cost or profit -- but
 * scope revenue to whatever is *directly tagged* to the entity
 * (`client_id`/`project_id`/`business_area_id` on `sales_documents`),
 * never apportioned or inferred (see spec Boundaries). Cost rollups per
 * entity are documented on each function; see the spec's Decisions
 * section for why each formula is what it is.
 *
 * `period` must be the first day of the month (e.g. "2026-09-01"),
 * matching computeMonthlyResult's own convention.
 */
export type ProfitabilityFigures = {
  revenue: number;
  costs: number;
  margin: number;
  /** See MonthlyResult.hasError: a query failed, so the figures may be understated. */
  hasError?: boolean;
  errors?: string[];
};

const zeroFigures: ProfitabilityFigures = { revenue: 0, costs: 0, margin: 0 };

/**
 * Story 6.4: exported so report pages can build drill-down links using
 * the exact same [start, end) range each compute* function sums over --
 * "end" is the exclusive first day of the following month, matching
 * getSalesDocuments/getCostDocuments' `to` filter convention.
 */
export function monthRange(period: string): { start: string; end: string } {
  const periodDate = new Date(period);
  const monthStart = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth(), 1),
  );
  const monthEnd = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth() + 1, 1),
  );
  return {
    start: monthStart.toISOString().slice(0, 10),
    end: monthEnd.toISOString().slice(0, 10),
  };
}

/** Computed share (of the document's net) of a cost_allocations row, mirroring set_cost_allocations' own math. */
function allocationShare(row: {
  method: string;
  percentage: number | string | null;
  amount: number | string | null;
  cost_document_net: number;
}): number {
  if (row.method === "percentage") {
    return (row.cost_document_net * Number(row.percentage ?? 0)) / 100;
  }
  return Number(row.amount ?? 0);
}

/**
 * Client costs = cost_allocations rows targeting the client directly +
 * the full total_amount of every `direct` cost_documents row belonging
 * to a project whose client_id is that client (a project has exactly
 * one client, so this is an unambiguous rollup, not an apportionment).
 *
 * @deprecated No screen calls this (audit 2026-10, A-CODE-05): it still has
 * the old arithmetic -- costs on total_amount (IVA included), credit notes
 * added instead of subtracted, no currency conversion. Use
 * getProfitabilityBreakdown, which every report and the dashboard use.
 */
export async function computeClientProfitability(
  companyId: string,
  clientId: string,
  period: string,
): Promise<ProfitabilityFigures> {
  const user = await getSession();

  if (!user) {
    return zeroFigures;
  }

  const supabase = await createClient();
  const { start, end } = monthRange(period);

  const [
    { data: salesRows, error: salesError },
    { data: projectRows, error: projectError },
    { data: allocationRows, error: allocationError },
  ] = await Promise.all([
    selectAll(supabase
      .from("sales_documents")
      .select("net_amount, recognized_period")
      .eq("company_id", companyId)
      .eq("client_id", clientId)
      .eq("voided", false)
      .or(effectivePeriodFilter(start, end))),
    supabase.from("projects").select("id").eq("client_id", clientId),
    selectAll(supabase
      .from("cost_allocations")
      .select(
        "method, percentage, amount, cost_documents!inner(company_id, net_amount, document_date, recognized_period)",
      )
      .eq("client_id", clientId)
      .eq("cost_documents.company_id", companyId)
      .or(effectivePeriodFilter(start, end), { foreignTable: "cost_documents" })),
  ]);

  const errors = failedQueries({
    "las ventas": salesError,
    "los proyectos": projectError,
    "los prorrateos": allocationError,
  });

  const revenue = (salesRows ?? []).reduce(
    (sum, row) => sum + Number(row.net_amount ?? 0),
    0,
  );

  const projectIds = (projectRows ?? []).map((row) => row.id);

  let projectDirectCosts = 0;
  if (projectIds.length > 0) {
    const { data: costRows, error: costError } = await selectAll(supabase
      .from("cost_documents")
      .select("total_amount, project_id, recognized_period")
      .eq("company_id", companyId)
      .eq("classification", "direct")
      .in("project_id", projectIds)
      .or(effectivePeriodFilter(start, end)));

    errors.push(...failedQueries({ "los costos directos de los proyectos": costError }));

    projectDirectCosts = (costRows ?? []).reduce(
      (sum, row) => sum + Number(row.total_amount ?? 0),
      0,
    );
  }

  const allocatedCosts = (allocationRows ?? []).reduce((sum, row) => {
    const costDocument = Array.isArray(row.cost_documents)
      ? row.cost_documents[0]
      : row.cost_documents;
    return (
      sum +
      allocationShare({
        method: row.method,
        percentage: row.percentage,
        amount: row.amount,
        cost_document_net: Number(costDocument?.net_amount ?? 0),
      })
    );
  }, 0);

  const costs = projectDirectCosts + allocatedCosts;

  return { revenue, costs, margin: revenue - costs, hasError: errors.length > 0, errors };
}

/**
 * Area costs = cost_allocations rows targeting the area directly + the
 * full cost of every `direct` cost document belonging to a project
 * whose business_area_id is that area (symmetric to client -- a
 * project has exactly one area too).
 *
 * @deprecated Same as computeClientProfitability: unused, old arithmetic.
 * Use getProfitabilityBreakdown.
 */
export async function computeAreaProfitability(
  companyId: string,
  areaId: string,
  period: string,
): Promise<ProfitabilityFigures> {
  const user = await getSession();

  if (!user) {
    return zeroFigures;
  }

  const supabase = await createClient();
  const { start, end } = monthRange(period);

  const [
    { data: directAreaSalesRows, error: salesError },
    { data: projectRows, error: projectError },
    { data: allocationRows, error: allocationError },
  ] = await Promise.all([
    selectAll(supabase
      .from("sales_documents")
      .select("id, net_amount, recognized_period")
      .eq("company_id", companyId)
      .eq("business_area_id", areaId)
      .eq("voided", false)
      .or(effectivePeriodFilter(start, end))),
    supabase.from("projects").select("id").eq("business_area_id", areaId),
    selectAll(supabase
      .from("cost_allocations")
      .select(
        "method, percentage, amount, cost_documents!inner(company_id, net_amount, document_date, recognized_period)",
      )
      .eq("business_area_id", areaId)
      .eq("cost_documents.company_id", companyId)
      .or(effectivePeriodFilter(start, end), { foreignTable: "cost_documents" })),
  ]);

  const errors = failedQueries({
    "las ventas": salesError,
    "los proyectos": projectError,
    "los prorrateos": allocationError,
  });

  const projectIds = (projectRows ?? []).map((row) => row.id);

  // Revenue counts a sale once whether it's tagged to the area directly
  // (business_area_id, e.g. Uruguay's quick-entry flow) or transitively
  // via a project in this area (the full sales form's project picker,
  // Story 6.2) -- symmetric with how area costs roll up from projects
  // below. Merged by id so a sale that somehow carries both never
  // double-counts.
  let projectAreaSalesRows: { id: string; net_amount: number | string }[] = [];
  if (projectIds.length > 0) {
    const { data, error: projectSalesError } = await selectAll(supabase
      .from("sales_documents")
      .select("id, net_amount, recognized_period")
      .eq("company_id", companyId)
      .in("project_id", projectIds)
      .eq("voided", false)
      .or(effectivePeriodFilter(start, end)));

    errors.push(...failedQueries({ "las ventas de los proyectos del área": projectSalesError }));
    projectAreaSalesRows = data ?? [];
  }

  const revenueById = new Map<string, number>();
  for (const row of directAreaSalesRows ?? []) {
    revenueById.set(row.id, Number(row.net_amount ?? 0));
  }
  for (const row of projectAreaSalesRows) {
    revenueById.set(row.id, Number(row.net_amount ?? 0));
  }
  const revenue = Array.from(revenueById.values()).reduce(
    (sum, amount) => sum + amount,
    0,
  );

  let projectDirectCosts = 0;
  if (projectIds.length > 0) {
    const { data: costRows, error: costError } = await selectAll(supabase
      .from("cost_documents")
      .select("total_amount, project_id, recognized_period")
      .eq("company_id", companyId)
      .eq("classification", "direct")
      .in("project_id", projectIds)
      .or(effectivePeriodFilter(start, end)));

    errors.push(...failedQueries({ "los costos directos de los proyectos": costError }));

    projectDirectCosts = (costRows ?? []).reduce(
      (sum, row) => sum + Number(row.total_amount ?? 0),
      0,
    );
  }

  const allocatedCosts = (allocationRows ?? []).reduce((sum, row) => {
    const costDocument = Array.isArray(row.cost_documents)
      ? row.cost_documents[0]
      : row.cost_documents;
    return (
      sum +
      allocationShare({
        method: row.method,
        percentage: row.percentage,
        amount: row.amount,
        cost_document_net: Number(costDocument?.net_amount ?? 0),
      })
    );
  }, 0);

  const costs = projectDirectCosts + allocatedCosts;

  return { revenue, costs, margin: revenue - costs, hasError: errors.length > 0, errors };
}

export type ProjectProfitability = ProfitabilityFigures & {
  /** Life-to-date figures, every row converted to the company's currency. */
  accumulatedRevenue: number;
  accumulatedCosts: number;
  accumulatedMargin: number;
  /**
   * The quote (projects.quoted_amount): what the job is sold for, net, in
   * the company's currency like every other figure here (converted from the
   * job's currency at the report month's rate; as is when they match).
   */
  quotedAmount: number | null;
  /** The cost budget (projects.cost_budget), in the company's currency (same rule). */
  costBudget: number | null;
  /**
   * "Vs. presupuesto": accumulatedCosts - costBudget (positive = over
   * budget), both in the company's currency; null when the job has no cost
   * budget. It used to subtract projects.budget, which was the quote (point
   * 4 of docs/verificacion-contable-2026-10-04.md).
   */
  budgetVariance: number | null;
  /** The job's own currency (projects.currency). */
  projectCurrency: string;
  /** quoted_amount / cost_budget as stored, in projectCurrency. */
  quotedAmountOriginal: number | null;
  costBudgetOriginal: number | null;
};

/**
 * The job's own page. It used to have its own arithmetic -- costs on
 * total_amount (IVA included), every sale added (an unpaired credit note
 * added revenue), no currency conversion -- so the page and the report
 * showed different margins for the same job
 * (docs/verificacion-contable-2026-10-04.md, C02). It now reads the job's
 * row of getProfitabilityBreakdown, the same figures as the profitability
 * report and the dashboard: period revenue/costs/margin (net, converted)
 * and the accumulated (life-to-date) figures with `budgetVariance`
 * (`accumulatedCosts - costBudget`, positive means over budget; null when
 * the job has no cost budget).
 */
export async function computeProjectProfitability(
  companyId: string,
  projectId: string,
  period: string,
): Promise<ProjectProfitability> {
  const breakdown = await getProfitabilityBreakdown(companyId, period);
  const project = breakdown.projects.find((row) => row.id === projectId);
  const status = { hasError: breakdown.hasError, errors: breakdown.errors };

  if (!project) {
    return {
      ...zeroFigures,
      accumulatedRevenue: 0,
      accumulatedCosts: 0,
      accumulatedMargin: 0,
      quotedAmount: null,
      costBudget: null,
      budgetVariance: null,
      projectCurrency: "",
      quotedAmountOriginal: null,
      costBudgetOriginal: null,
      ...status,
    };
  }

  return {
    revenue: project.revenue,
    costs: project.costs,
    margin: project.margin,
    accumulatedRevenue: project.accumulatedRevenue,
    accumulatedCosts: project.accumulatedCosts,
    accumulatedMargin: project.accumulatedMargin,
    quotedAmount: project.quotedAmount,
    costBudget: project.costBudget,
    budgetVariance: project.budgetVariance,
    projectCurrency: project.projectCurrency,
    quotedAmountOriginal: project.quotedAmountOriginal,
    costBudgetOriginal: project.costBudgetOriginal,
    ...status,
  };
}

export type ProfitabilityBreakdown = {
  clients: (ProfitabilityFigures & { id: string; name: string })[];
  projects: (ProjectProfitability & {
    id: string;
    name: string;
    clientName: string | null;
  })[];
  areas: (ProfitabilityFigures & { id: string; name: string })[];
  /**
   * What lands in no area this period (audit 2026-11, M-06): sales with no
   * area, job or allocation, a job without an area, a recurring service
   * without one. With it the areas reconcile with the month:
   *   Σ areas.revenue + areaUnassigned.revenue = MonthlyResult.netSales
   *   Σ areas.costs + areaUnassigned.costs = MonthlyResult.directCosts + generalCostsInAreas
   * (costs: what is left once the areas take theirs, so a negative figure
   * means a cost counted in more than one area).
   */
  areaUnassigned: ProfitabilityFigures;
  /**
   * General costs that the areas carry as theirs: general cost documents
   * split to a job, client-less area or area, and payroll imputed to jobs.
   * The monthly result counts them as general costs, so they explain why
   * Σ area margins is lower than the direct margin.
   */
  generalCostsInAreas: number;
  /** See MonthlyResult.hasError -- same meaning, same "never a guess" rule. */
  hasError: boolean;
  errors?: string[];
  /**
   * H02 fix: true when a sales/cost/allocation/work row -- of the period
   * or of a job's accumulated figures -- carried a currency other than the
   * company's, had no stored rate and no rate could be resolved for its
   * month: that row was excluded from the figures above.
   */
  currencyConversionPending: boolean;
};

type AllocationRow = {
  method: string;
  percentage: number | string | null;
  amount: number | string | null;
  client_id: string | null;
  business_area_id: string | null;
  project_id: string | null;
  cost_documents:
    | AllocationCostDocument
    | AllocationCostDocument[]
    | null;
};

type AllocationCostDocument = {
  total_amount: number;
  net_amount: number;
  classification?: string;
  currency?: string;
  exchange_rate?: number | string | null;
  document_date?: string;
  recognized_period?: string | null;
  covered_by_cost_pool_id?: string | null;
};

function costDocumentAmounts(
  row: Pick<AllocationRow, "cost_documents">,
): { net: number; currency: string | undefined; rate: number | string | null } {
  const costDocument = Array.isArray(row.cost_documents)
    ? row.cost_documents[0]
    : row.cost_documents;
  return {
    net: Number(costDocument?.net_amount ?? 0),
    currency: costDocument?.currency,
    rate: costDocument?.exchange_rate ?? null,
  };
}

/** Adds `amount` to `map[key]` (0 if absent), skipping a null/undefined key. */
function addTo(
  map: Map<string, number>,
  key: string | null | undefined,
  amount: number,
) {
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + amount);
}

/**
 * Lists all of a company's clients/projects/areas with their period (and,
 * for projects, accumulated) profitability figures, for the report page.
 * A client/project/area with zero directly-tagged sales legitimately
 * shows revenue: 0, never a guessed share.
 *
 * Computes the exact same figures as computeClientProfitability /
 * computeAreaProfitability / computeProjectProfitability, but fetches
 * each underlying table once for the whole company/period and buckets
 * rows by client/project/area id in memory, instead of running those
 * functions once per entity -- for a company with C clients, P projects
 * and A areas that was roughly (3*C + 9*P + 3*A) round trips; this is a
 * fixed ~10 regardless of how many clients/projects/areas exist.
 */
export async function getProfitabilityBreakdown(
  companyId: string,
  period: string,
): Promise<ProfitabilityBreakdown> {
  const user = await getSession();

  if (!user) {
    const [clients, projects, areas] = await Promise.all([
      getClients(companyId),
      getProjects(companyId),
      getBusinessAreas(companyId),
    ]);

    return {
      clients: clients.map((c) => ({ id: c.id, name: c.name, ...zeroFigures })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        clientName: p.client_name,
        ...zeroFigures,
        accumulatedRevenue: 0,
        accumulatedCosts: 0,
        accumulatedMargin: 0,
        quotedAmount: null,
        costBudget: null,
        budgetVariance: null,
        projectCurrency: p.currency,
        quotedAmountOriginal: p.quoted_amount,
        costBudgetOriginal: p.cost_budget,
      })),
      areas: areas.map((a) => ({ id: a.id, name: a.name, ...zeroFigures })),
      areaUnassigned: { ...zeroFigures },
      generalCostsInAreas: 0,
      hasError: false,
      currencyConversionPending: false,
    };
  }

  const supabase = await createClient();
  const { start, end } = monthRange(period);

  // One wave: clients/projects/areas don't gate any of the 9 data
  // queries below (all scoped by companyId alone) -- they're only
  // needed afterward, to bucket results by id. Fetching them alongside
  // instead of first saves a full network round trip.
  const [
    { data: companyRow, error: companyError },
    clients,
    projects,
    areas,
    { data: periodSalesRows, error: periodSalesError },
    { data: accumulatedSalesRows, error: accumulatedSalesError },
    { data: periodDirectCostRows, error: periodDirectCostError },
    { data: accumulatedDirectCostRows, error: accumulatedDirectCostError },
    { data: periodAllocationRows, error: periodAllocationError },
    { data: accumulatedAllocationRows, error: accumulatedAllocationError },
    { data: periodWorkRows, error: periodWorkError },
    { data: accumulatedWorkRows, error: accumulatedWorkError },
    { data: periodRecurringRows, error: periodRecurringError },
    attribution,
  ] = await Promise.all([
    supabase.from("companies").select("currency").eq("id", companyId).maybeSingle(),
    getClients(companyId),
    getProjects(companyId),
    getBusinessAreas(companyId),
    selectAll(supabase
      .from("sales_documents")
      .select(
        "id, client_id, project_id, business_area_id, net_amount, document_type, currency, exchange_rate",
      )
      .eq("company_id", companyId)
      .eq("voided", false)
      .or(effectivePeriodFilter(start, end))),
    // Every document allocated to a job carries that job in project_id
    // (its largest share; sync_sales_document_project), so this set holds
    // every document with a part on some job -- split below by allocation.
    selectAll(supabase
      .from("sales_documents")
      .select("id, project_id, business_area_id, net_amount, document_type, currency, exchange_rate, document_date, recognized_period")
      .eq("company_id", companyId)
      .eq("voided", false)
      .not("project_id", "is", null)),
    selectAll(supabase
      .from("cost_documents")
      .select("project_id, total_amount, net_amount, currency, exchange_rate, covered_by_cost_pool_id")
      .eq("company_id", companyId)
      .eq("classification", "direct")
      .or(effectivePeriodFilter(start, end))),
    selectAll(supabase
      .from("cost_documents")
      .select("project_id, total_amount, net_amount, currency, exchange_rate, document_date, recognized_period, covered_by_cost_pool_id")
      .eq("company_id", companyId)
      .eq("classification", "direct")
      .not("project_id", "is", null)),
    selectAll(supabase
      .from("cost_allocations")
      .select(
        "method, percentage, amount, client_id, business_area_id, project_id, cost_documents!inner(company_id, classification, total_amount, net_amount, currency, exchange_rate, document_date, recognized_period, covered_by_cost_pool_id)",
      )
      .eq("cost_documents.company_id", companyId)
      .or(effectivePeriodFilter(start, end), { foreignTable: "cost_documents" })),
    selectAll(supabase
      .from("cost_allocations")
      .select(
        "method, percentage, amount, client_id, business_area_id, project_id, cost_documents!inner(company_id, total_amount, net_amount, currency, exchange_rate, document_date, recognized_period, covered_by_cost_pool_id)",
      )
      .eq("cost_documents.company_id", companyId)
      .not("project_id", "is", null)),
    selectAll(supabase
      .from("work_allocations")
      .select(
        "project_id, amount, personnel_costs!inner(period, currency, personnel!inner(company_id))",
      )
      .eq("personnel_costs.personnel.company_id", companyId)
      .eq("personnel_costs.period", start)),
    selectAll(supabase
      .from("work_allocations")
      .select("project_id, amount, personnel_costs!inner(period, currency, personnel!inner(company_id))")
      .eq("personnel_costs.personnel.company_id", companyId)),
    // Recurring services: see toRecurringLedgerRows for what counts, in
    // which month and why. Bucketed by month in memory below.
    recurringLedgerQuery(supabase, companyId),
    // How each document is split among jobs and areas (lib/salesAttribution.ts).
    loadAttributionAllocations(supabase, companyId),
  ]);

  const errors = failedQueries({
    "la empresa": companyError,
    "las asignaciones de ventas": attribution.error,
    "las ventas del mes": periodSalesError,
    "las ventas acumuladas": accumulatedSalesError,
    "los costos directos del mes": periodDirectCostError,
    "los costos directos acumulados": accumulatedDirectCostError,
    "los prorrateos del mes": periodAllocationError,
    "los prorrateos acumulados": accumulatedAllocationError,
    "la mano de obra del mes": periodWorkError,
    "la mano de obra acumulada": accumulatedWorkError,
    "los servicios recurrentes": periodRecurringError,
  });
  const hasError = errors.length > 0;

  // See computeMonthlyResult's identical comment: unreachable for any
  // real caller (RLS/membership already guarantee the row exists).
  const companyCurrency = (companyRow?.currency ?? "?") as string;

  // Every period figure converts with the rate stored on its own document
  // (payroll, which has none, with the month's): see createConverter.
  const inPeriod = (amount: number, currency: string, rate?: number | string | null): FxAmount => ({
    amount,
    currency,
    rate: rate ?? null,
    month: start,
  });
  const periodSales = (periodSalesRows ?? []).map((row) => ({
    row,
    fx: inPeriod(signedSalesAmount(row), row.currency, row.exchange_rate),
  }));
  const periodDirectCosts = (periodDirectCostRows ?? []).filter(notCoveredByPool).map((row) => ({
    row,
    fx: inPeriod(Number(row.net_amount ?? 0), row.currency, row.exchange_rate),
  }));
  const periodAllocations = ((periodAllocationRows ?? []) as AllocationRow[]).filter(allocationNotCoveredByPool).map((row) => {
    const document = costDocumentAmounts(row);
    const netShare = allocationShare({
      method: row.method,
      percentage: row.percentage,
      amount: row.amount,
      cost_document_net: document.net,
    });
    return { row, fx: inPeriod(netShare, document.currency ?? companyCurrency, document.rate) };
  });
  const periodWork = (periodWorkRows ?? []).map((row) => {
    const personnelCost = Array.isArray(row.personnel_costs)
      ? row.personnel_costs[0]
      : row.personnel_costs;
    return { row, fx: inPeriod(Number(row.amount ?? 0), personnelCost?.currency ?? companyCurrency) };
  });
  const recurringRows = (periodRecurringRows ?? []).filter((row) => row.month === start);

  // A job's life-to-date figures: each row in its own month, converted
  // with its stored rate (else that month's), like every period figure --
  // they used to be summed in whatever currency each row carried (point 4).
  const effectiveMonth = (row: { document_date?: string; recognized_period?: string | null }) =>
    monthKey(row.recognized_period ?? row.document_date ?? start);
  const accumulatedSales = (accumulatedSalesRows ?? []).map((row) => ({
    row,
    fx: { amount: signedSalesAmount(row), currency: row.currency, rate: row.exchange_rate, month: effectiveMonth(row) },
  }));
  const accumulatedDirectCosts = (accumulatedDirectCostRows ?? []).filter(notCoveredByPool).map((row) => ({
    row,
    fx: { amount: Number(row.net_amount ?? 0), currency: row.currency, rate: row.exchange_rate, month: effectiveMonth(row) },
  }));
  const accumulatedAllocations = ((accumulatedAllocationRows ?? []) as AllocationRow[]).filter(allocationNotCoveredByPool).map((row) => {
    const document = costDocumentAmounts(row);
    const costDocument = firstOf(row.cost_documents);
    const netShare = allocationShare({
      method: row.method,
      percentage: row.percentage,
      amount: row.amount,
      cost_document_net: document.net,
    });
    return {
      row,
      fx: {
        amount: netShare,
        currency: document.currency ?? companyCurrency,
        rate: document.rate,
        month: effectiveMonth(costDocument ?? {}),
      },
    };
  });
  const accumulatedWork = (accumulatedWorkRows ?? []).map((row) => {
    const personnelCost = firstOf(row.personnel_costs);
    return {
      row,
      fx: {
        amount: Number(row.amount ?? 0),
        currency: personnelCost?.currency ?? companyCurrency,
        rate: null,
        month: personnelCost?.period ?? start,
      },
    };
  });

  // A job's quote and cost budget are in the job's own currency
  // (projects.currency) and carry no date: converted at the report month's
  // rate, so they compare with the converted costs instead of being taken
  // 1:1 (a USD budget against UYU costs).
  const toAmount = (value: number | string | null | undefined) =>
    value === null || value === undefined ? null : Number(value);
  const projectAmountFx = (amount: number, projectCurrency: string | null | undefined): FxAmount => ({
    amount,
    currency: projectCurrency || companyCurrency,
    rate: null,
    month: start,
  });
  const projectAmounts = projects.flatMap((project) =>
    [toAmount(project.quoted_amount), toAmount(project.cost_budget)]
      .filter((amount): amount is number => amount !== null)
      .map((amount) => projectAmountFx(amount, project.currency)),
  );

  const fx = await createConverter(companyCurrency, [
    ...projectAmounts,
    ...periodSales.map((item) => item.fx),
    ...periodDirectCosts.map((item) => item.fx),
    ...periodAllocations.map((item) => item.fx),
    ...periodWork.map((item) => item.fx),
    ...ledgerRevenue(recurringRows),
    ...recurringRows.flatMap((row) => row.costs),
    ...accumulatedSales.map((item) => item.fx),
    ...accumulatedDirectCosts.map((item) => item.fx),
    ...accumulatedAllocations.map((item) => item.fx),
    ...accumulatedWork.map((item) => item.fx),
  ]);

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const projectAreaById = new Map(projects.map((p) => [p.id, p.business_area_id]));
  const partsOf = (row: {
    id: string;
    project_id: string | null;
    business_area_id: string | null;
    document_type: string;
  }, amount: number) =>
    attributeSale(
      { amount, documentType: row.document_type, projectId: row.project_id, businessAreaId: row.business_area_id },
      attribution.byDocument.get(row.id) ?? [],
      projectAreaById,
    );

  // Revenue: bucketed per client (direct client_id tag only), and per job
  // and per area by the document's allocations (lib/salesAttribution.ts):
  // a document split among jobs and recurring services lands on each one
  // for its share. Each part is in exactly ONE area, so Σ areas = net
  // sales.
  const revenueByClient = new Map<string, number>();
  const revenueByProject = new Map<string, number>();
  const revenueByArea = new Map<string, number>();
  for (const { row, fx: sale } of periodSales) {
    const amount = fx.convert(sale);
    addTo(revenueByClient, row.client_id, amount);

    for (const part of partsOf(row, sale.amount)) {
      const converted = fx.convert({ ...sale, amount: part.amount });
      addTo(revenueByProject, part.projectId, converted);
      addTo(revenueByArea, part.areaId, converted);
    }
  }

  // Life-to-date (no upper cutoff, as before): converted row by row above.
  const accumulatedRevenueByProject = new Map<string, number>();
  for (const { row, fx: sale } of accumulatedSales) {
    for (const part of partsOf(row, sale.amount)) {
      addTo(accumulatedRevenueByProject, part.projectId, fx.convert({ ...sale, amount: part.amount }));
    }
  }

  // Direct costs: bucketed per project directly, then rolled up to that
  // project's client/area (a project has exactly one of each). H01 fix:
  // net_amount (tax-excluded), matching computeMonthlyResult's basis --
  // not total_amount.
  const directCostByProjectPeriod = new Map<string, number>();
  for (const { row, fx: cost } of periodDirectCosts) {
    addTo(directCostByProjectPeriod, row.project_id, fx.convert(cost));
  }
  const directCostByProjectAccumulated = new Map<string, number>();
  for (const { row, fx: cost } of accumulatedDirectCosts) {
    addTo(directCostByProjectAccumulated, row.project_id, fx.convert(cost));
  }

  const directCostByClient = new Map<string, number>();
  const directCostByArea = new Map<string, number>();
  for (const [projectId, amount] of directCostByProjectPeriod) {
    const project = projectById.get(projectId);
    if (!project) continue;
    addTo(directCostByClient, project.client_id, amount);
    addTo(directCostByArea, project.business_area_id, amount);
  }

  // Allocations: a row targets whichever of client_id/business_area_id/
  // project_id it carries (independently, as the original per-entity
  // queries did -- a row could in principle target more than one).
  const allocByClientPeriod = new Map<string, number>();
  const allocByAreaPeriod = new Map<string, number>();
  const allocByProjectPeriod = new Map<string, number>();
  for (const { row, fx: allocation } of periodAllocations) {
    const share = fx.convert(allocation);
    addTo(allocByClientPeriod, row.client_id, share);
    addTo(allocByAreaPeriod, row.business_area_id, share);
    addTo(allocByProjectPeriod, row.project_id, share);
    // A share given to a job is that job's cost: it rolls up to the job's
    // client and area like its direct costs do (a row targets one of the
    // three, so nothing is counted twice). It used to stop at the job, so
    // splitting a cost between jobs -- or a technician's factura linked to
    // charges of several jobs -- left it out of clients and areas.
    const project = row.project_id ? projectById.get(row.project_id) : undefined;
    if (project) {
      addTo(allocByClientPeriod, project.client_id, share);
      addTo(allocByAreaPeriod, project.business_area_id, share);
    }
  }

  const allocByProjectAccumulated = new Map<string, number>();
  for (const { row, fx: allocation } of accumulatedAllocations) {
    addTo(allocByProjectAccumulated, row.project_id, fx.convert(allocation));
  }

  const workByProjectPeriod = new Map<string, number>();
  for (const { row, fx: work } of periodWork) {
    addTo(workByProjectPeriod, row.project_id, fx.convert(work));
  }
  // Payroll imputed to a job is that job's cost, so it rolls up to the job's
  // client and area exactly like its direct cost documents do.
  for (const [projectId, amount] of workByProjectPeriod) {
    const project = projectById.get(projectId);
    if (!project) continue;
    addTo(directCostByClient, project.client_id, amount);
    addTo(directCostByArea, project.business_area_id, amount);
  }
  const workByProjectAccumulated = new Map<string, number>();
  for (const { row, fx: work } of accumulatedWork) {
    addTo(workByProjectAccumulated, row.project_id, fx.convert(work));
  }

  // Recurring services: revenue/cost by client and by area, unioned
  // into the totals below -- see the query above for what counts and
  // why. Converted by the same `fx` as every other figure here.
  const recurringRevenueByClient = new Map<string, number>();
  const recurringCostByClient = new Map<string, number>();
  const recurringRevenueByArea = new Map<string, number>();
  const recurringCostByArea = new Map<string, number>();
  for (const row of recurringRows) {
    const revenue = fx.convert(row.revenue);
    addTo(recurringRevenueByClient, row.clientId, revenue);
    addTo(recurringRevenueByArea, row.areaId, revenue);

    const cost = fx.sum(row.costs);
    addTo(recurringCostByClient, row.clientId, cost);
    addTo(recurringCostByArea, row.areaId, cost);
  }

  const figures = (revenue: number, costs: number): ProfitabilityFigures => ({
    revenue,
    costs,
    margin: revenue - costs,
  });

  const areaRows = areas.map((area) => {
    const revenue =
      (revenueByArea.get(area.id) ?? 0) + (recurringRevenueByArea.get(area.id) ?? 0);
    const costs =
      (directCostByArea.get(area.id) ?? 0) +
      (allocByAreaPeriod.get(area.id) ?? 0) +
      (recurringCostByArea.get(area.id) ?? 0);
    return { id: area.id, name: area.name, ...figures(revenue, costs) };
  });

  // The areas against the month (M-06, see ProfitabilityBreakdown): the
  // month's net sales and direct costs by the same rules as
  // computeMonthlyResult, plus the general costs the areas carry (general
  // documents split to a job or an area, payroll imputed to a job).
  const periodRevenueTotal =
    periodSales.reduce((sum, { fx: sale }) => sum + fx.convert(sale), 0) +
    recurringRows.reduce((sum, row) => sum + fx.convert(row.revenue), 0);
  const periodDirectTotal =
    periodDirectCosts.reduce((sum, { fx: cost }) => sum + fx.convert(cost), 0) +
    recurringRows.reduce((sum, row) => sum + fx.sum(row.costs), 0);
  let generalCostsInAreas = 0;
  for (const { row, fx: allocation } of periodAllocations) {
    if (firstOf(row.cost_documents)?.classification === "direct") continue;
    const project = row.project_id ? projectById.get(row.project_id) : undefined;
    const share = fx.convert(allocation);
    if (row.business_area_id) generalCostsInAreas += share;
    if (project?.business_area_id) generalCostsInAreas += share;
  }
  for (const [projectId, amount] of workByProjectPeriod) {
    if (projectById.get(projectId)?.business_area_id) generalCostsInAreas += amount;
  }
  const areaUnassigned = figures(
    periodRevenueTotal - areaRows.reduce((sum, row) => sum + row.revenue, 0),
    periodDirectTotal + generalCostsInAreas - areaRows.reduce((sum, row) => sum + row.costs, 0),
  );

  return {
    clients: clients.map((client) => {
      const revenue =
        (revenueByClient.get(client.id) ?? 0) +
        (recurringRevenueByClient.get(client.id) ?? 0);
      const costs =
        (directCostByClient.get(client.id) ?? 0) +
        (allocByClientPeriod.get(client.id) ?? 0) +
        (recurringCostByClient.get(client.id) ?? 0);
      return { id: client.id, name: client.name, ...figures(revenue, costs) };
    }),
    projects: projects.map((project) => {
      const revenue = revenueByProject.get(project.id) ?? 0;
      const costs =
        (directCostByProjectPeriod.get(project.id) ?? 0) +
        (allocByProjectPeriod.get(project.id) ?? 0) +
        (workByProjectPeriod.get(project.id) ?? 0);
      const accumulatedRevenue = accumulatedRevenueByProject.get(project.id) ?? 0;
      const accumulatedCosts =
        (directCostByProjectAccumulated.get(project.id) ?? 0) +
        (allocByProjectAccumulated.get(project.id) ?? 0) +
        (workByProjectAccumulated.get(project.id) ?? 0);
      const quotedAmountOriginal = toAmount(project.quoted_amount);
      const costBudgetOriginal = toAmount(project.cost_budget);
      const converted = (amount: number | null) =>
        amount === null ? null : fx.convertOrNull(projectAmountFx(amount, project.currency));
      const costBudget = converted(costBudgetOriginal);

      return {
        id: project.id,
        name: project.name,
        clientName: project.client_name,
        ...figures(revenue, costs),
        accumulatedRevenue,
        accumulatedCosts,
        accumulatedMargin: accumulatedRevenue - accumulatedCosts,
        quotedAmount: converted(quotedAmountOriginal),
        costBudget,
        budgetVariance: costBudget === null ? null : accumulatedCosts - costBudget,
        projectCurrency: project.currency || companyCurrency,
        quotedAmountOriginal,
        costBudgetOriginal,
      };
    }),
    areas: areaRows,
    areaUnassigned,
    generalCostsInAreas,
    hasError,
    errors,
    // Read once every row above was converted: a missing rate is only
    // recorded when the row is converted (it used to be read before, so it
    // was never set).
    currencyConversionPending: fx.pendingMonths.size > 0,
  };
}

/**
 * Story 6.5: Consolidated Chile + Uruguay Result in USD.
 *
 * Runs Story 6.1's computeMonthlyResult once per company the calling
 * user belongs to (not hardcoded to exactly two -- see spec Boundaries),
 * takes each company's operatingResult in USD (every document converted
 * with the rate of its own date, see ResultSummaries), and sums into one
 * total. A company with some amount that has no rate at all (no snapshot
 * on or before its date) is excluded from `totalUsd` and listed in
 * `pendingRateCompanies` -- never silently treated as zero (per spec
 * Boundaries/Never).
 */
export type ConsolidatedCompanyResult = {
  companyId: string;
  companyName: string;
  currency: string;
  result: MonthlyResult;
  usdAmount: number | null;
  ratePending: boolean;
};

export type ConsolidatedResult = {
  companies: ConsolidatedCompanyResult[];
  totalUsd: number;
  pendingRateCompanies: { companyId: string; companyName: string }[];
  /** True when any company's underlying computeMonthlyResult hit a query error. */
  hasError: boolean;
};

export async function computeConsolidatedResult(
  period: string,
): Promise<ConsolidatedResult> {
  const companies = await getUserCompanies();

  // Each company's result in USD is the sum of its documents converted one
  // by one with the rate of their own date (ResultSummaries, the shared
  // multi-currency helper), not the month's result times one month rate.
  const companyResults = await Promise.all(
    companies.map(async (company) => {
      const result = await computeMonthlyResult(company.id, period);
      const usd = result.summaries.operatingResult;

      return {
        companyId: company.id,
        companyName: company.name,
        currency: company.currency,
        result,
        usdAmount: usd.usdComplete ? usd.usd : null,
        ratePending: !usd.usdComplete,
      } satisfies ConsolidatedCompanyResult;
    }),
  );

  const totalUsd = companyResults.reduce(
    (sum, company) => sum + (company.usdAmount ?? 0),
    0,
  );

  const pendingRateCompanies = companyResults
    .filter((company) => company.ratePending)
    .map((company) => ({
      companyId: company.companyId,
      companyName: company.companyName,
    }));

  const hasError = companyResults.some((company) => company.result.hasError);

  return { companies: companyResults, totalUsd, pendingRateCompanies, hasError };
}
