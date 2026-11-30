import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import { getRecurringMonthDetail, type RecurringMonthLine } from "@/lib/reporting";
import { PageHeader } from "@/components/PageHeader";
import { PeriodPicker } from "@/components/PeriodPicker";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { EmptyState } from "@/components/EmptyState";
import { DataIncompleteBanner } from "@/components/DataIncompleteBanner";
import { MONTH_PATTERN, currentMonth, monthLabel } from "@/lib/period";
import { OCCURRENCE_STATUS_LABELS, type OccurrenceStatus } from "@/lib/recurringServiceTypes";

const KIND_LABEL: Record<RecurringMonthLine["kind"], string> = {
  cycle: "Ciclo",
  cost_period: "Costo del servicio",
  pool_share: "Reparto licencias MS",
};

function periodText(period: string): string {
  return monthLabel(period.slice(0, 7));
}

/**
 * Drill-down of the recurring part of the monthly result: the cycles without
 * an invoice that count as sales, and the services' costs of the month. Their
 * totals are the "Servicios recurrentes" rows of the report (same ledger, same
 * rates -- getRecurringMonthDetail).
 */
export default async function RecurringMonthDetailPage({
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

  const period = MONTH_PATTERN.test(periodParam ?? "")
    ? (periodParam as string)
    : currentMonth(membership.company.country);
  const detail = await getRecurringMonthDetail(id, `${period}-01`);
  const currency = membership.company.currency;
  const serviceHref = (serviceId: string | null) =>
    serviceId ? `/companies/${id}/recurring-services/services/${serviceId}` : null;

  const table = (lines: RecurringMonthLine[], total: number, empty: string, withStatus: boolean) =>
    lines.length === 0 ? (
      <TableCard>
        <tbody>
          <tr>
            <td>
              <EmptyState message={empty} />
            </td>
          </tr>
        </tbody>
      </TableCard>
    ) : (
      <TableCard>
        <thead>
          <tr>
            <Th>Servicio</Th>
            <Th>{withStatus ? "Período del ciclo" : "Origen"}</Th>
            {withStatus ? <Th>Estado</Th> : null}
            <Th align="right">Monto</Th>
            <Th align="right">En {currency}</Th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => {
            const href = serviceHref(line.serviceId);
            return (
              <Tr key={`${line.serviceId}-${line.period}-${line.kind}-${index}`}>
                <Td className="font-medium text-[var(--color-ink)]">
                  {href ? <Link href={href}>{line.serviceName ?? "Servicio"}</Link> : (line.serviceName ?? "—")}
                  {line.clientName ? (
                    <span className="block text-[11px] font-normal text-[var(--color-faint)]">{line.clientName}</span>
                  ) : null}
                </Td>
                <Td>
                  {withStatus ? periodText(line.period) : `${KIND_LABEL[line.kind]} · ${periodText(line.period)}`}
                </Td>
                {withStatus ? (
                  <Td>{line.status ? (OCCURRENCE_STATUS_LABELS[line.status as OccurrenceStatus] ?? line.status) : "—"}</Td>
                ) : null}
                <Td align="right">
                  <Money value={line.amount} currency={line.currency} showCurrency={line.currency !== currency} />
                </Td>
                <Td align="right">
                  {line.converted === null ? (
                    <span className="text-[12px] text-[var(--color-warning-ink)]">Tipo de cambio pendiente</span>
                  ) : (
                    <Money value={line.converted} currency={currency} showCurrency={false} />
                  )}
                </Td>
              </Tr>
            );
          })}
          <Tr>
            <Td className="font-semibold text-[var(--color-ink)]">Total</Td>
            <Td>{null}</Td>
            {withStatus ? <Td>{null}</Td> : null}
            <Td>{null}</Td>
            <Td align="right" className="font-semibold">
              <Money value={total} currency={currency} />
            </Td>
          </Tr>
        </tbody>
      </TableCard>
    );

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="ANÁLISIS / RESULTADO MENSUAL"
        title="Servicios recurrentes del mes"
        subtitle={membership.company.name}
        back={{ href: `/companies/${id}/reports/monthly-result?period=${period}`, label: "Volver al resultado mensual" }}
        actions={<PeriodPicker period={period} basePath={`/companies/${id}/reports/monthly-result/recurring`} />}
      />

      {detail.hasError ? <DataIncompleteBanner details={detail.errors} /> : null}
      {detail.currencyConversionPending ? (
        <p className="text-[12.5px] text-[var(--color-warning-ink)]">
          Hay montos sin tipo de cambio: no están sumados en el total (tampoco en el resultado mensual).
        </p>
      ) : null}

      <section aria-label="Ventas de servicios recurrentes" className="flex flex-col gap-2">
        <h2 className="text-[13px] font-semibold text-[var(--color-ink)]">Ventas sin factura</h2>
        <p className="text-[12px] text-[var(--color-muted)]">
          Ciclos facturados o cobrados sin una factura asignada: cuentan en Ventas netas de {monthLabel(period)} por su
          monto. Un ciclo con factura cuenta en la factura (Facturas y recibos), nunca dos veces.
        </p>
        {table(detail.revenue, detail.revenueTotal, "Ningún ciclo sin factura cuenta en este mes.", true)}
      </section>

      <section aria-label="Costos de servicios recurrentes" className="flex flex-col gap-2">
        <h2 className="text-[13px] font-semibold text-[var(--color-ink)]">Costos de los servicios</h2>
        <p className="text-[12px] text-[var(--color-muted)]">
          Costo de cada servicio en el mes (sus facturas de compra asignadas o, sin ellas, su costo fijo estimado) y la
          parte de la factura de licencias MS de cada cliente. Cuentan en Costos directos.
        </p>
        {table(detail.costs, detail.costTotal, "Ningún servicio tiene costo en este mes.", false)}
      </section>

      {detail.billedWithInvoice.length > 0 ? (
        <section aria-label="Ciclos con factura" className="flex flex-col gap-1">
          <h2 className="text-[13px] font-semibold text-[var(--color-ink)]">Ciclos con factura</h2>
          <p className="text-[12px] text-[var(--color-muted)]">
            {detail.billedWithInvoice.length === 1 ? "Este ciclo se factura" : "Estos ciclos se facturan"} con
            facturas de venta: su venta ya está en Facturas y recibos y no se suma acá.
          </p>
          <ul className="list-disc pl-5 text-[12.5px] text-[var(--color-ink-2)]">
            {detail.billedWithInvoice.map((source, index) => (
              <li key={`${source.serviceId}-${source.period}-${index}`}>
                {source.serviceName ?? "Servicio"}
                {source.clientName ? ` (${source.clientName})` : ""} · {periodText(source.period)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
