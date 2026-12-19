import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import {
  getMonthlySeries,
  getProfitabilityBreakdown,
  monthRange,
} from "@/lib/reporting";
import { PageHeader } from "@/components/PageHeader";
import { PeriodPicker } from "@/components/PeriodPicker";
import { Card } from "@/components/Card";
import { KpiCard } from "@/components/KpiCard";
import { MonthlyChart } from "@/components/MonthlyChart";
import { Waterfall } from "@/components/Waterfall";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { Badge } from "@/components/Badge";
import { DataIncompleteBanner } from "@/components/DataIncompleteBanner";
import { MONTH_PATTERN, currentMonth } from "@/lib/period";
import { marginPercent } from "@/lib/margins";
import { formatAmount } from "@/lib/paymentStatus";
import { RecurringServicesMonthCard } from "./recurring-services-month-card";

export default async function CompanyDashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ period?: string }>;
}) {
  const { id } = await params;
  const { period: periodParam } = await searchParams;
  const user = await getSession();

  if (!user) {
    redirect("/login");
  }

  const membership = await getCompanyForEdit(id);

  if (!membership) {
    redirect("/companies");
  }

  const period = MONTH_PATTERN.test(periodParam ?? "")
    ? (periodParam as string)
    : currentMonth(membership.company.country);
  const periodDate = `${period}-01`;
  const currency = membership.company.currency;

  const [series, breakdown] = await Promise.all([
    getMonthlySeries(id, periodDate, 12),
    getProfitabilityBreakdown(id, periodDate),
  ]);

  const result = series[series.length - 1];
  const previous = series.length > 1 ? series[series.length - 2] : undefined;

  const { start, end } = monthRange(periodDate);
  const salesHref = `/companies/${id}/sales?from=${start}&to=${end}&voided=exclude`;
  const directCostsHref = `/companies/${id}/costs?from=${start}&to=${end}&classification=direct`;
  // The recurring part is no sales or cost document, so the lists the cards
  // open do not show it: say how much it is (its own list is in Resultado mensual).
  const recurringFooter = (amount: number, what: string) =>
    Math.abs(amount) >= 0.5 ? `Incluye ${formatAmount(amount)} de ${what} (detalle en Resultado mensual)` : undefined;

  const topProjects = [...breakdown.projects]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 8);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / RESUMEN"
        title="Panel de control"
        subtitle={membership.company.name}
        actions={<PeriodPicker period={period} basePath={`/companies/${id}`} />}
      />

      {result.hasError || breakdown.hasError ? (
        <DataIncompleteBanner details={Array.from(new Set([...(result.errors ?? []), ...(breakdown.errors ?? [])]))} />
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Ventas netas"
          value={result.netSales}
          currency={currency}
          href={salesHref}
          previousValue={previous?.netSales}
          summary={result.summaries.netSales}
          favorableWhen="up"
          proportion={1}
          footer={recurringFooter(result.recurringRevenue, "servicios recurrentes sin factura")}
        />
        <KpiCard
          label="Costos directos"
          value={result.directCosts}
          currency={currency}
          href={directCostsHref}
          previousValue={previous?.directCosts}
          summary={result.summaries.directCosts}
          footer={recurringFooter(result.recurringCosts, "costos de servicios recurrentes")}
          favorableWhen="down"
          proportion={result.netSales !== 0 ? result.directCosts / result.netSales : 0}
        />
        <KpiCard
          label="Margen directo"
          value={result.directMargin}
          currency={currency}
          previousValue={previous?.directMargin}
          summary={result.summaries.directMargin}
          favorableWhen="up"
          proportion={result.netSales !== 0 ? result.directMargin / result.netSales : 0}
        />
        <KpiCard
          label="Resultado operativo"
          value={result.operatingResult}
          currency={currency}
          previousValue={previous?.operatingResult}
          summary={result.summaries.operatingResult}
          favorableWhen="up"
          proportion={result.netSales !== 0 ? Math.abs(result.operatingResult) / result.netSales : 0}
        />
      </div>

      <RecurringServicesMonthCard companyId={id} country={membership.company.country} />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.6fr_1fr]">
        <Card padding="20px 22px 18px" className="flex flex-col gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-[14px] font-semibold text-[var(--color-ink)]">
              Ventas, costos y margen
            </h2>
            <p className="text-[11.5px] text-[var(--color-muted)]">
              Últimos 12 meses · {currency}
            </p>
          </div>
          <MonthlyChart series={series} currency={currency} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--color-muted)]">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-[var(--color-accent)]" />
              Ventas
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-[var(--color-neutral-bar)]" />
              Costos
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-[2px] w-3 bg-[var(--color-ink)]" />
              Margen % (eje derecho)
            </span>
            <span className="flex items-center gap-1.5">
              <svg aria-hidden="true" width="8" height="7" viewBox="0 0 8 7">
                <path d="M0 7 L8 7 L4 0 Z" fill="var(--color-warning)" />
              </svg>
              Fuera de escala
            </span>
          </div>
        </Card>

        <Card padding="20px 22px 18px">
          <h2 className="mb-3 text-[14px] font-semibold text-[var(--color-ink)]">
            De ventas a resultado
          </h2>
          <Waterfall
            currency={currency}
            netSales={result.netSales}
            directCosts={result.directCosts}
            directMargin={result.directMargin}
            generalCosts={result.generalCosts}
            operatingResult={result.operatingResult}
            generalDetail={{
              label: "incl. gastos recurrentes",
              value: result.generalRecurringExpenses,
              estimated: result.generalRecurringExpensesEstimated,
              href: `/companies/${id}/reports/monthly-result/recurring-expenses?period=${period}`,
            }}
          />
        </Card>
      </div>

      {result.pendingProjectCount > 0 ? (
        <div className="flex items-center gap-3 rounded-[10px] border border-[var(--color-warning-soft-border)] bg-[var(--color-warning-panel)] px-4 py-3">
          <span className="h-2 w-2 flex-none rounded-full bg-[var(--color-warning)]" />
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px] font-semibold text-[var(--color-warning-ink-2)]">
              Proyectos sin costo registrado
            </span>
            <span className="text-[12.5px] text-[var(--color-warning-ink)]">
              {result.pendingProjectCount} proyecto
              {result.pendingProjectCount === 1 ? "" : "s"} sin costo
              registrado este mes -- el resultado confirmado puede bajar.
            </span>
          </div>
          <Link
            href={`/companies/${id}/projects?vista=lista`}
            className="ml-auto whitespace-nowrap text-[13px] font-medium text-[var(--color-warning-ink-2)]"
          >
            Revisar proyectos →
          </Link>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold text-[var(--color-ink)]">
            Proyectos del mes
          </h2>
          <Link
            href={`/companies/${id}/reports/profitability`}
            className="text-[13px] font-medium text-[var(--color-accent-strong)]"
          >
            Ver rentabilidad completa →
          </Link>
        </div>
        {topProjects.length === 0 ? (
          <p className="text-[13px] text-[var(--color-muted)]">
            No hay proyectos con ventas este mes.
          </p>
        ) : (
          <TableCard>
            <thead>
              <tr>
                <Th>Proyecto</Th>
                <Th>Cliente</Th>
                <Th align="right">Ingresos</Th>
                <Th align="right">Costos</Th>
                <Th align="right">Margen</Th>
                <Th align="right">Margen %</Th>
                <Th align="right">Costo vs. presupuesto</Th>
              </tr>
            </thead>
            <tbody>
              {topProjects.map((project) => {
                // Null over a revenue that is not positive (lib/margins.ts):
                // a negative base used to flip the sign of a loss.
                const marginPct = marginPercent(project.margin, project.revenue);
                return (
                  <Tr key={project.id}>
                    <Td className="font-medium text-[var(--color-ink)]">
                      {project.name}
                    </Td>
                    <Td className="text-[var(--color-ink-2)]">
                      {project.clientName ?? "—"}
                    </Td>
                    <Td align="right">
                      <Money value={project.revenue} currency={currency} showCurrency={false} />
                    </Td>
                    <Td align="right">
                      <Money value={project.costs} currency={currency} showCurrency={false} />
                    </Td>
                    <Td align="right" className="font-medium">
                      <Money value={project.margin} currency={currency} showCurrency={false} />
                    </Td>
                    <Td align="right">
                      <div className="flex items-center justify-end gap-2">
                        <div className="h-[5px] w-16 rounded-full bg-[var(--color-hairline-soft)]">
                          <div
                            className="h-[5px] rounded-full bg-[var(--color-accent-bright)]"
                            style={{
                              width: `${Math.max(0, Math.min(100, marginPct ?? 0))}%`,
                            }}
                          />
                        </div>
                        <span className="font-mono text-[12.5px] tabular-nums">
                          {marginPct === null ? "—" : `${marginPct.toFixed(0)}%`}
                        </span>
                      </div>
                    </Td>
                    <Td align="right">
                      {project.costBudget === null || project.budgetVariance === null ? (
                        <Badge variant="neutral">Sin presupuesto</Badge>
                      ) : project.budgetVariance > 0 ? (
                        <Badge variant="negative">Sobre presupuesto</Badge>
                      ) : (
                        <Badge variant="positive">Bajo presupuesto</Badge>
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </TableCard>
        )}
      </div>
    </div>
  );
}
