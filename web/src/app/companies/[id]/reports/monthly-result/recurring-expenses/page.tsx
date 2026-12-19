import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import { getRecurringExpenseMonthDetail, type RecurringExpenseMonthLine } from "@/lib/reporting";
import { PageHeader } from "@/components/PageHeader";
import { PeriodPicker } from "@/components/PeriodPicker";
import { Badge } from "@/components/Badge";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { EmptyState } from "@/components/EmptyState";
import { DataIncompleteBanner } from "@/components/DataIncompleteBanner";
import { MONTH_PATTERN, currentMonth } from "@/lib/period";

const BASIS: Record<RecurringExpenseMonthLine["basis"], { label: string; variant: "positive" | "warning" | "outline" }> = {
  invoice: { label: "Factura", variant: "positive" },
  confirmed: { label: "Confirmado sin factura", variant: "positive" },
  estimated: { label: "Estimado (provisorio)", variant: "warning" },
  voided: { label: "Anulado", variant: "outline" },
};

/**
 * Drill-down of the "Gastos recurrentes" row of the general costs: every
 * period of the month and what it added (the invoice, the confirmed amount
 * or the estimate). Same ledger and rates as the monthly result
 * (getRecurringExpenseMonthDetail), so the total is that row's figure.
 */
export default async function RecurringExpensesDrillDownPage({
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
  const detail = await getRecurringExpenseMonthDetail(id, `${period}-01`);
  const currency = membership.company.currency;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="ANÁLISIS / RESULTADO MENSUAL / GASTOS RECURRENTES"
        title="Gastos recurrentes del mes"
        subtitle={membership.company.name}
        back={{ href: `/companies/${id}/reports/monthly-result?period=${period}`, label: "Volver al resultado mensual" }}
        actions={
          <PeriodPicker period={period} basePath={`/companies/${id}/reports/monthly-result/recurring-expenses`} />
        }
      />

      {detail.hasError ? <DataIncompleteBanner details={detail.errors} /> : null}

      <p className="text-[12.5px] text-[var(--color-muted)]">
        Parte de los costos generales. Cada período suma una vez: la factura vinculada (que por eso no aparece como
        gasto general suelto), el monto confirmado sin factura o el esperado como provisorio. Para confirmar, vincular o
        anular, andá a{" "}
        <Link href={`/companies/${id}/recurring-expenses?period=${period}`} className="text-[var(--color-accent-strong)]">
          Gastos recurrentes
        </Link>
        .
      </p>

      {detail.lines.length === 0 ? (
        <TableCard>
          <tbody>
            <tr>
              <td>
                <EmptyState message="No hay gastos recurrentes en este mes." />
              </td>
            </tr>
          </tbody>
        </TableCard>
      ) : (
        <TableCard>
          <thead>
            <tr>
              <Th>Gasto</Th>
              <Th>Origen del monto</Th>
              <Th align="right">Monto</Th>
              <Th align="right">En {currency}</Th>
            </tr>
          </thead>
          <tbody>
            {detail.lines.map((line) => (
              <Tr key={line.periodId}>
                <Td>
                  <span className="font-medium text-[var(--color-ink)]">{line.description}</span>
                  <span className="block text-[11.5px] text-[var(--color-muted)]">
                    {[line.category, line.supplierName].filter(Boolean).join(" · ") || "—"}
                  </span>
                </Td>
                <Td>
                  <div className="flex flex-col gap-0.5">
                    <Badge variant={BASIS[line.basis].variant}>{BASIS[line.basis].label}</Badge>
                    {line.costDocumentId ? (
                      <Link
                        href={`/companies/${id}/costs/${line.costDocumentId}`}
                        className="text-[12px] text-[var(--color-accent-strong)]"
                      >
                        {line.documentLabel ?? "Ver documento"}
                      </Link>
                    ) : null}
                  </div>
                </Td>
                <Td align="right">
                  <Money value={line.amount} currency={line.currency} showCurrency={line.currency !== currency} />
                </Td>
                <Td align="right">
                  {line.converted === null ? (
                    <span className="text-[12px] text-[var(--color-warning-ink)]">sin tipo de cambio</span>
                  ) : (
                    <Money value={line.converted} currency={currency} showCurrency={false} />
                  )}
                </Td>
              </Tr>
            ))}
            <Tr>
              <Td className="font-semibold text-[var(--color-ink)]">Total</Td>
              <Td className="text-[12px] text-[var(--color-muted)]">
                {Math.abs(detail.estimatedTotal) >= 0.005 ? (
                  <>
                    de los cuales <Money value={detail.estimatedTotal} currency={currency} showCurrency={false} /> estimado
                  </>
                ) : null}
              </Td>
              <Td>{null}</Td>
              <Td align="right" className="font-semibold">
                <Money value={detail.total} currency={currency} />
              </Td>
            </Tr>
          </tbody>
        </TableCard>
      )}
    </div>
  );
}
