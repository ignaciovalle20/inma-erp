"use client";

import { useActionState, useState } from "react";
import { updateProjectQuoteAmount, type UpdateQuoteAmountState } from "./actions";
import { fieldInput } from "@/components/FormField";
import { AmountInput } from "@/components/AmountInput";
import { Money } from "@/components/Money";
import { currencyDecimals } from "@/lib/currencies";

const initialState: UpdateQuoteAmountState = { error: null, saved: 0 };

/**
 * The "Cotizado" cell of one quote in "Facturado vs. cotizado": the amount,
 * and a small inline form to change it (the job's quoted amount is the sum
 * of its quotes', 20261206010000).
 */
export function QuoteAmountCell({
  companyId,
  projectId,
  quoteId,
  quoteNumber,
  amount,
  currency,
}: {
  companyId: string;
  projectId: string;
  quoteId: string;
  quoteNumber: string;
  amount: number | null;
  currency: string;
}) {
  const [state, formAction, pending] = useActionState(
    updateProjectQuoteAmount.bind(null, companyId, projectId, quoteId),
    initialState,
  );
  // The save count the form was opened at: a save that goes through bumps
  // it, which closes the form.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const editing = openedAt === state.saved;
  const setEditing = (open: boolean) => setOpenedAt(open ? state.saved : null);

  if (!editing) {
    return (
      <span className="inline-flex items-baseline justify-end gap-2">
        {amount === null ? (
          <span className="text-[var(--color-faint)]">—</span>
        ) : (
          <Money value={amount} currency={currency} showCurrency={false} />
        )}
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label={`Editar el monto de la cotización ${quoteNumber}`}
          className="text-[11.5px] font-medium text-[var(--color-accent-strong)]"
        >
          Editar
        </button>
      </span>
    );
  }

  return (
    <form action={formAction} className="flex flex-col items-end gap-1">
      <div className="flex items-center justify-end gap-2">
        <AmountInput
          name="quoted_amount"
          defaultValue={amount}
          maxDecimals={currencyDecimals(currency)}
          placeholder="Sin monto"
          aria-label={`Monto neto de la cotización ${quoteNumber}`}
          autoFocus
          className={`${fieldInput} w-32 text-right font-mono`}
        />
        <button
          type="submit"
          disabled={pending}
          className="text-[12px] font-medium text-[var(--color-accent-strong)] disabled:opacity-60"
        >
          {pending ? "Guardando…" : "Guardar"}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          disabled={pending}
          className="text-[12px] text-[var(--color-muted)] disabled:opacity-60"
        >
          Cancelar
        </button>
      </div>
      {state.error ? (
        <span role="alert" className="text-[11.5px] text-[var(--color-negative-ink)]">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}
