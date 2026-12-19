"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { AmountInput } from "@/components/AmountInput";
import { fieldInputSm } from "@/components/FormField";
import { currencyDecimals } from "@/lib/currencies";
import { autoLinkInvoices, confirmPeriod, reopenPeriod, unlinkPeriod, voidPeriod } from "./actions";

const action =
  "whitespace-nowrap text-[12.5px] font-medium text-[var(--color-accent-strong)] hover:text-[var(--color-link-hover)] disabled:opacity-50";

/**
 * The actions of one period in the month view: Confirmar (sin factura, with
 * the real amount -- the expected one by default), Vincular factura (its own
 * page, with suggestions), Desvincular, Anular and Reabrir.
 */
export function PeriodRowActions({
  companyId,
  periodId,
  status,
  expected,
  currency,
}: {
  companyId: string;
  periodId: string;
  status: string;
  expected: number;
  currency: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = (task: () => Promise<{ error: string | null }>) =>
    startTransition(async () => {
      setError(null);
      const result = await task();
      if (result.error) setError(result.error);
      else setConfirming(false);
    });

  const linkHref = `/companies/${companyId}/recurring-expenses/periods/${periodId}`;

  return (
    <div className="flex flex-col items-end gap-1.5">
      {confirming ? (
        <form
          action={(formData) => run(() => confirmPeriod(companyId, periodId, formData))}
          className="flex items-center gap-2"
        >
          <AmountInput
            name="amount"
            aria-label="Monto real (neto)"
            defaultValue={expected}
            maxDecimals={currencyDecimals(currency)}
            className={`${fieldInputSm} w-[130px] text-right font-mono`}
          />
          <button type="submit" disabled={isPending} className={action}>
            {isPending ? "Guardando…" : "Guardar"}
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => setConfirming(false)}
            className="text-[12.5px] text-[var(--color-muted)]"
          >
            Cancelar
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
          {status === "estimated" ? (
            <button type="button" disabled={isPending} onClick={() => setConfirming(true)} className={action}>
              Confirmar
            </button>
          ) : null}
          {status === "estimated" || status === "confirmed" ? (
            <Link href={linkHref} className={action}>
              Vincular factura
            </Link>
          ) : null}
          {status === "linked" ? (
            <>
              <Link href={linkHref} className={action}>
                Ver
              </Link>
              <button
                type="button"
                disabled={isPending}
                onClick={() => run(() => unlinkPeriod(companyId, periodId))}
                className={action}
              >
                Desvincular
              </button>
            </>
          ) : null}
          {status === "confirmed" || status === "voided" ? (
            <button
              type="button"
              disabled={isPending}
              onClick={() => run(() => reopenPeriod(companyId, periodId))}
              className={action}
            >
              Reabrir
            </button>
          ) : null}
          {status === "estimated" || status === "confirmed" ? (
            <button
              type="button"
              disabled={isPending}
              onClick={() => run(() => voidPeriod(companyId, periodId))}
              className="whitespace-nowrap text-[12.5px] text-[var(--color-muted)] hover:text-[var(--color-negative-ink)] disabled:opacity-50"
            >
              Anular
            </button>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="max-w-[320px] text-right text-[12px] text-[var(--color-negative-ink)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** "Buscar facturas": links every unambiguous invoice (same supplier and month, the only candidate). */
export function AutoLinkButton({ companyId }: { companyId: string }) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={isPending}
        onClick={() =>
          startTransition(async () => {
            setMessage(null);
            const result = await autoLinkInvoices(companyId);
            setMessage(
              result.error
                ? result.error
                : result.linked
                  ? `${result.linked} factura${result.linked === 1 ? "" : "s"} vinculada${result.linked === 1 ? "" : "s"}.`
                  : "No hay facturas que coincidan sin dudas. Vinculalas a mano desde cada período.",
            );
          })
        }
        className="inline-flex min-h-9 items-center justify-center whitespace-nowrap rounded-control border border-[var(--color-hairline)] bg-[var(--color-surface)] px-3.5 text-body font-medium text-[var(--color-ink)] hover:border-[var(--color-border-hover)] disabled:opacity-60"
      >
        {isPending ? "Buscando…" : "Buscar facturas"}
      </button>
      {message ? <span role="status" className="text-[12.5px] text-[var(--color-muted)]">{message}</span> : null}
    </div>
  );
}
