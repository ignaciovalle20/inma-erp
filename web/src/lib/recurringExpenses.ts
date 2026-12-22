/**
 * Gastos recurrentes operativos (20261219010000): the company's own fixed
 * costs (accountant, phones, software, rent...) -- no job, no client. They
 * are GENERAL costs of each month. Shared by the reports (lib/reporting.ts)
 * and the module's screens; no server-only code here.
 *
 * Each period counts ONCE in the month it belongs to:
 *   linked     -> the linked purchase invoice's net (its own currency and
 *                 stored rate); the expected amount is ignored. That invoice
 *                 is taken out of the general cost documents
 *                 (cost_documents.recurring_expense_linked_amount), so it is
 *                 never also a loose general cost.
 *   confirmed  -> the amount confirmed without an invoice.
 *   estimated  -> the expected amount, flagged as provisional (a pending
 *                 cost is not zero).
 *   voided     -> nothing.
 */

export const RECURRING_EXPENSE_PERIOD_STATUSES = ["estimated", "confirmed", "linked", "voided"] as const;
export type RecurringExpensePeriodStatus = (typeof RECURRING_EXPENSE_PERIOD_STATUSES)[number];

export const RECURRING_EXPENSE_PERIOD_STATUS_LABELS: Record<RecurringExpensePeriodStatus, string> = {
  estimated: "Estimado",
  confirmed: "Confirmado sin factura",
  linked: "Con factura",
  voided: "Anulado",
};

export const RECURRING_EXPENSE_STATUSES = ["active", "paused", "cancelled"] as const;
export type RecurringExpenseStatus = (typeof RECURRING_EXPENSE_STATUSES)[number];

export const RECURRING_EXPENSE_STATUS_LABELS: Record<RecurringExpenseStatus, string> = {
  active: "Activo",
  paused: "Pausado",
  cancelled: "Cancelado",
};

export const RECURRING_EXPENSE_FREQUENCIES = ["monthly", "annual"] as const;
export type RecurringExpenseFrequency = (typeof RECURRING_EXPENSE_FREQUENCIES)[number];

export const RECURRING_EXPENSE_FREQUENCY_LABELS: Record<RecurringExpenseFrequency, string> = {
  monthly: "Mensual",
  annual: "Anual",
};

/** Suggestions for the free-text category (the field accepts anything). */
export const RECURRING_EXPENSE_CATEGORY_SUGGESTIONS = [
  "Contabilidad",
  "Telefonía e internet",
  "Software y suscripciones",
  "Arriendo",
  "Servicios básicos",
  "Seguros",
  "Bancos y comisiones",
  "Otros",
];

type LinkedDocument = {
  net_amount: number | string | null;
  currency: string;
  exchange_rate?: number | string | null;
  document_date: string;
};

export type RecurringExpensePeriodCostInput = {
  period: string;
  status: string;
  expected_amount: number | string | null;
  confirmed_amount?: number | string | null;
  currency: string;
  exchange_rate?: number | string | null;
  cost_documents?: LinkedDocument | LinkedDocument[] | null;
};

/** What a period costs and where the figure comes from. */
export type RecurringExpensePeriodCost = {
  amount: number;
  currency: string;
  /** Stored rate (units of the company's currency per unit of `currency`); null = look it up. */
  rate: number | string | null;
  /** Date that picks the rate when there is no stored one. */
  date: string;
  basis: "invoice" | "confirmed" | "estimated";
};

function firstOf<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * The one figure a period adds to its month (see the rules above), or null
 * for a voided period. A linked period whose document can't be read falls
 * back to what it had before the link (confirmed, else expected) and is
 * reported as such, never as zero.
 */
export function recurringExpensePeriodCost(row: RecurringExpensePeriodCostInput): RecurringExpensePeriodCost | null {
  if (row.status === "voided") return null;

  const own = (amount: number | string | null | undefined, basis: "confirmed" | "estimated") => ({
    amount: Number(amount ?? 0),
    currency: row.currency,
    rate: row.exchange_rate ?? null,
    date: row.period,
    basis,
  });

  if (row.status === "linked") {
    const document = firstOf(row.cost_documents);
    if (document) {
      return {
        amount: Number(document.net_amount ?? 0),
        currency: document.currency,
        rate: document.exchange_rate ?? null,
        date: document.document_date ?? row.period,
        basis: "invoice",
      };
    }
    return row.confirmed_amount !== null && row.confirmed_amount !== undefined
      ? own(row.confirmed_amount, "confirmed")
      : own(row.expected_amount, "estimated");
  }

  if (row.status === "confirmed") {
    return own(row.confirmed_amount ?? row.expected_amount, "confirmed");
  }

  return own(row.expected_amount, "estimated");
}

/**
 * The part of a cost document that is still a loose general cost: its net
 * minus what is already counted elsewhere -- recurring service cost periods
 * (service_allocated_amount), technician charges it backs
 * (technician_linked_amount) and a recurring expense period it is linked to
 * (recurring_expense_linked_amount). Rows without the fields (older
 * fixtures) have nothing counted elsewhere.
 */
export function generalNet(row: {
  net_amount: number | string | null;
  service_allocated_amount?: number | string | null;
  technician_linked_amount?: number | string | null;
  recurring_expense_linked_amount?: number | string | null;
}): number {
  return (
    Number(row.net_amount ?? 0) -
    Number(row.service_allocated_amount ?? 0) -
    Number(row.technician_linked_amount ?? 0) -
    Number(row.recurring_expense_linked_amount ?? 0)
  );
}
