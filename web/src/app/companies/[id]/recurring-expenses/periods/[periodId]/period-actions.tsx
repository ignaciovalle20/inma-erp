"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AmountInput } from "@/components/AmountInput";
import { fieldInputSm } from "@/components/FormField";
import { currencyDecimals } from "@/lib/currencies";
import { linkPeriod, unlinkPeriod, updatePeriodExpected } from "../../actions";

const action =
  "whitespace-nowrap text-[12.5px] font-medium text-[var(--color-accent-strong)] hover:text-[var(--color-link-hover)] disabled:opacity-50";

function ErrorText({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="max-w-[360px] text-[12px] text-[var(--color-negative-ink)]">
      {error}
    </p>
  ) : null;
}

/** "Vincular": the chosen invoice becomes this period's real cost; back to the month. */
export function LinkInvoiceButton({
  companyId,
  periodId,
  costDocumentId,
}: {
  companyId: string;
  periodId: string;
  costDocumentId: string;
}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={isPending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const result = await linkPeriod(companyId, periodId, costDocumentId);
            if (result.error) setError(result.error);
            else router.refresh();
          })
        }
        className={action}
      >
        {isPending ? "Vinculando…" : "Vincular"}
      </button>
      <ErrorText error={error} />
    </div>
  );
}

export function UnlinkButton({ companyId, periodId }: { companyId: string; periodId: string }) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={isPending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const result = await unlinkPeriod(companyId, periodId);
            if (result.error) setError(result.error);
            else router.refresh();
          })
        }
        className="inline-flex min-h-9 items-center rounded-control border border-[var(--color-hairline)] bg-[var(--color-surface)] px-3.5 text-body font-medium text-[var(--color-ink)] disabled:opacity-60"
      >
        {isPending ? "Desvinculando…" : "Desvincular"}
      </button>
      <ErrorText error={error} />
    </div>
  );
}

/** The period's own expected amount (copied from the template when generated). */
export function ExpectedAmountForm({
  companyId,
  periodId,
  expected,
  currency,
}: {
  companyId: string;
  periodId: string;
  expected: number;
  currency: string;
}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return (
    <form
      action={(formData) =>
        startTransition(async () => {
          setError(null);
          setSaved(false);
          const result = await updatePeriodExpected(companyId, periodId, formData);
          if (result.error) setError(result.error);
          else setSaved(true);
        })
      }
      className="flex flex-col items-end gap-1"
    >
      <label htmlFor="expected_amount" className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[var(--color-muted)]">
        Monto esperado ({currency}, neto)
      </label>
      <div className="flex items-center gap-2">
        <AmountInput
          id="expected_amount"
          name="expected_amount"
          defaultValue={expected}
          maxDecimals={currencyDecimals(currency)}
          className={`${fieldInputSm} w-[140px] text-right font-mono`}
        />
        <button type="submit" disabled={isPending} className={action}>
          {isPending ? "Guardando…" : "Guardar"}
        </button>
      </div>
      {saved ? <span role="status" className="text-[12px] text-[var(--color-muted)]">Guardado.</span> : null}
      <ErrorText error={error} />
    </form>
  );
}
