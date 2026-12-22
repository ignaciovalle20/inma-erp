import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import { getRecurringExpenseMonthDetail } from "@/lib/reporting";
import { ensureRecurringExpensePeriods } from "@/lib/recurringExpensesDal";
import {
  RECURRING_EXPENSE_PERIOD_STATUS_LABELS,
  type RecurringExpensePeriodStatus,
} from "@/lib/recurringExpenses";
import { MONTH_PATTERN, currentMonth } from "@/lib/period";
import { PageHeader } from "@/components/PageHeader";
import { PeriodPicker } from "@/components/PeriodPicker";
import { LinkButton } from "@/components/Button";
import { Badge, type BadgeVariant } from "@/components/Badge";
import { Card } from "@/components/Card";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { EmptyState } from "@/components/EmptyState";
import { DataIncompleteBanner } from "@/components/DataIncompleteBanner";
import { RecurringExpensesNav } from "./nav";
import { AutoLinkButton, PeriodRowActions } from "./period-row-actions";

const STATUS_BADGE: Record<RecurringExpensePeriodStatus, BadgeVariant> = {
  estimated: "warning",
  confirmed: "positive",
  linked: "positive",
  voided: "outline",
};

function Total({
  label,
  value,
  currency,
  hint,
  emphasis,
}: {
  label: string;
  value: number;
  currency: string;
  hint: string;
  emphasis?: boolean;
}) {
  return (
    <Card padding="14px 16px">
      <div className="flex flex-col gap-1">
        <span className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[var(--color-muted)]">{label}</span>
        <Money
          value={value}
          currency={currency}
          className={emphasis ? "text-[19px] font-semibold text-[var(--color-ink)]" : "text-[16px] text-[var(--color-ink)]"}
        />
        <span className="text-[11.5px] text-[var(--color-muted)]">{hint}</span>
      </div>
    </Card>
  );
}

/**
 * Gastos recurrentes, the month: every period of the company's fixed
 * operating costs with its state and actions, and the month's total split
 * into esperado / confirmado / real. The figures are the report engine's
 * (getRecurringExpenseMonthDetail), so "Total del mes" is exactly what the
 * monthly result adds to the general costs.
 */
export default async function RecurringExpensesMonthPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ period?: string }>;
}) {
  const { id } = await params;
  const { period: periodParam } = await searchParams;
  const user = await getSession();
  if (!user) redirect("/login");

  const membership = await getCompanyForEdit(id);
  if (!membership) redirect("/companies");

  const today = currentMonth(membership.company.country);
  const period = MONTH_PATTERN.test(periodParam ?? "") ? (periodParam as string) : today;

  // On demand, like the services' module: the missing periods through today's month.
  await ensureRecurringExpensePeriods(id);
  const detail = await getRecurringExpenseMonthDetail(id, `${period}-01`);
  const currency = detail.currency === "?" ? membership.company.currency : detail.currency;
  const basePath = `/companies/${id}/recurring-expenses`;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / GASTOS RECURRENTES"
        title="Gastos recurrentes"
        subtitle={membership.company.name}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <PeriodPicker period={period} basePath={basePath} />
            <LinkButton href={`${basePath}/expenses/new`} variant="primary">
              Nuevo gasto
            </LinkButton>
          </div>
        }
      />

      <RecurringExpensesNav companyId={id} active="month" />

      {detail.hasError ? <DataIncompleteBanner details={detail.errors} /> : null}
      {detail.currencyConversionPending ? (
        <p className="rounded-lg bg-[var(--color-warning-panel)] px-3 py-2 text-[12.5px] text-[var(--color-warning-ink)]">
          Falta el tipo de cambio de algún monto en otra moneda: los totales pueden estar incompletos.
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Total
          label="Total del mes"
          value={detail.total}
          currency={currency}
          hint="Lo que suma a costos generales"
          emphasis
        />
        <Total label="Esperado" value={detail.expectedTotal} currency={currency} hint="Monto esperado, sin los anulados" />
        <Total label="Confirmado" value={detail.confirmedTotal} currency={currency} hint="Confirmado sin factura" />
        <Total label="Real" value={detail.realTotal} currency={currency} hint="Facturas vinculadas" />
        <Total label="Estimado" value={detail.estimatedTotal} currency={currency} hint="Provisorio: falta confirmar" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12.5px] text-[var(--color-muted)]">
          Cada período suma una sola vez: la factura vinculada, si no el monto confirmado, si no el esperado (provisorio).
          Los anulados no suman.
        </p>
        <AutoLinkButton companyId={id} />
      </div>

      {detail.lines.length === 0 ? (
        <TableCard>
          <tbody>
            <tr>
              <td>
                <EmptyState
                  message={
                    period > today
                      ? "Los períodos de este mes se generan cuando llegue el mes."
                      : "No hay gastos recurrentes en este mes. Cargalos en la pestaña Gastos."
                  }
                />
              </td>
            </tr>
          </tbody>
        </TableCard>
      ) : (
        <TableCard>
          <thead>
            <tr>
              <Th>Gasto</Th>
              <Th>Estado</Th>
              <Th align="right">Esperado</Th>
              <Th align="right">Cuenta en el mes</Th>
              <Th>Factura</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {detail.lines.map((line) => {
              const status = line.status as RecurringExpensePeriodStatus;
              return (
                <Tr key={line.periodId}>
                  <Td>
                    <Link
                      href={`${basePath}/expenses/${line.expenseId}`}
                      className="font-medium text-[var(--color-ink)] hover:underline"
                    >
                      {line.description}
                    </Link>
                    <span className="block text-[11.5px] text-[var(--color-muted)]">
                      {[line.category, line.supplierName].filter(Boolean).join(" · ") || "Sin categoría ni proveedor"}
                    </span>
                  </Td>
                  <Td>
                    <Badge variant={STATUS_BADGE[status] ?? "neutral"}>
                      {RECURRING_EXPENSE_PERIOD_STATUS_LABELS[status] ?? line.status}
                    </Badge>
                  </Td>
                  <Td align="right">
                    <Money
                      value={line.expectedAmount}
                      currency={line.periodCurrency}
                      showCurrency={line.periodCurrency !== currency}
                      className={status === "voided" ? "text-[var(--color-faint)] line-through" : ""}
                    />
                  </Td>
                  <Td align="right">
                    {status === "voided" ? (
                      <span className="text-[12.5px] text-[var(--color-faint)]">—</span>
                    ) : (
                      <div className="flex flex-col items-end">
                        <Money value={line.amount} currency={line.currency} showCurrency={line.currency !== currency} />
                        {line.basis === "estimated" ? (
                          <span className="text-[11px] text-[var(--color-warning-ink)]">provisorio</span>
                        ) : null}
                      </div>
                    )}
                  </Td>
                  <Td>
                    {line.costDocumentId ? (
                      <Link
                        href={`/companies/${id}/costs/${line.costDocumentId}`}
                        className="text-[12.5px] text-[var(--color-accent-strong)] hover:underline"
                      >
                        {line.documentLabel ?? "Ver documento"}
                      </Link>
                    ) : (
                      <span className="text-[12.5px] text-[var(--color-faint)]">—</span>
                    )}
                  </Td>
                  <Td align="right">
                    <PeriodRowActions
                      companyId={id}
                      periodId={line.periodId}
                      status={line.status}
                      expected={line.expectedAmount}
                      currency={line.periodCurrency}
                    />
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </TableCard>
      )}
    </div>
  );
}
