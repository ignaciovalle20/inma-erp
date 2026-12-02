import "server-only";

import type { createClient } from "@/lib/supabase/server";
import {
  planPeriodRecalculation,
  poolsToResplit,
  type RecalcPlan,
  type RecalcPool,
} from "@/lib/recurringPeriods";

type Supabase = Awaited<ReturnType<typeof createClient>>;

export type PeriodRecalcPreview = {
  /** Collected cycles left alone (the default). */
  plan: RecalcPlan;
  /** Collected cycles re-labelled too (only their period changes). */
  planWithCollected: RecalcPlan;
  /**
   * MS-licenses pools each plan affects (poolsToResplit): `resplit` to split
   * again after applying, `keep` to leave as they are (the service would
   * have no cycle in that month).
   */
  pools: { resplit: RecalcPool[]; keep: RecalcPool[] };
  poolsWithCollected: { resplit: RecalcPool[]; keep: RecalcPool[] };
};

/**
 * "Recalcular período" for one service of the company: its cycles against
 * the rule of its current mode (planPeriodRecalculation), both without and
 * with collected cycles, and the MS-licenses pools to split again after
 * applying (the pool is split by period: recurring_service_cost_pool_shares).
 * Runs with the caller's session, so RLS keeps it to their own company.
 * `preview` is null when the service is not found or a read failed (`failed`).
 */
export async function loadPeriodRecalcPreview(
  supabase: Supabase,
  companyId: string,
  serviceId: string,
): Promise<{ preview: PeriodRecalcPreview | null; failed: boolean }> {
  const { data: service, error: serviceError } = await supabase
    .from("recurring_services")
    .select("id, periodicity, invoicing_mode, start_date, end_date, service_type, uses_cost_pool, currency")
    .eq("id", serviceId)
    .eq("company_id", companyId)
    .maybeSingle();

  if (serviceError) {
    console.error(serviceError);
    return { preview: null, failed: true };
  }
  if (!service) return { preview: null, failed: false };

  const { data: cycles, error: cyclesError } = await supabase
    .from("recurring_service_occurrences")
    .select(
      "id, period, billing_month, status, sales_document_id, created_at, sales_allocations(id), recurring_service_cost_allocations(cost_pool_id)",
    )
    .eq("recurring_service_id", serviceId);

  if (cyclesError) {
    console.error(cyclesError);
    return { preview: null, failed: true };
  }

  let companyPools: RecalcPool[] = [];
  if (service.uses_cost_pool && service.service_type) {
    const { data: pools, error: poolsError } = await supabase
      .from("recurring_service_cost_pools")
      .select("id, period, currency")
      .eq("company_id", companyId)
      .eq("service_type", service.service_type as string)
      // The split only takes cycles of the pool's currency.
      .eq("currency", service.currency as string)
      .order("period");
    if (poolsError) {
      console.error(poolsError);
      return { preview: null, failed: true };
    }
    companyPools = (pools ?? []) as RecalcPool[];
  }

  type Row = {
    id: string;
    period: string;
    billing_month: string;
    status: string;
    sales_document_id: string | null;
    created_at: string;
    sales_allocations: { id: string }[] | null;
    recurring_service_cost_allocations: { cost_pool_id: string }[] | null;
  };

  const rule = {
    periodicity: service.periodicity as string,
    invoicingMode: service.invoicing_mode as string,
    startDate: service.start_date as string,
    endDate: (service.end_date as string | null) ?? null,
  };
  const recalcCycles = ((cycles ?? []) as Row[]).map((row) => ({
    id: row.id,
    period: row.period,
    billingMonth: row.billing_month,
    status: row.status,
    hasInvoice: Boolean(row.sales_document_id) || (row.sales_allocations ?? []).length > 0,
    poolIds: (row.recurring_service_cost_allocations ?? []).map((share) => share.cost_pool_id),
    createdAt: row.created_at,
  }));

  const plan = planPeriodRecalculation(rule, recalcCycles);
  const planWithCollected = planPeriodRecalculation(rule, recalcCycles, { includeCollected: true });

  return {
    preview: {
      plan,
      planWithCollected,
      pools: poolsToResplit(plan, companyPools, recalcCycles),
      poolsWithCollected: poolsToResplit(planWithCollected, companyPools, recalcCycles),
    },
    failed: false,
  };
}
