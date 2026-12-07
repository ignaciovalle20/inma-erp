"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { suggestAllocations } from "@/lib/salesAllocations";
import type { SalesAllocation } from "@/lib/salesAllocationsShared";

export type AllocationRowInput = {
  /** "project": a job as a whole, with no internal quote yet (resolved to it on save). */
  target_type: "period" | "quote" | "project";
  target_id: string;
  amount: string;
  status: "suggested" | "confirmed";
  notes: string;
  suggestion_reason: SalesAllocation["suggestion_reason"];
};

export type SaveAllocationsResult = { error: string | null };

const GENERIC_ERROR = "Algo salió mal. Probá de nuevo.";

function revalidateAllocations(companyId: string, salesDocumentId: string) {
  revalidatePath(`/companies/${companyId}/sales/${salesDocumentId}/allocations`);
  revalidatePath(`/companies/${companyId}/sales/reconcile`);
  revalidatePath(`/companies/${companyId}/sales`);
  // Periods change state; jobs show billed vs. quoted.
  revalidatePath(`/companies/${companyId}/recurring-services`, "layout");
  revalidatePath(`/companies/${companyId}/projects`, "layout");
}

/** The database error a person can act on, in Spanish. */
function describe(message: string): string {
  if (message.includes("exceed")) return "Las asignaciones suman más que el neto de la factura.";
  if (message.includes("voided period")) return "Uno de los períodos está anulado.";
  if (message.includes("cannot be allocated")) return "Este documento no se puede asignar (nota de crédito o anulado).";
  if (message.includes("same company")) return "Uno de los destinos no es de esta empresa.";
  if (message.includes("duplicate key")) return "Hay un destino repetido.";
  return GENERIC_ERROR;
}

/**
 * Replaces every allocation of the document (set_sales_allocations, one
 * transaction). The total can't exceed the document's net -- checked here
 * for the message and again by the database.
 */
export async function saveSalesAllocations(
  companyId: string,
  salesDocumentId: string,
  rows: AllocationRowInput[],
): Promise<SaveAllocationsResult> {
  const supabase = await createClient();

  const { data: document, error: documentError } = await supabase
    .from("sales_documents")
    .select("id, net_amount, currency, document_type, voided, annulled_by_document_id")
    .eq("id", salesDocumentId)
    .eq("company_id", companyId)
    .maybeSingle();

  if (documentError) {
    console.error(documentError);
    return { error: GENERIC_ERROR };
  }
  if (!document) {
    return { error: "No se encontró este documento en la empresa." };
  }

  // A job as a whole ("Trabajo sin cotización", or "Trabajo completo" when it
  // has quotes) takes the document through its internal quote, created when
  // missing (project_job_quote_id), so it never shows up as a quote anywhere.
  const resolved: AllocationRowInput[] = [];
  for (const row of rows) {
    if (row.target_type !== "project") {
      resolved.push(row);
      continue;
    }
    const { data: project } = await supabase
      .from("projects")
      .select("id")
      .eq("id", row.target_id)
      .eq("company_id", companyId)
      .maybeSingle();
    if (!project) return { error: "Uno de los trabajos no es de esta empresa." };
    const { data: quoteId, error: quoteError } = await supabase.rpc("project_job_quote_id", {
      p_project_id: row.target_id,
    });
    if (quoteError || typeof quoteId !== "string") {
      if (quoteError) console.error(quoteError);
      return { error: GENERIC_ERROR };
    }
    resolved.push({ ...row, target_type: "quote", target_id: quoteId });
  }
  rows = resolved;

  const seen = new Set<string>();
  let total = 0;
  for (const row of rows) {
    const amount = Number(row.amount);
    if (!row.target_id || !["period", "quote"].includes(row.target_type)) {
      return { error: "Cada fila necesita un destino." };
    }
    if (!row.amount.trim() || !Number.isFinite(amount) || amount <= 0) {
      return { error: "Cada fila necesita un monto mayor que cero." };
    }
    const key = `${row.target_type}:${row.target_id}`;
    if (seen.has(key)) return { error: "Hay un destino repetido." };
    seen.add(key);
    total += amount;
  }

  const tolerance = document.currency === "CLP" ? 0.5 : 0.005;
  if (total > Number(document.net_amount) + tolerance) {
    return { error: "Las asignaciones suman más que el neto de la factura." };
  }

  const { error } = await supabase.rpc("set_sales_allocations", {
    p_sales_document_id: salesDocumentId,
    p_allocations: rows.map((row) => ({
      target_type: row.target_type,
      target_id: row.target_id,
      amount: Number(row.amount),
      status: row.status === "suggested" ? "suggested" : "confirmed",
      notes: row.notes.trim() || null,
      suggestion_reason: row.suggestion_reason,
    })),
  });

  if (error) {
    console.error(error);
    return { error: describe(error.message ?? "") };
  }

  revalidateAllocations(companyId, salesDocumentId);
  return { error: null };
}

/** The automatic suggestion for this one document (lib/allocationSuggestions.ts). */
export async function suggestForDocument(
  companyId: string,
  salesDocumentId: string,
): Promise<{ error: string | null; created: number }> {
  const supabase = await createClient();
  const result = await suggestAllocations(supabase, companyId, [salesDocumentId]);
  if (result.error) return { error: GENERIC_ERROR, created: 0 };
  revalidateAllocations(companyId, salesDocumentId);
  return { error: null, created: result.created };
}
