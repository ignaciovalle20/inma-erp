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
import { Money, formatAmount } from "@/components/Money";
import { MoneyBreakdown } from "@/components/MoneyBreakdown";
import type { MoneySummary } from "@/lib/multiCurrency";
import { DataIncompleteBanner } from "@/components/DataIncompleteBanner";
import { MONTH_PATTERN, currentMonth } from "@/lib/period";
import { percentOfSales } from "@/lib/margins";

function IncomeRow({
  label,
  value,
  currency,
  href,
  percent,
  emphasis,
  indent,
  muted,
  summary,
}: {
  /** The figure per currency and in USD, under the row. */
  summary?: MoneySummary;
  label: string;
  value: number;
  currency: string;
  href?: string;
  percent?: number | null;
  emphasis?: "subtotal" | "total";
  indent?: boolean;
  muted?: boolean;
}) {
  const labelNode = href ? (
    <Link href={href} className="text-[var(--color-accent-strong)]">
      {label}
    </Link>
  ) : (
    <span>{label}</span>
  );

  return (
    <div className={summary ? "flex flex-col" : "contents"}>
    <div
      className={`flex items-center gap-3 ${
        emphasis === "subtotal"
          ? "border-t border-[var(--color-hairline-soft)] py-3"
          : emphasis === "total"
            ? "border-t border-[var(--color-hairline)] py-3"
            : "py-[7px]"
      } ${indent ? "pl-4" : ""}`}
    >
      <div
        className={`flex-1 ${
          emphasis
            ? "text-[14px] font-semibold text-[var(--color-ink)]"
            : muted
              ? "text-[12.5px] text-[var(--color-muted)]"
              : "text-[13px] text-[var(--color-ink-2)]"
        }`}
      >
        {labelNode}
      </div>
      <div className="w-16 text-right font-mono text-[11px] text-[var(--color-faint)]">
        {percent !== null && percent !== undefined ? `${percent.toFixed(0)}%` : ""}
      </div>
      <Money
        value={value}
        currency={currency}
        className={`w-[140px] text-right ${
          emphasis === "total"
            ? "text-[15px] font-semibold text-[var(--color-ink)]"
            : emphasis === "subtotal"
              ? "text-[14px] font-semibold text-[var(--color-ink)]"
              : "text-[13px] text-[var(--color-ink)]"
        }`}
      />
    </div>
    {summary ? (
      <MoneyBreakdown
        summary={summary}
        variant="inline"
        label="Total"
        className={`justify-end pb-1 text-[11.5px] text-[var(--color-muted)] ${indent ? "pl-4" : ""}`}
      />
    ) : null}
    </div>
  );
}

export default async function MonthlyResultReportPage({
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

  // Any membership (any role) is enough to view a company's reports --
  // getCompanyForEdit doubles as the membership check here, same
  // pattern as the Projects page.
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

  // Story 6.4: drill-down links use the exact same [start, end) range
  // the calculation summed over, so the filtered list's sum reconciles
  // with the figure. `voided=exclude` matches netSales' own exclusion
  // of voided sales documents.
  const { start, end } = monthRange(periodDate);
  const salesHref = `/companies/${id}/sales?from=${start}&to=${end}&voided=exclude`;
  const directCostsHref = `/companies/${id}/costs?from=${start}&to=${end}&classification=direct`;
  const generalCostsHref = `/companies/${id}/costs?from=${start}&to=${end}&classification=general`;
  // Cycles without an invoice and the services' costs are no sales or cost
  // documents: the lists above cannot show them, so they have their own.
  const recurringHref = `/companies/${id}/reports/monthly-result/recurring?period=${period}`;
  const recurringExpensesHref = `/companies/${id}/reports/monthly-result/recurring-expenses?period=${period}`;
  const hasRecurringExpenses = Math.abs(result.generalRecurringExpenses) >= 0.005;
  const hasRecurringRevenue = Math.abs(result.recurringRevenue) >= 0.005;
  const hasRecurringCosts = Math.abs(result.recurringCosts) >= 0.005;

  // Share of net sales; none (not 0) when net sales are not positive
  // (lib/margins.ts): over a negative base the sign of every row flipped.
  const pct = (value: number) => percentOfSales(value, result.netSales);

  const maxOpResult = Math.max(1, ...series.map((p) => Math.abs(p.operatingResult)));
  // What lands in no area goes in its own row, so the list adds up to the
  // month (M-06 of the 2026-11 audit): before, a sale without area simply
  // was not in the list.
  const unassigned = breakdown.areaUnassigned;
  const hasUnassigned = Math.abs(unassigned.revenue) >= 0.5 || Math.abs(unassigned.costs) >= 0.5;
  const areasByMargin = [
    ...[...breakdown.areas].sort((a, b) => b.margin - a.margin),
    ...(hasUnassigned ? [{ id: "sin-area", name: "Sin área asignada", ...unassigned }] : []),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="ANÁLISIS / RESULTADO MENSUAL"
        title="Estado de resultados de gestión"
        subtitle={membership.company.name}
        actions={
          <PeriodPicker
            period={period}
            basePath={`/companies/${id}/reports/monthly-result`}
          />
        }
      />

      {result.hasError || breakdown.hasError ? (
        <DataIncompleteBanner details={Array.from(new Set([...(result.errors ?? []), ...(breakdown.errors ?? [])]))} />
      ) : null}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.5fr_1fr]">
        <Card padding="24px 26px 20px">
          <div className="mb-2 flex items-baseline justify-between border-b border-[var(--color-hairline-soft)] pb-3">
            <h2 className="text-[15px] font-semibold text-[var(--color-ink)]">
              Estado de resultados de gestión
            </h2>
            <span className="font-mono text-[10.5px] text-[var(--color-muted)]">
              EN {currency} · {period.slice(5, 7)}/{period.slice(0, 4)}
            </span>
          </div>

          <div className="flex flex-col">
            <IncomeRow
              label="Ventas netas"
              value={result.netSales}
              summary={result.summaries.netSales}
              currency={currency}
              href={salesHref}
              percent={result.netSales > 0 ? 100 : null}
            />
            <IncomeRow
              label="Facturas y recibos"
              value={result.netSales - result.recurringRevenue}
              currency={currency}
              href={hasRecurringRevenue ? salesHref : undefined}
              indent
              muted
            />
            {hasRecurringRevenue ? (
              <IncomeRow
                label="Servicios recurrentes sin factura"
                value={result.recurringRevenue}
                currency={currency}
                href={recurringHref}
                indent
                muted
              />
            ) : null}
            <IncomeRow
              label="Costos directos"
              value={result.directCosts}
              summary={result.summaries.directCosts}
              currency={currency}
              href={directCostsHref}
              percent={pct(result.directCosts)}
            />
            {hasRecurringCosts ? (
              <>
                <IncomeRow
                  label="Documentos de costo"
                  value={result.directCosts - result.recurringCosts}
                  currency={currency}
                  href={directCostsHref}
                  indent
                  muted
                />
                <IncomeRow
                  label="Servicios recurrentes"
                  value={result.recurringCosts}
                  currency={currency}
                  href={recurringHref}
                  indent
                  muted
                />
              </>
            ) : null}
            <IncomeRow
              label="Margen directo"
              value={result.directMargin}
              summary={result.summaries.directMargin}
              currency={currency}
              percent={pct(result.directMargin)}
              emphasis="subtotal"
            />
            <IncomeRow
              label="Costos generales"
              value={result.generalCosts}
              summary={result.summaries.generalCosts}
              currency={currency}
              href={generalCostsHref}
              percent={pct(result.generalCosts)}
            />
            <IncomeRow
              label="Documentos de costo"
              value={result.generalCostDocuments}
              currency={currency}
              indent
              muted
            />
            <IncomeRow
              label="Personal"
              value={result.generalPersonnelCosts}
              currency={currency}
              indent
              muted
            />
            {hasRecurringExpenses ? (
              <IncomeRow
                label={
                  Math.abs(result.generalRecurringExpensesEstimated) >= 0.005
                    ? `Gastos recurrentes (incluye ${formatAmount(result.generalRecurringExpensesEstimated, currency)} estimado)`
                    : "Gastos recurrentes"
                }
                value={result.generalRecurringExpenses}
                currency={currency}
                href={recurringExpensesHref}
                indent
                muted
              />
            ) : null}
          </div>

          <div className="mt-4 flex items-center justify-between rounded-lg border border-[var(--color-accent-soft-border)] bg-[var(--color-accent-soft)] px-[18px] py-4">
            <div className="flex flex-col gap-0.5">
              <span className="text-[13px] font-semibold text-[var(--color-accent-strong)]">
                Resultado operativo
              </span>
              <span className="text-[12px] text-[var(--color-accent-muted)]">
                Margen directo menos costos generales del período.
              </span>
            </div>
            <div className="flex flex-col items-end gap-1">
              <Money
                value={result.operatingResult}
                currency={currency}
                className="text-[27px] font-semibold text-[var(--color-accent-strong)]"
              />
              <MoneyBreakdown
                summary={result.summaries.operatingResult}
                variant="inline"
                label="Total"
                className="justify-end text-[11.5px] text-[var(--color-accent-muted)]"
              />
            </div>
          </div>
        </Card>

        <div className="flex min-w-0 flex-col gap-3">
          <Card padding="18px 20px 16px">
            <h3 className="mb-3 text-[13px] font-semibold text-[var(--color-ink)]">
              Resultado operativo · 12 meses
            </h3>
            <svg viewBox="0 0 380 120" className="w-full">
              {series.map((point, i) => {
                const barWidth = 20;
                const gap = 380 / series.length;
                const x = gap * i + (gap - barWidth) / 2;
                const height = (Math.abs(point.operatingResult) / maxOpResult) * 90;
                const isCurrent = i === series.length - 1;
                return (
                  <rect
                    key={point.period}
                    x={x}
                    y={100 - height}
                    width={barWidth}
                    height={height}
                    rx={2}
                    fill={isCurrent ? "var(--color-accent)" : "var(--color-neutral-bar)"}
                  />
                );
              })}
              <line x1={0} y1={100} x2={380} y2={100} stroke="var(--color-hairline)" />
            </svg>
          </Card>

          <Card padding="18px 20px 16px">
            <h3 className="mb-3 text-[13px] font-semibold text-[var(--color-ink)]">
              Margen por área de negocio
            </h3>
            {areasByMargin.length === 0 ? (
              <p className="text-[12.5px] text-[var(--color-muted)]">
                No hay áreas de negocio.
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {areasByMargin.map((area) => {
                  const maxMargin = Math.max(
                    1,
                    ...areasByMargin.map((a) => Math.abs(a.margin)),
                  );
                  const pctWidth = (Math.abs(area.margin) / maxMargin) * 100;
                  return (
                    <div key={area.id} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[12.5px]">
                        <span className="text-[var(--color-ink-2)]">{area.name}</span>
                        <Money value={area.margin} currency={currency} showCurrency={false} />
                      </div>
                      <div className="h-[5px] w-full rounded-full bg-[var(--color-hairline-soft)]">
                        <div
                          className="h-[5px] rounded-full bg-[var(--color-accent-bright)]"
                          style={{ width: `${pctWidth}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
                {Math.abs(breakdown.generalCostsInAreas) >= 0.5 ? (
                  <p className="text-[11.5px] text-[var(--color-muted)]">
                    Las áreas cargan además{" "}
                    <Money value={breakdown.generalCostsInAreas} currency={currency} showCurrency={false} /> de
                    costos generales (gastos repartidos y personal imputado a trabajos): por eso la suma de los
                    márgenes por área es menor que el margen directo.
                  </p>
                ) : null}
              </div>
            )}
          </Card>

          {result.pendingProjectCount > 0 ? (
            <div className="flex flex-col gap-1 rounded-[10px] border border-[var(--color-warning-soft-border)] bg-[var(--color-warning-panel)] px-4 py-3">
              <span className="text-[13px] font-semibold text-[var(--color-warning-ink-2)]">
                {result.pendingProjectCount} proyecto
                {result.pendingProjectCount === 1 ? "" : "s"} sin costo
              </span>
              <span className="text-[12.5px] text-[var(--color-warning-ink)]">
                El resultado confirmado puede bajar una vez cargado.
              </span>
              <Link
                href={`/companies/${id}/projects?vista=lista`}
                className="text-[13px] font-medium text-[var(--color-warning-ink-2)]"
              >
                Revisar proyectos →
              </Link>
            </div>
          ) : null}
        </div>
      </div>

      <Link
        href={`/companies/${id}/reports/profitability`}
        className="text-[13px] font-medium text-[var(--color-accent-strong)]"
      >
        Ver rentabilidad por cliente, proyecto y área
      </Link>
    </div>
  );
}
