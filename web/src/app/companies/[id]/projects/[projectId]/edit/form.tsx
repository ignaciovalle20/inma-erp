"use client";

import { useActionState, useState } from "react";
import type { Client, BusinessArea, Project } from "@/lib/dal";
import { updateProject, type EditProjectState } from "./actions";
import { Field, FormActions, fieldInput, fieldLabel } from "@/components/FormField";
import { AmountInput } from "@/components/AmountInput";
import { currencyDecimals } from "@/lib/currencies";
import { PROJECT_STATUSES, PROJECT_STATUS_LABEL } from "@/lib/projectStatus";
import type { ProjectCurrencyChoice } from "@/lib/projectCurrency";
import { ProjectCurrencyField } from "@/components/ProjectCurrencyField";

const initialState: EditProjectState = { error: null };

export function EditProjectForm({
  companyId,
  project,
  clients,
  areas,
  currencyChoice,
  currencyLockedReason,
  quotedFromQuotes,
  backHref,
}: {
  companyId: string;
  project: Project;
  clients: Client[];
  areas: BusinessArea[];
  currencyChoice: ProjectCurrencyChoice;
  /** Set when the job has movements: its currency is shown read-only. */
  currencyLockedReason: string | null;
  /**
   * The job has real quotes: its quoted amount is the sum of theirs
   * (20261206010000), shown read-only and edited per quote on the job.
   */
  quotedFromQuotes: boolean;
  /** Where it was opened from, with its filters: where saving goes back to. */
  backHref: string;
}) {
  const updateProjectWithIds = updateProject.bind(
    null,
    companyId,
    project.id,
  );
  const [state, formAction, pending] = useActionState(
    updateProjectWithIds,
    initialState,
  );
  const [status, setStatus] = useState(project.status);
  const [currency, setCurrency] = useState(currencyChoice.defaultCurrency);

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <input type="hidden" name="volver" value={backHref} />
      <Field label="Nombre" htmlFor="name">
        <input
          id="name"
          name="name"
          type="text"
          required
          defaultValue={project.name}
          className={fieldInput}
        />
      </Field>

      <Field label="Cliente" htmlFor="client_id">
        <select
          id="client_id"
          name="client_id"
          required
          defaultValue={project.client_id}
          className={fieldInput}
        >
          {clients.map((client) => (
            <option key={client.id} value={client.id}>
              {client.name}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Área de negocio" htmlFor="business_area_id">
        <select
          id="business_area_id"
          name="business_area_id"
          required
          defaultValue={project.business_area_id}
          className={fieldInput}
        >
          {areas.map((area) => (
            <option key={area.id} value={area.id}>
              {area.name}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Estado" htmlFor="status">
        <select
          id="status"
          name="status"
          required
          value={status}
          onChange={(event) => setStatus(event.target.value as typeof status)}
          className={fieldInput}
        >
          {PROJECT_STATUSES.map((value) => (
            <option key={value} value={value}>
              {PROJECT_STATUS_LABEL[value]}
            </option>
          ))}
        </select>
      </Field>

      {status === "en_espera" ? (
        <Field label="Motivo de la espera" htmlFor="hold_reason">
          <input
            id="hold_reason"
            name="hold_reason"
            type="text"
            required
            defaultValue={project.hold_reason ?? ""}
            className={fieldInput}
          />
        </Field>
      ) : null}

      <div className="flex items-center gap-2">
        <input
          id="invoiceable"
          name="invoiceable"
          type="checkbox"
          defaultChecked={project.invoiceable}
          className="h-4 w-4 rounded border-[var(--color-hairline)]"
        />
        <label htmlFor="invoiceable" className={fieldLabel}>
          Facturable
        </label>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Fecha de inicio" htmlFor="start_date">
          <input
            id="start_date"
            name="start_date"
            type="date"
            defaultValue={project.start_date ?? ""}
            className={`${fieldInput} font-mono`}
          />
        </Field>
        <Field label="Fecha de fin" htmlFor="end_date">
          <input
            id="end_date"
            name="end_date"
            type="date"
            defaultValue={project.end_date ?? ""}
            className={`${fieldInput} font-mono`}
          />
        </Field>
      </div>

      <ProjectCurrencyField
        choice={currencyChoice}
        value={currency}
        onChange={setCurrency}
        lockedReason={currencyLockedReason}
      />

      <Field
        label="Monto neto cotizado (venta)"
        htmlFor="quoted_amount"
        hint={quotedFromQuotes ? "Suma de las cotizaciones, se edita en la ficha." : undefined}
      >
        <div className="grid grid-cols-[1fr_90px] gap-2">
          {quotedFromQuotes ? (
            <AmountInput
              id="quoted_amount"
              maxDecimals={currencyDecimals(currency)}
              defaultValue={project.quoted_amount}
              readOnly
              className={`${fieldInput} font-mono opacity-70`}
            />
          ) : (
            <AmountInput
              id="quoted_amount"
              name="quoted_amount"
              maxDecimals={currencyDecimals(currency)}
              defaultValue={project.quoted_amount}
              className={`${fieldInput} font-mono`}
            />
          )}
          <select
            disabled
            value={currency}
            aria-label="Moneda del monto cotizado"
            className={`${fieldInput} font-mono`}
          >
            <option value={currency}>{currency}</option>
          </select>
        </div>
      </Field>

      <Field
        label="Presupuesto de costo (neto, opcional)"
        htmlFor="cost_budget"
        hint="Lo que se espera gastar. El panel compara los costos acumulados del trabajo con este monto, no con la cotización."
      >
        <div className="grid grid-cols-[1fr_90px] gap-2">
          <AmountInput
            id="cost_budget"
            name="cost_budget"
            maxDecimals={currencyDecimals(currency)}
            defaultValue={project.cost_budget}
            className={`${fieldInput} font-mono`}
          />
          <select
            disabled
            value={currency}
            aria-label="Moneda del presupuesto de costo"
            className={`${fieldInput} font-mono`}
          >
            <option value={currency}>{currency}</option>
          </select>
        </div>
      </Field>

      <Field label="Responsable" htmlFor="responsible">
        <input
          id="responsible"
          name="responsible"
          type="text"
          defaultValue={project.responsible ?? ""}
          className={fieldInput}
        />
      </Field>

      {state.error ? (
        <p className="text-[13px] text-[var(--color-negative-ink)]" role="alert">
          {state.error}
        </p>
      ) : null}

      <FormActions cancelHref={backHref} pending={pending}>
        Guardar cambios
      </FormActions>
    </form>
  );
}
