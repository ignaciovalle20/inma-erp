"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCompanyForEdit } from "@/lib/dal";
import { companyConfig, resolveDocumentCurrency } from "@/lib/companyConfig";
import {
  RECURRING_EXPENSE_FREQUENCIES,
  RECURRING_EXPENSE_STATUSES,
  type RecurringExpenseFrequency,
  type RecurringExpenseStatus,
} from "@/lib/recurringExpenses";

/**
 * Gastos recurrentes (20261219010000): the template's CRUD and the period
 * actions (confirm without invoice, link / unlink an invoice, void, reopen,
 * edit the expected amount). Every rule (same company, one document per
 * period, what a document must be to link) is the database's; these only
 * read the form and turn its errors into words.
 */

type ActionResult = { error: string | null };

const GENERIC_ERROR = "Algo salió mal. Intentá de nuevo.";

function revalidate(companyId: string) {
  revalidatePath(`/companies/${companyId}/recurring-expenses`, "layout");
  revalidatePath(`/companies/${companyId}/reports/monthly-result`, "layout");
  revalidatePath(`/companies/${companyId}`);
}

/** The database's own message when one of our triggers raised it (P0001, in Spanish), else a generic one. */
function messageOf(error: { message?: string; code?: string } | null): string {
  if (!error) return GENERIC_ERROR;
  if (error.code === "23505") return "Este documento ya está vinculado a otro período de gasto recurrente.";
  if (error.code === "P0001" && error.message) return error.message;
  return GENERIC_ERROR;
}

function parseAmount(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : Number.NaN;
}

// ---------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------

export type ExpenseFormValues = {
  description: string;
  category: string;
  supplier_id: string;
  currency: string;
  expected_amount: string;
  frequency: string;
  start_date: string;
  end_date: string;
  status: string;
  usually_invoiced: boolean;
  notes: string;
};

export type ExpenseFormState = { error: string | null; values: ExpenseFormValues };

function readExpenseForm(formData: FormData): ExpenseFormValues {
  const text = (name: string) => {
    const value = formData.get(name);
    return typeof value === "string" ? value : "";
  };
  return {
    description: text("description"),
    category: text("category"),
    supplier_id: text("supplier_id"),
    currency: text("currency"),
    expected_amount: text("expected_amount"),
    frequency: text("frequency") || "monthly",
    start_date: text("start_date"),
    end_date: text("end_date"),
    status: text("status") || "active",
    usually_invoiced: formData.get("usually_invoiced") === "on",
    notes: text("notes"),
  };
}

type ExpenseRow = {
  description: string;
  category: string | null;
  supplier_id: string | null;
  currency: string;
  expected_amount: number;
  frequency: RecurringExpenseFrequency;
  start_date: string;
  end_date: string | null;
  status: RecurringExpenseStatus;
  usually_invoiced: boolean;
  notes: string | null;
};

function validateExpense(
  values: ExpenseFormValues,
  company: { country: string | null; currency: string },
): { row: ExpenseRow } | { error: string } {
  if (!values.description.trim()) return { error: "Escribí una descripción (ej. Contador, Celular, Arriendo)." };
  const currency = resolveDocumentCurrency(companyConfig(company), values.currency);
  if (!currency) return { error: "Elegí la moneda del gasto." };
  const amount = parseAmount(values.expected_amount);
  if (amount === null || Number.isNaN(amount)) return { error: "El monto esperado tiene que ser un número (neto, sin IVA)." };
  if (!RECURRING_EXPENSE_FREQUENCIES.includes(values.frequency as RecurringExpenseFrequency)) {
    return { error: "Elegí si es mensual o anual." };
  }
  if (!RECURRING_EXPENSE_STATUSES.includes(values.status as RecurringExpenseStatus)) {
    return { error: "Estado inválido." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.start_date)) return { error: "Indicá la fecha de inicio." };
  const endDate = values.end_date.trim() || null;
  if (endDate && endDate < values.start_date) return { error: "La fecha de fin no puede ser anterior al inicio." };
  return {
    row: {
      description: values.description.trim(),
      category: values.category.trim() || null,
      supplier_id: values.supplier_id.trim() || null,
      currency,
      expected_amount: amount,
      frequency: values.frequency as RecurringExpenseFrequency,
      start_date: values.start_date,
      end_date: endDate,
      status: values.status as RecurringExpenseStatus,
      usually_invoiced: values.usually_invoiced,
      notes: values.notes.trim() || null,
    },
  };
}

export async function createRecurringExpense(
  companyId: string,
  _prev: ExpenseFormState,
  formData: FormData,
): Promise<ExpenseFormState> {
  const values = readExpenseForm(formData);
  const membership = await getCompanyForEdit(companyId);
  if (!membership) return { error: "No tenés acceso a esta empresa.", values };

  const parsed = validateExpense(values, membership.company);
  if ("error" in parsed) return { error: parsed.error, values };

  const supabase = await createClient();
  const { error } = await supabase
    .from("recurring_expenses")
    .insert({ company_id: companyId, ...parsed.row })
    .select("id")
    .single();
  if (error) {
    console.error(error);
    return { error: messageOf(error), values };
  }

  revalidate(companyId);
  redirect(`/companies/${companyId}/recurring-expenses/expenses?creado=1`);
}

export async function updateRecurringExpense(
  companyId: string,
  expenseId: string,
  _prev: ExpenseFormState,
  formData: FormData,
): Promise<ExpenseFormState> {
  const values = readExpenseForm(formData);
  const membership = await getCompanyForEdit(companyId);
  if (!membership) return { error: "No tenés acceso a esta empresa.", values };

  const parsed = validateExpense(values, membership.company);
  if ("error" in parsed) return { error: parsed.error, values };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expenses")
    .update(parsed.row)
    .eq("id", expenseId)
    .eq("company_id", companyId)
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(error);
    return { error: messageOf(error), values };
  }
  if (!data) return { error: "No se encontró el gasto.", values };

  revalidate(companyId);
  redirect(`/companies/${companyId}/recurring-expenses/expenses?guardado=1`);
}

/**
 * Deletes the template with all its periods. A linked invoice goes back to
 * being a plain general cost (the link lives on the period).
 */
export async function deleteRecurringExpense(companyId: string, expenseId: string): Promise<ActionResult> {
  const membership = await getCompanyForEdit(companyId);
  if (!membership) return { error: "No tenés acceso a esta empresa." };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expenses")
    .delete()
    .eq("id", expenseId)
    .eq("company_id", companyId)
    .select("id");
  if (error) {
    console.error(error);
    return { error: messageOf(error) };
  }
  if (!data || data.length === 0) return { error: "No se encontró el gasto." };

  revalidate(companyId);
  redirect(`/companies/${companyId}/recurring-expenses/expenses?eliminado=1`);
}

// ---------------------------------------------------------------------
// Periods
// ---------------------------------------------------------------------

async function updatePeriod(
  companyId: string,
  periodId: string,
  fields: Record<string, unknown>,
): Promise<ActionResult> {
  const membership = await getCompanyForEdit(companyId);
  if (!membership) return { error: "No tenés acceso a esta empresa." };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_expense_periods")
    .update(fields)
    .eq("id", periodId)
    .eq("company_id", companyId)
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(error);
    if (error.code === "23514") return { error: "Desvinculá la factura antes de cambiar el estado del período." };
    return { error: messageOf(error) };
  }
  if (!data) return { error: "No se encontró el período." };

  revalidate(companyId);
  return { error: null };
}

/** "Confirmar sin factura": the real cost of the month is this amount (default: the expected). */
export async function confirmPeriod(companyId: string, periodId: string, formData: FormData): Promise<ActionResult> {
  const amount = parseAmount(formData.get("amount"));
  if (amount === null || Number.isNaN(amount)) return { error: "Indicá el monto real (neto, sin IVA)." };
  const notes = formData.get("notes");
  return updatePeriod(companyId, periodId, {
    status: "confirmed",
    confirmed_amount: amount,
    ...(typeof notes === "string" && notes.trim() ? { notes: notes.trim() } : {}),
  });
}

/** "Anular": no expense this month. */
export async function voidPeriod(companyId: string, periodId: string): Promise<ActionResult> {
  return updatePeriod(companyId, periodId, { status: "voided" });
}

/** "Reabrir": back to the estimate (from confirmed or voided). */
export async function reopenPeriod(companyId: string, periodId: string): Promise<ActionResult> {
  return updatePeriod(companyId, periodId, { status: "estimated", confirmed_amount: null });
}

/** "Vincular factura": the chosen purchase invoice is this period's real cost. */
export async function linkPeriod(companyId: string, periodId: string, costDocumentId: string): Promise<ActionResult> {
  return updatePeriod(companyId, periodId, { cost_document_id: costDocumentId });
}

/** "Desvincular": back to confirmed (if it had a confirmed amount) or estimated -- the database decides. */
export async function unlinkPeriod(companyId: string, periodId: string): Promise<ActionResult> {
  return updatePeriod(companyId, periodId, { cost_document_id: null });
}

/** Edits the period's expected amount (its own copy of the template's). */
export async function updatePeriodExpected(
  companyId: string,
  periodId: string,
  formData: FormData,
): Promise<ActionResult> {
  const amount = parseAmount(formData.get("expected_amount"));
  if (amount === null || Number.isNaN(amount)) return { error: "El monto esperado tiene que ser un número." };
  return updatePeriod(companyId, periodId, { expected_amount: amount });
}

/**
 * "Buscar facturas": generates the missing periods and links every
 * unambiguous invoice of the company (same supplier, same month, the only
 * candidate both ways). Returns how many it linked.
 */
export async function autoLinkInvoices(companyId: string): Promise<ActionResult & { linked?: number }> {
  const membership = await getCompanyForEdit(companyId);
  if (!membership) return { error: "No tenés acceso a esta empresa." };

  const supabase = await createClient();
  const { error: generateError } = await supabase.rpc("generate_recurring_expense_periods", {
    p_company_id: companyId,
  });
  if (generateError) console.error(generateError);
  const { data, error } = await supabase.rpc("auto_link_recurring_expense_documents", {
    p_company_id: companyId,
    p_document_ids: null,
  });
  if (error) {
    console.error(error);
    return { error: messageOf(error) };
  }
  revalidate(companyId);
  return { error: null, linked: Number(data ?? 0) };
}
