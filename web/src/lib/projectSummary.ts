import { marginPercent } from "@/lib/margins";

/**
 * The six number cards of a job's detail ("Resumen del proyecto"), all net of
 * IVA and in the job's own currency. An amount in another currency (a USD
 * purchase invoice shared with a UYU job) converts into the job's currency
 * with the rate stored on its document or, without one, the snapshot of its
 * date (`fx`, see toJobCurrency) and is listed in `converted`. Without any
 * rate it is left out of the totals and reported in `excluded` ("tipo de
 * cambio pendiente"): never added 1:1, never counted as zero. (Before
 * 2026-11-30 nothing was converted, so every amount in dollars of a peso job
 * was left out of Total gastos / Total técnicos.)
 *
 *   Total cotizado  = the job's quotes (project_quote_billing_summary.quoted_amount:
 *                     each quote its own; the job's quoted_amount only for a
 *                     job without real quotes, see quotedTotal).
 *   Total facturado = the confirmed sales allocations of its quotes, net
 *                     (project_quote_billing_summary.billed_amount).
 *   Total gastos    = its cost documents and allocation shares, net, without
 *                     anything that belongs to a technician (see below).
 *   Total técnicos  = Σ technician_charges.net_amount: factura → neto, boleta →
 *                     bruto (líquido + retención), sin respaldo → the amount.
 *   Margen          = facturado − (gastos + técnicos).
 *   Margen %        = margen / facturado × 100; null (shown "—") when nothing
 *                     positive was billed (lib/margins).
 *
 * No double count: each technician charge keeps its own direct cost document
 * on the job, and its factura / boleta may also be assigned to a job. Both are
 * taken out of Gastos -- the charge counts once, in Técnicos.
 *
 * Null means "unknown" (a read failed), never zero: the screen shows "—".
 */
/**
 * Total cotizado of a job, the one rule of the detail card and the projects
 * list: the sum of project_quote_billing_summary.quoted_amount over its quotes
 * that have one, or the job's own quoted_amount when none does (also when it
 * has no quote at all). Null when there is no amount anywhere.
 *
 * Since 20261206010000 each real quote carries its own amount and the view
 * lends the job's amount only to the placeholder of a job with no real quote;
 * a job with real quotes has projects.quoted_amount = the sum of theirs
 * (trigger), so this sum, the list and the reports agree.
 */
export function quotedTotal(
  quotes: { quoted_amount: number | string | null }[],
  projectQuotedAmount: number | null,
): number | null {
  const withAmount = quotes.filter((quote) => quote.quoted_amount !== null && quote.quoted_amount !== undefined);
  if (withAmount.length === 0) return projectQuotedAmount;
  return round2(withAmount.reduce((sum, quote) => sum + Number(quote.quoted_amount), 0));
}

export type ProjectSummaryCost = {
  /** cost_documents.id of the document the row comes from. */
  costDocumentId: string;
  currency: string;
  /** Net amount of the document on this job (its whole net, or its share). */
  amount: number;
  /** The document's date ("YYYY-MM-DD"): picks the snapshot rate when it stores none. */
  date?: string | null;
  /** cost_documents.exchange_rate: units of the company's currency per unit of `currency`. */
  rateToCompany?: number | string | null;
};

/**
 * How amounts in another currency reach the job's currency (toJobCurrency).
 * Without it nothing converts: they all go to `excluded`.
 */
export type ProjectSummaryFx = {
  /** The company's currency: the one a document's stored rate is expressed in. */
  companyCurrency: string;
  /** `amount` in `from` expressed in `to` with the snapshot of `date` (or the nearest earlier); null when there is none. */
  convert: (amount: number, from: string, to: string, date: string) => number | null;
};

export type ProjectSummaryTechnicianCharge = {
  /** The charge's own direct cost document. */
  costDocumentId: string;
  /** Facturas / boletas applied to the charge. */
  linkedDocumentIds: string[];
  /** The cost of the charge: neto (factura), bruto (boleta) or the amount. */
  netAmount: number;
  /** technician_charges.currency. */
  currency: string;
  /** The charge's date: picks the snapshot rate (a charge stores none). */
  date?: string | null;
};

export type ProjectSummaryInput = {
  /** The job's currency (projects.currency). */
  currency: string;
  /** Already in the job's currency; null when the job has no quoted amount. */
  quoted: number | null;
  /** Already in the job's currency; null when it could not be read. */
  billed: number | null;
  /** Null when the costs could not be read. */
  costs: ProjectSummaryCost[] | null;
  /** Null when the technician charges could not be read. */
  technicianCharges: ProjectSummaryTechnicianCharge[] | null;
  /**
   * Every cost document linked to any technician charge of the company
   * (technician_charge_documents). Null when unknown; the job's own charges'
   * links are always excluded anyway.
   */
  technicianDocumentIds?: ReadonlySet<string> | null;
  /** Converts amounts in another currency; without it they are all left out. */
  fx?: ProjectSummaryFx | null;
  /** Confirmed invoices with no rate into the job's currency (project_quote_billing_summary): not in `billed`. */
  billedPendingRate?: { currency: string; amount: number }[];
};

export type ProjectSummaryExclusion = {
  kind: "gastos" | "tecnicos" | "facturado";
  currency: string;
  amount: number;
};

export type ProjectSummary = {
  currency: string;
  quoted: number | null;
  billed: number | null;
  expenses: number | null;
  technicians: number | null;
  margin: number | null;
  /** Rounded to one decimal. */
  marginPct: number | null;
  /** Amounts in another currency with no exchange rate (tipo de cambio pendiente): left out of the totals above. */
  excluded: ProjectSummaryExclusion[];
  /** Amounts in another currency converted into the totals above (each in its own currency, as recorded). */
  converted: ProjectSummaryExclusion[];
};

/** Sums without the floating-point tail (0.1 + 0.2), to the cent. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function addExclusion(
  list: ProjectSummaryExclusion[],
  kind: ProjectSummaryExclusion["kind"],
  currency: string,
  amount: number,
) {
  const existing = list.find((item) => item.kind === kind && item.currency === currency);
  if (existing) existing.amount = round2(existing.amount + amount);
  else list.push({ kind, currency, amount: round2(amount) });
}

/**
 * An amount of the job in the job's currency (same rule as
 * project_quote_billing_summary, 20261106032837): as it is in the job's own
 * currency; with the document's stored rate when the job is in the company's
 * currency (the rate is "company currency per unit"); otherwise the snapshot
 * of the document's date. Null when there is no rate: the caller leaves it
 * out and says so.
 */
export function toJobCurrency(
  amount: number,
  from: string,
  jobCurrency: string,
  fx: ProjectSummaryFx | null | undefined,
  date: string | null | undefined,
  storedRate?: number | string | null,
): number | null {
  if (!from || from === jobCurrency) return amount;
  if (!fx) return null;
  if (jobCurrency === fx.companyCurrency && storedRate !== null && storedRate !== undefined && storedRate !== "") {
    const rate = Number(storedRate);
    if (Number.isFinite(rate) && rate > 0) return amount * rate;
  }
  return date ? fx.convert(amount, from, jobCurrency, date) : null;
}

export function computeProjectSummary(input: ProjectSummaryInput): ProjectSummary {
  const { currency } = input;
  const excluded: ProjectSummaryExclusion[] = [];
  const converted: ProjectSummaryExclusion[] = [];
  for (const item of input.billedPendingRate ?? []) addExclusion(excluded, "facturado", item.currency, item.amount);

  /** The amount in the job's currency, recording a conversion; null (and listed) without a rate. */
  const inJobCurrency = (
    kind: ProjectSummaryExclusion["kind"],
    amount: number,
    from: string,
    date: string | null | undefined,
    storedRate?: number | string | null,
  ): number | null => {
    const value = toJobCurrency(amount, from, currency, input.fx, date, storedRate);
    if (!from || from === currency) return value;
    if (value === null) {
      addExclusion(excluded, kind, from, amount);
      return null;
    }
    addExclusion(converted, kind, from, amount);
    return value;
  };

  let technicians: number | null = null;
  // Without the charges there is no telling which costs are theirs, so
  // Gastos is unknown too.
  let expenses: number | null = null;

  if (input.technicianCharges !== null) {
    const technicianDocs = new Set<string>(input.technicianDocumentIds ?? []);
    let total = 0;
    for (const charge of input.technicianCharges) {
      technicianDocs.add(charge.costDocumentId);
      for (const id of charge.linkedDocumentIds) technicianDocs.add(id);
      total += inJobCurrency("tecnicos", charge.netAmount, charge.currency, charge.date) ?? 0;
    }
    technicians = round2(total);

    if (input.costs !== null) {
      let costTotal = 0;
      for (const cost of input.costs) {
        if (technicianDocs.has(cost.costDocumentId)) continue;
        costTotal += inJobCurrency("gastos", cost.amount, cost.currency, cost.date, cost.rateToCompany) ?? 0;
      }
      expenses = round2(costTotal);
    }
  }

  const margin =
    input.billed !== null && expenses !== null && technicians !== null
      ? round2(input.billed - (expenses + technicians))
      : null;
  const pct = margin !== null && input.billed !== null ? marginPercent(margin, input.billed) : null;

  return {
    currency,
    quoted: input.quoted,
    billed: input.billed,
    expenses,
    technicians,
    margin,
    marginPct: pct === null ? null : Math.round(pct * 10) / 10,
    excluded,
    converted,
  };
}

/** A cost_allocations row's share of its document's net (set_cost_allocations' own math). */
export function costAllocationShare(row: {
  method: string;
  percentage: number | string | null;
  amount: number | string | null;
  documentNet: number | string | null;
}): number {
  if (row.method === "percentage") {
    return (Number(row.documentNet ?? 0) * Number(row.percentage ?? 0)) / 100;
  }
  return Number(row.amount ?? 0);
}

/**
 * The rows a job's six figures come from, as the database gives them. The
 * job's page, the Rentabilidad report and the assistant's get_project_detail
 * all hand theirs to projectSummaryFromRows, so the three show one number.
 */
export type ProjectSummaryRows = {
  /** The job's currency (projects.currency). */
  currency: string;
  /** projects.quoted_amount. */
  projectQuotedAmount: number | null;
  /**
   * The job's rows of project_quote_billing_summary (placeholder included);
   * null when they could not be read: cotizado and facturado are then unknown.
   */
  quoteBilling:
    | {
        quoted_amount: number | string | null;
        billed_amount: number | string;
        billed_pending_rate?: { currency: string; amount: number | string }[] | null;
      }[]
    | null;
  /** Its direct cost documents and allocation shares, net; null when unreadable. */
  costs:
    | {
        id: string;
        currency: string;
        amount: number;
        /** The document's date and stored rate: convert an amount in another currency. */
        document_date?: string | null;
        exchange_rate?: number | string | null;
      }[]
    | null;
  /** Its technician charges; null when unreadable. */
  technicianCharges:
    | {
        cost_document_id: string;
        net_amount: number | string;
        currency: string;
        charge_date?: string | null;
        document_links: { document: { id: string } }[];
      }[]
    | null;
  /** Every cost document linked to a technician charge of the company; null when unreadable. */
  technicianDocumentIds: ReadonlySet<string> | null;
  /** Converts amounts in another currency (see toJobCurrency); without it they are left out. */
  fx?: ProjectSummaryFx | null;
};

export function projectSummaryFromRows(rows: ProjectSummaryRows): ProjectSummary {
  const billing = rows.quoteBilling;
  const pending = new Map<string, number>();
  for (const quote of billing ?? []) {
    for (const item of quote.billed_pending_rate ?? []) {
      pending.set(item.currency, (pending.get(item.currency) ?? 0) + Number(item.amount));
    }
  }
  return computeProjectSummary({
    currency: rows.currency,
    quoted: billing === null ? null : quotedTotal(billing, rows.projectQuotedAmount),
    billed: billing === null ? null : round2(billing.reduce((sum, quote) => sum + Number(quote.billed_amount), 0)),
    billedPendingRate: [...pending.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amount]) => ({ currency, amount })),
    costs:
      rows.costs === null
        ? null
        : rows.costs.map((cost) => ({
            costDocumentId: cost.id,
            currency: cost.currency,
            amount: cost.amount,
            date: cost.document_date ?? null,
            rateToCompany: cost.exchange_rate ?? null,
          })),
    // Without the charges or their documents there is no telling which costs
    // are a technician's: Gastos, Técnicos and the margin stay unknown.
    technicianCharges:
      rows.technicianCharges === null || rows.technicianDocumentIds === null
        ? null
        : rows.technicianCharges.map((charge) => ({
            costDocumentId: charge.cost_document_id,
            linkedDocumentIds: charge.document_links.map((link) => link.document.id),
            netAmount: Number(charge.net_amount),
            currency: charge.currency,
            date: charge.charge_date ?? null,
          })),
    technicianDocumentIds: rows.technicianDocumentIds,
    fx: rows.fx ?? null,
  });
}

/**
 * Several jobs added up (a client, a business area, a month, the company), in
 * one currency -- the company's. Every job figure converts from the job's
 * currency (with the rate of the job's date). What the job's own cards left
 * out (`excluded`: no rate on its document's date) stays out here too and is
 * listed in `unconverted`, unless it is already in the totals' currency.
 *
 * What has no exchange rate is left out and listed in `unconverted`; a job
 * with an unknown figure (a failed read) is left out of that figure and counted
 * in `unknownJobs`. Neither is ever added as zero without saying so.
 */
export type ProjectSummaryTotals = {
  currency: string;
  jobs: number;
  quoted: number;
  billed: number;
  expenses: number;
  technicians: number;
  margin: number;
  /** Rounded to one decimal; null when nothing positive was billed. */
  marginPct: number | null;
  /** True when some amount was converted from another currency. */
  converted: boolean;
  /** Amounts with no exchange rate: not in the totals above. */
  unconverted: { kind: "cotizado" | "facturado" | "gastos" | "tecnicos"; currency: string; amount: number }[];
  /** Jobs with a figure that could not be read: the totals are short. */
  unknownJobs: number;
};

/** `amount` in `from` on `date` expressed in the totals' currency; null when there is no rate. */
export type SummaryConverter = (amount: number, from: string, date: string) => number | null;

export function totalProjectSummaries(
  items: { summary: ProjectSummary; date: string }[],
  currency: string,
  convert: SummaryConverter,
): ProjectSummaryTotals {
  const sums = { cotizado: 0, facturado: 0, gastos: 0, tecnicos: 0 };
  const unconverted: ProjectSummaryTotals["unconverted"] = [];
  let converted = false;
  let unknownJobs = 0;

  const addUnconverted = (kind: keyof typeof sums, from: string, amount: number) => {
    const existing = unconverted.find((item) => item.kind === kind && item.currency === from);
    if (existing) existing.amount = round2(existing.amount + amount);
    else unconverted.push({ kind, currency: from, amount: round2(amount) });
  };

  const add = (kind: keyof typeof sums, amount: number, from: string, date: string) => {
    if (amount === 0) return;
    if (!from || from === currency) {
      sums[kind] += amount;
      return;
    }
    const value = convert(amount, from, date);
    if (value === null) {
      addUnconverted(kind, from, amount);
      return;
    }
    converted = true;
    sums[kind] += value;
  };

  for (const { summary, date } of items) {
    // No quoted amount is a job without a quote, not a failed read.
    add("cotizado", summary.quoted ?? 0, summary.currency, date);
    if (summary.billed === null || summary.expenses === null || summary.technicians === null) unknownJobs += 1;
    add("facturado", summary.billed ?? 0, summary.currency, date);
    add("gastos", summary.expenses ?? 0, summary.currency, date);
    add("tecnicos", summary.technicians ?? 0, summary.currency, date);
    // Already converted inside the job's figures (with each document's rate).
    if ((summary.converted ?? []).length > 0) converted = true;
    // What the job's cards left out had no rate on its own document's date:
    // it stays out here too (unless it is already in the totals' currency),
    // never retried with the job's date -- the total would count what the
    // job's card says is pending.
    for (const item of summary.excluded) {
      if (item.currency === currency) sums[item.kind] += item.amount;
      else addUnconverted(item.kind, item.currency, item.amount);
    }
  }

  const billed = round2(sums.facturado);
  const expenses = round2(sums.gastos);
  const technicians = round2(sums.tecnicos);
  const margin = round2(billed - (expenses + technicians));
  const pct = marginPercent(margin, billed);

  return {
    currency,
    jobs: items.length,
    quoted: round2(sums.cotizado),
    billed,
    expenses,
    technicians,
    margin,
    marginPct: pct === null ? null : Math.round(pct * 10) / 10,
    converted,
    unconverted,
    unknownJobs,
  };
}
