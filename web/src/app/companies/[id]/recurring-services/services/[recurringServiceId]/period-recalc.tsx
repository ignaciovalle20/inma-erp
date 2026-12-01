"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/Badge";
import { monthLabel } from "@/lib/period";
import { boardBadge } from "@/lib/recurringServicePending";
import type { RecalcAction, RecalcPlan, RecalcPool, RecalcRow } from "@/lib/recurringPeriods";
import { applyPeriodRecalc } from "./recalc-actions";

const ACTION_LABELS: Record<RecalcAction, { label: string; variant: "positive" | "warning" | "negative" | "neutral" }> = {
  move: { label: "Se recalcula", variant: "positive" },
  delete_duplicate: { label: "Se elimina (duplicado)", variant: "warning" },
  blocked_collected: { label: "Cobrado: no se toca", variant: "neutral" },
  conflict: { label: "Resolver a mano", variant: "negative" },
  no_rule: { label: "Resolver a mano", variant: "negative" },
};

function actionLabel(row: RecalcRow) {
  if (row.action === "move" && row.labelOnly) return { label: "Solo etiqueta (cobrado)", variant: "positive" as const };
  return ACTION_LABELS[row.action];
}

const primaryButton =
  "min-h-10 rounded-lg bg-[var(--color-accent-strong)] px-3 py-1.5 text-[13px] font-medium text-white disabled:opacity-60 md:min-h-0";

function PoolLinks({ companyId, pools }: { companyId: string; pools: RecalcPool[] }) {
  return (
    <>
      {pools.map((pool, index) => (
        <span key={pool.id}>
          {index > 0 ? ", " : ""}
          <Link
            href={`/companies/${companyId}/costs/ms-licenses/${pool.id}`}
            className="font-medium capitalize text-[var(--color-accent-strong)]"
          >
            {monthLabel(pool.period.slice(0, 7))}
            {pools.some((p) => p.currency !== pool.currency) ? ` (${pool.currency})` : ""}
          </Link>
        </span>
      ))}
    </>
  );
}

/**
 * "Recalcular período" on a service's page: shown when some cycles carry a
 * period that is not the one of the service's current mode (typically
 * after switching vencido <-> anticipado). Preview first, then one
 * confirmation. Collected cycles are left alone unless the person ticks
 * "incluir cobrados" (then only their period changes); conflicts are listed
 * but never changed. Since the MS-licenses pool is split by period, it says
 * which pools to split again afterwards.
 */
export function PeriodRecalcSection({
  companyId,
  serviceId,
  plan,
  planWithCollected,
  pools,
  poolsWithCollected,
  modeLabel,
}: {
  companyId: string;
  serviceId: string;
  plan: RecalcPlan;
  planWithCollected: RecalcPlan;
  pools: { resplit: RecalcPool[]; keep: RecalcPool[] };
  poolsWithCollected: { resplit: RecalcPool[]; keep: RecalcPool[] };
  modeLabel: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [includeCollected, setIncludeCollected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; pools: RecalcPool[] } | null>(null);

  const current = includeCollected ? planWithCollected : plan;
  const currentPools = includeCollected ? poolsWithCollected : pools;
  const moves = current.moves.length;
  const deletes = current.deletes.length;
  const actionable = moves + deletes;
  const collectedCount = plan.rows.filter((row) => row.action === "blocked_collected").length;

  function apply() {
    const labelOnly = current.rows.filter((row) => row.labelOnly).length;
    const parts = [
      moves > 0 ? `recalcular el período de ${moves} ${moves === 1 ? "ciclo" : "ciclos"}` : null,
      deletes > 0 ? `eliminar ${deletes} ${deletes === 1 ? "ciclo duplicado" : "ciclos duplicados"} sin factura` : null,
    ].filter(Boolean);
    const collectedNote =
      labelOnly > 0
        ? ` De esos, ${labelOnly} ${labelOnly === 1 ? "está cobrado" : "están cobrados"}: solo cambia su etiqueta de período.`
        : " Los cobrados no cambian.";
    if (!window.confirm(`¿${parts.join(" y ")}?${collectedNote} Los marcados "Resolver a mano" no cambian.`)) {
      return;
    }
    setError(null);
    const poolsAfter = currentPools.resplit;
    startTransition(async () => {
      const result = await applyPeriodRecalc(companyId, serviceId, { moves, deletes, includeCollected });
      if (result.error) {
        setError(result.error);
        return;
      }
      setDone({
        message:
          `Listo: ${result.moved} ${result.moved === 1 ? "ciclo recalculado" : "ciclos recalculados"}` +
          (result.deleted > 0 ? `, ${result.deleted} ${result.deleted === 1 ? "duplicado eliminado" : "duplicados eliminados"}` : "") +
          (result.poolSharesMoved > 0
            ? ` (${result.poolSharesMoved} ${result.poolSharesMoved === 1 ? "parte" : "partes"} del pool pasaron al ciclo que queda)`
            : "") +
          ".",
        pools: poolsAfter,
      });
      setIncludeCollected(false);
      router.refresh();
    });
  }

  if (plan.rows.length === 0) {
    return done ? (
      <div role="status" className="rounded-lg bg-[var(--color-accent-soft)] px-3 py-2 text-[12.5px] text-[var(--color-accent-strong)]">
        {done.message}
        {done.pools.length > 0 ? (
          <span className="block text-[var(--color-warning-ink)]">
            Ahora volvé a repartir el pool de licencias de: <PoolLinks companyId={companyId} pools={done.pools} /> (botón
            &quot;Volver a repartir&quot; en cada uno).
          </span>
        ) : null}
      </div>
    ) : null;
  }

  return (
    <section
      aria-labelledby="period-recalc-title"
      className="flex flex-col gap-2 rounded-[10px] border border-[var(--color-hairline)] bg-[var(--color-warning-soft)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 id="period-recalc-title" className="text-[13px] font-semibold text-[var(--color-warning-ink)]">
            Recalcular período
          </h2>
          <p className="text-[12.5px] text-[var(--color-warning-ink)]">
            {plan.rows.length} {plan.rows.length === 1 ? "ciclo tiene" : "ciclos tienen"} un período que no corresponde a
            la modalidad actual ({modeLabel}): cada ciclo factura el período que le toca según el mes en que se generó.
          </p>
        </div>
        <button type="button" disabled={isPending || actionable === 0} onClick={apply} className={primaryButton}>
          {isPending ? "Recalculando…" : `Recalcular período (${actionable})`}
        </button>
      </div>

      {collectedCount > 0 ? (
        <label className="flex items-start gap-2 text-[12.5px] text-[var(--color-ink)]">
          <input
            type="checkbox"
            checked={includeCollected}
            disabled={isPending}
            onChange={(event) => setIncludeCollected(event.target.checked)}
            className="mt-0.5"
          />
          <span>
            Incluir los {collectedCount} cobrados: solo cambia su etiqueta de período (no cambia su estado, su factura
            ni su cobro). Hace falta para que el pool de licencias los reparta en el mes correcto.
          </span>
        </label>
      ) : null}

      <details className="rounded-lg bg-[var(--color-surface)] p-2" open>
        <summary className="cursor-pointer text-[12.5px] font-medium text-[var(--color-ink)]">Vista previa</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-[12.5px]">
            <thead className="text-[var(--color-muted)]">
              <tr>
                <th className="py-1 pr-3 font-medium">Generado para</th>
                <th className="py-1 pr-3 font-medium">Período actual</th>
                <th className="py-1 pr-3 font-medium">Período correcto</th>
                <th className="py-1 pr-3 font-medium">Estado</th>
                <th className="py-1 pr-3 font-medium">Factura</th>
                <th className="py-1 font-medium">Qué pasa</th>
              </tr>
            </thead>
            <tbody>
              {current.rows.map((row) => {
                const action = actionLabel(row);
                return (
                  <tr key={row.id} className="border-t border-[var(--color-hairline)] align-top">
                    <td className="py-1 pr-3 capitalize">{monthLabel(row.billingMonth)}</td>
                    <td className="py-1 pr-3 capitalize">{monthLabel(row.currentPeriod)}</td>
                    <td className="py-1 pr-3 capitalize">{row.correctPeriod ? monthLabel(row.correctPeriod) : "—"}</td>
                    <td className="py-1 pr-3">
                      <Badge variant={boardBadge(row.status).variant}>{boardBadge(row.status).label}</Badge>
                    </td>
                    <td className="py-1 pr-3">{row.hasInvoice ? "Sí" : "No"}</td>
                    <td className="py-1">
                      <Badge variant={action.variant}>{action.label}</Badge>
                      <span className="block text-[11.5px] text-[var(--color-muted)]">{row.reason}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>

      {done ? (
        <p role="status" className="text-[12.5px] text-[var(--color-accent-strong)]">
          {done.message}
          {done.pools.length > 0 ? (
            <>
              {" "}
              Volvé a repartir el pool de licencias de: <PoolLinks companyId={companyId} pools={done.pools} />.
            </>
          ) : null}
        </p>
      ) : null}
      {currentPools.resplit.length > 0 ? (
        <p className="text-[12.5px] text-[var(--color-warning-ink)]">
          El pool de licencias se reparte por período: después de recalcular, volvé a repartir el de{" "}
          <PoolLinks companyId={companyId} pools={currentPools.resplit} /> (botón &quot;Volver a repartir&quot; en cada
          uno).
        </p>
      ) : null}
      {currentPools.keep.length > 0 ? (
        <p className="text-[12.5px] text-[var(--color-warning-ink)]">
          No vuelvas a repartir el de <PoolLinks companyId={companyId} pools={currentPools.keep} />: sin los cobrados,
          este servicio queda sin ciclo en ese mes y saldría del reparto. Su reparto actual queda como está.
        </p>
      ) : null}
      {actionable === 0 ? (
        <p className="text-[12px] text-[var(--color-warning-ink)]">
          Ninguno se puede recalcular desde acá: están cobrados o necesitan revisión a mano.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-[12px] text-[var(--color-negative-ink)]">
          {error}
        </p>
      ) : null}
    </section>
  );
}
