"use client";

import { useState, useTransition } from "react";
import { deleteRecurringExpense } from "../../actions";

/** "Eliminar gasto": removes the template and every period; asks first. Cancelar keeps the history instead. */
export function DeleteExpenseSection({
  companyId,
  expenseId,
  periodCount,
}: {
  companyId: string;
  expenseId: string;
  periodCount: number | null;
}) {
  const [confirming, setConfirming] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <section className="flex flex-col gap-2 rounded-[10px] border border-[var(--color-hairline)] bg-[var(--color-surface)] p-4">
      <h2 className="text-[12.5px] font-semibold uppercase tracking-[0.08em] text-[var(--color-muted)]">Eliminar gasto</h2>
      <p className="text-[12.5px] text-[var(--color-ink-2)]">
        Borra el gasto y {periodCount ? `sus ${periodCount} períodos` : "sus períodos"}: dejan de sumar en los meses
        pasados. Las facturas vinculadas no se borran: vuelven a ser gastos generales sueltos. Si solo dejó de existir,
        mejor cambiá su estado a Cancelado.
      </p>
      {confirming ? (
        <div role="alertdialog" aria-label="Confirmar eliminación" className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isPending}
            onClick={() =>
              startTransition(async () => {
                setError(null);
                const result = await deleteRecurringExpense(companyId, expenseId);
                if (result?.error) setError(result.error);
              })
            }
            className="min-h-9 rounded-lg bg-[var(--color-negative-ink)] px-3 text-[13px] font-medium text-[var(--color-on-ink)] disabled:opacity-60"
          >
            {isPending ? "Eliminando…" : "Sí, eliminar"}
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => setConfirming(false)}
            className="min-h-9 rounded-lg border border-[var(--color-hairline)] bg-[var(--color-surface)] px-3 text-[13px] text-[var(--color-ink)]"
          >
            Cancelar
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="w-fit min-h-9 rounded-lg border border-[var(--color-negative-ink)] bg-[var(--color-surface)] px-3 text-[13px] font-medium text-[var(--color-negative-ink)]"
        >
          Eliminar gasto
        </button>
      )}
      {error ? (
        <p role="alert" className="text-[12.5px] text-[var(--color-negative-ink)]">
          {error}
        </p>
      ) : null}
    </section>
  );
}
