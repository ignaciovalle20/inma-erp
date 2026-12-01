"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { loadPeriodRecalcPreview } from "@/lib/recurringPeriodRecalc";

export type PeriodRecalcResult = {
  error: string | null;
  moved: number;
  deleted: number;
  poolSharesMoved: number;
};

const GENERIC_ERROR = "Algo salió mal. Probá de nuevo.";

/**
 * "Recalcular período": applies the plan the preview showed. The plan is
 * computed again here from the database (never taken from the browser) and
 * must still match what the person saw (`expected`); the database function
 * re-checks every step, refuses voided cycles (and collected ones unless
 * `includeCollected`, which only changes their period) and runs it all in
 * one transaction (apply_recurring_service_period_recalc, 20261130030000).
 */
export async function applyPeriodRecalc(
  companyId: string,
  serviceId: string,
  expected: { moves: number; deletes: number; includeCollected?: boolean },
): Promise<PeriodRecalcResult> {
  const empty = { moved: 0, deleted: 0, poolSharesMoved: 0 };
  const includeCollected = expected.includeCollected === true;
  const supabase = await createClient();
  const { preview, failed } = await loadPeriodRecalcPreview(supabase, companyId, serviceId);

  if (!preview) {
    return { error: failed ? GENERIC_ERROR : "No se encontró el servicio.", ...empty };
  }
  const plan = includeCollected ? preview.planWithCollected : preview.plan;
  if (plan.moves.length !== expected.moves || plan.deletes.length !== expected.deletes) {
    return { error: "Los ciclos cambiaron desde la vista previa. Actualizá la página y revisala de nuevo.", ...empty };
  }
  if (plan.moves.length === 0 && plan.deletes.length === 0) {
    return { error: "No hay ciclos para recalcular.", ...empty };
  }

  const { data, error } = await supabase.rpc("apply_recurring_service_period_recalc", {
    p_service_id: serviceId,
    p_moves: plan.moves,
    p_deletes: plan.deletes,
    p_include_collected: includeCollected,
  });

  if (error) {
    console.error(error);
    // Our own refusals (raise exception) are written for the person.
    return { error: error.code === "P0001" ? error.message : GENERIC_ERROR, ...empty };
  }

  const result = (data ?? {}) as { moved?: number; deleted?: number; pool_shares_moved?: number };
  revalidatePath(`/companies/${companyId}/recurring-services`, "layout");
  revalidatePath(`/companies/${companyId}/costs/ms-licenses`, "layout");
  return {
    error: null,
    moved: Number(result.moved ?? 0),
    deleted: Number(result.deleted ?? 0),
    poolSharesMoved: Number(result.pool_shares_moved ?? 0),
  };
}
