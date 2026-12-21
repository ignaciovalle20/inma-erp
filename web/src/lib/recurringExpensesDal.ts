import "server-only";

import { createClient } from "@/lib/supabase/server";
import { getSession } from "@/lib/dal";
import type { RecurringExpenseFrequency, RecurringExpenseStatus } from "@/lib/recurringExpenses";

/**
 * Gastos recurrentes (20261219010000), read with the caller's session (RLS
 * by company). The month figures themselves come from the report engine
 * (lib/reporting.ts getRecurringExpenseMonthDetail), so the module's screen
 * and the monthly result always agree.
 */

export type RecurringExpense = {
  id: string;
  company_id: string;
  description: string;
  supplier_id: string | null;
  supplier_name: string | null;
  category: string | null;
  currency: string;
  expected_amount: number;
  frequency: RecurringExpenseFrequency;
  start_date: string;
  end_date: string | null;
  status: RecurringExpenseStatus;
  usually_invoiced: boolean;
  notes: string | null;
};

const EXPENSE_COLUMNS =
  "id, company_id, description, supplier_id, category, currency, expected_amount, frequency, start_date, end_date, status, usually_invoiced, notes, suppliers(name)";

type ExpenseRecord = Omit<RecurringExpense, "supplier_name" | "expected_amount"> & {
  expected_amount: number | string;
  suppliers: { name: string | null } | { name: string | null }[] | null;
};

function toExpense(row: ExpenseRecord): RecurringExpense {
  const supplier = Array.isArray(row.suppliers) ? row.suppliers[0] : row.suppliers;
  const { suppliers, ...rest } = row;
  void suppliers;
  return { ...rest, expected_amount: Number(row.expected_amount ?? 0), supplier_name: supplier?.name ?? null };
}

export async function getRecurringExpenses(companyId: string): Promise<RecurringExpense[]> {
  const user = await getSession();
  if (!user) return [];
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expenses")
    .select(EXPENSE_COLUMNS)
    .eq("company_id", companyId)
    .order("description");
  if (error) {
    console.error(error);
    throw new Error("No se pudieron leer los gastos recurrentes.");
  }
  return ((data ?? []) as unknown as ExpenseRecord[]).map(toExpense);
}

export async function getRecurringExpense(companyId: string, expenseId: string): Promise<RecurringExpense | null> {
  const user = await getSession();
  if (!user) return null;
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expenses")
    .select(EXPENSE_COLUMNS)
    .eq("company_id", companyId)
    .eq("id", expenseId)
    .maybeSingle();
  if (error) {
    console.error(error);
    throw new Error("No se pudo leer el gasto recurrente.");
  }
  return data ? toExpense(data as unknown as ExpenseRecord) : null;
}

export type RecurringExpensePeriodDetail = {
  id: string;
  recurring_expense_id: string;
  period: string;
  status: string;
  expected_amount: number;
  confirmed_amount: number | null;
  currency: string;
  cost_document_id: string | null;
  notes: string | null;
  expense: RecurringExpense;
};

export async function getRecurringExpensePeriod(
  companyId: string,
  periodId: string,
): Promise<RecurringExpensePeriodDetail | null> {
  const user = await getSession();
  if (!user) return null;
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expense_periods")
    .select(
      `id, recurring_expense_id, period, status, expected_amount, confirmed_amount, currency, cost_document_id, notes, recurring_expenses(${EXPENSE_COLUMNS})`,
    )
    .eq("company_id", companyId)
    .eq("id", periodId)
    .maybeSingle();
  if (error) {
    console.error(error);
    throw new Error("No se pudo leer el período.");
  }
  if (!data) return null;
  const row = data as unknown as Omit<RecurringExpensePeriodDetail, "expense" | "expected_amount" | "confirmed_amount"> & {
    expected_amount: number | string;
    confirmed_amount: number | string | null;
    recurring_expenses: ExpenseRecord | ExpenseRecord[] | null;
  };
  const expense = Array.isArray(row.recurring_expenses) ? row.recurring_expenses[0] : row.recurring_expenses;
  if (!expense) return null;
  return {
    id: row.id,
    recurring_expense_id: row.recurring_expense_id,
    period: row.period,
    status: row.status,
    expected_amount: Number(row.expected_amount ?? 0),
    confirmed_amount: row.confirmed_amount === null ? null : Number(row.confirmed_amount),
    currency: row.currency,
    cost_document_id: row.cost_document_id,
    notes: row.notes,
    expense: toExpense(expense),
  };
}

export type InvoiceCandidate = {
  cost_document_id: string;
  supplier_name: string | null;
  document_date: string;
  effective_month: string;
  document_label: string | null;
  currency: string;
  net_amount: number;
  same_supplier: boolean;
  month_distance: number;
  amount_difference: number | null;
};

/** Invoices that could be this period's, best first (recurring_expense_period_candidates). */
export async function getInvoiceCandidates(periodId: string): Promise<{ candidates: InvoiceCandidate[]; error: boolean }> {
  const user = await getSession();
  if (!user) return { candidates: [], error: false };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("recurring_expense_period_candidates", { p_period_id: periodId });
  if (error) {
    console.error(error);
    return { candidates: [], error: true };
  }
  return {
    error: false,
    candidates: ((data ?? []) as Record<string, unknown>[]).map((row) => ({
      cost_document_id: String(row.cost_document_id),
      supplier_name: (row.supplier_name as string | null) ?? null,
      document_date: String(row.document_date),
      effective_month: String(row.effective_month),
      document_label: (row.document_label as string | null) ?? null,
      currency: String(row.currency),
      net_amount: Number(row.net_amount ?? 0),
      same_supplier: Boolean(row.same_supplier),
      month_distance: Number(row.month_distance ?? 0),
      amount_difference: row.amount_difference === null ? null : Number(row.amount_difference),
    })),
  };
}

/**
 * On-demand generation (like the services' module opening a month): the
 * company's missing periods through today's month. Idempotent; best effort.
 * No auto-link here: it would undo a link the user just removed.
 */
export async function ensureRecurringExpensePeriods(companyId: string): Promise<void> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("generate_recurring_expense_periods", { p_company_id: companyId });
  if (error) console.error(error);
}

/** How many periods an expense has (its currency is fixed once it has any). Null when it can't be read. */
export async function getRecurringExpensePeriodCount(expenseId: string): Promise<number | null> {
  const supabase = await createClient();
  const { count, error } = await supabase
    .from("recurring_expense_periods")
    .select("id", { count: "exact", head: true })
    .eq("recurring_expense_id", expenseId);
  if (error) {
    console.error(error);
    return null;
  }
  return count ?? 0;
}

/**
 * After importing purchases: links each imported invoice to its recurring
 * expense's period when unambiguous (auto_link_recurring_expense_documents:
 * same supplier and month, the only candidate both ways). Best effort: the
 * import is already committed. Returns how many it linked.
 */
export async function autoLinkRecurringExpenses(
  supabase: Awaited<ReturnType<typeof createClient>>,
  companyId: string,
  documentIds: string[],
): Promise<number> {
  if (documentIds.length === 0) return 0;
  const { error: generateError } = await supabase.rpc("generate_recurring_expense_periods", {
    p_company_id: companyId,
  });
  if (generateError) console.error(generateError);
  const { data, error } = await supabase.rpc("auto_link_recurring_expense_documents", {
    p_company_id: companyId,
    p_document_ids: documentIds,
  });
  if (error) {
    console.error(error);
    return 0;
  }
  return Number(data ?? 0);
}
