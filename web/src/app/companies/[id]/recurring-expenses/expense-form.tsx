"use client";

import { useActionState, useState } from "react";
import { Field, FormActions, fieldInput, fieldLabel } from "@/components/FormField";
import { AmountInput } from "@/components/AmountInput";
import { currencyDecimals } from "@/lib/currencies";
import type { ServiceCountry } from "@/lib/recurringServiceTypes";
import {
  RECURRING_EXPENSE_CATEGORY_SUGGESTIONS,
  RECURRING_EXPENSE_FREQUENCIES,
  RECURRING_EXPENSE_FREQUENCY_LABELS,
  RECURRING_EXPENSE_STATUSES,
  RECURRING_EXPENSE_STATUS_LABELS,
} from "@/lib/recurringExpenses";
import { CurrencyField } from "../recurring-services/currency-field";
import type { ExpenseFormState, ExpenseFormValues } from "./actions";

/** Select value that reveals a free-text category. */
const OTHER_CATEGORY = "__other__";

function isSuggestedCategory(category: string): boolean {
  return (RECURRING_EXPENSE_CATEGORY_SUGGESTIONS as readonly string[]).includes(category.trim());
}

/**
 * A recurring expense (template): what it is, who invoices it, how much is
 * expected each period and how often. The currency follows the company's
 * country (Chile: CLP, never asked; Uruguay: USD or UYU).
 */
export function RecurringExpenseForm({
  action,
  defaults,
  suppliers,
  country,
  cancelHref,
  submitLabel,
  showStatus,
  currencyLocked,
}: {
  action: (state: ExpenseFormState, formData: FormData) => Promise<ExpenseFormState>;
  defaults: ExpenseFormValues;
  /** Active suppliers (plus the current one when editing). */
  suppliers: { id: string; name: string }[];
  country: ServiceCountry | null;
  cancelHref: string;
  submitLabel: string;
  showStatus: boolean;
  /** The expense already has periods: its currency can't change. */
  currencyLocked: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, { error: null, values: defaults });
  const [currency, setCurrency] = useState(country === "CL" ? "CLP" : state.values.currency);
  const [frequency, setFrequency] = useState(state.values.frequency || "monthly");
  const [categoryChoice, setCategoryChoice] = useState(() => {
    const category = state.values.category.trim();
    return category === "" || isSuggestedCategory(category) ? category : OTHER_CATEGORY;
  });

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <Field label="Descripción" htmlFor="description">
        <input
          id="description"
          name="description"
          type="text"
          required
          placeholder="Ej. Contador, Celular gerencia, Arriendo oficina"
          defaultValue={state.values.description}
          className={fieldInput}
        />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Categoría" htmlFor="category">
          <select
            id="category"
            name={categoryChoice === OTHER_CATEGORY ? undefined : "category"}
            value={categoryChoice}
            onChange={(event) => setCategoryChoice(event.target.value)}
            className={fieldInput}
          >
            <option value="">Sin categoría</option>
            {RECURRING_EXPENSE_CATEGORY_SUGGESTIONS.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
            <option value={OTHER_CATEGORY}>Otra…</option>
          </select>
          {categoryChoice === OTHER_CATEGORY ? (
            <input
              name="category"
              type="text"
              required
              aria-label="Otra categoría"
              placeholder="Escribí la categoría"
              defaultValue={isSuggestedCategory(state.values.category) ? "" : state.values.category}
              className={`${fieldInput} mt-2`}
            />
          ) : null}
        </Field>
        <Field label="Proveedor" htmlFor="supplier_id">
          <select id="supplier_id" name="supplier_id" defaultValue={state.values.supplier_id} className={fieldInput}>
            <option value="">Sin proveedor</option>
            {suppliers.map((supplier) => (
              <option key={supplier.id} value={supplier.id}>
                {supplier.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {currencyLocked ? (
          <Field label="Moneda" htmlFor="currency">
            <input type="hidden" name="currency" value={state.values.currency} />
            <p id="currency" className="flex min-h-[38px] items-center text-[13.5px] text-[var(--color-ink-2)]">
              {state.values.currency}
            </p>
          </Field>
        ) : (
          <CurrencyField country={country} value={currency} onChange={setCurrency} />
        )}
        <Field label="Monto esperado" htmlFor="expected_amount" hint="Neto, sin IVA, por período.">
          <AmountInput
            id="expected_amount"
            name="expected_amount"
            required
            maxDecimals={currencyDecimals(currencyLocked ? state.values.currency : currency || "USD")}
            defaultValue={state.values.expected_amount}
            className={`${fieldInput} font-mono`}
          />
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Frecuencia" htmlFor="frequency">
          <select
            id="frequency"
            name="frequency"
            value={frequency}
            onChange={(event) => setFrequency(event.target.value)}
            className={fieldInput}
          >
            {RECURRING_EXPENSE_FREQUENCIES.map((value) => (
              <option key={value} value={value}>
                {RECURRING_EXPENSE_FREQUENCY_LABELS[value]}
              </option>
            ))}
          </select>
        </Field>
        {showStatus ? (
          <Field label="Estado" htmlFor="status">
            <select id="status" name="status" defaultValue={state.values.status} className={fieldInput}>
              {RECURRING_EXPENSE_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {RECURRING_EXPENSE_STATUS_LABELS[value]}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <input type="hidden" name="status" value="active" />
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Fecha de inicio" htmlFor="start_date">
          <input
            id="start_date"
            name="start_date"
            type="date"
            required
            defaultValue={state.values.start_date}
            className={`${fieldInput} font-mono`}
          />
        </Field>
        <Field label="Fecha de fin" htmlFor="end_date">
          <input
            id="end_date"
            name="end_date"
            type="date"
            defaultValue={state.values.end_date}
            className={`${fieldInput} font-mono`}
          />
        </Field>
      </div>

      <p className="rounded-md bg-[var(--color-row)] px-3 py-2 text-[12px] text-[var(--color-ink-2)]">
        {frequency === "annual"
          ? "Anual: un período por año, en el mes del aniversario de la fecha de inicio."
          : "Mensual: un período cada mes desde el inicio (los anteriores a enero 2026 no se generan)."}{" "}
        Cada período suma a los costos generales del mes: la factura vinculada, el monto confirmado o, mientras tanto,
        este monto esperado como provisorio.
      </p>

      <div className="flex items-center gap-2">
        <input
          id="usually_invoiced"
          name="usually_invoiced"
          type="checkbox"
          defaultChecked={state.values.usually_invoiced}
          className="h-4 w-4 rounded border-[var(--color-hairline)]"
        />
        <label htmlFor="usually_invoiced" className={fieldLabel}>
          Suele tener factura (si no, se confirma cada mes sin documento)
        </label>
      </div>

      <Field label="Notas" htmlFor="notes">
        <textarea id="notes" name="notes" rows={2} defaultValue={state.values.notes} className={fieldInput} />
      </Field>

      {state.error ? (
        <p className="text-[13px] text-[var(--color-negative-ink)]" role="alert">
          {state.error}
        </p>
      ) : null}

      <FormActions cancelHref={cancelHref} pending={pending}>
        {submitLabel}
      </FormActions>
    </form>
  );
}
