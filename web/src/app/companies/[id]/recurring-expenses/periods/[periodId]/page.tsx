import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import { getInvoiceCandidates, getRecurringExpensePeriod } from "@/lib/recurringExpensesDal";
import {
  RECURRING_EXPENSE_PERIOD_STATUS_LABELS,
  type RecurringExpensePeriodStatus,
} from "@/lib/recurringExpenses";
import { PageHeader } from "@/components/PageHeader";
import { Card } from "@/components/Card";
import { Badge } from "@/components/Badge";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { EmptyState } from "@/components/EmptyState";
import { ExpectedAmountForm, LinkInvoiceButton, UnlinkButton } from "./period-actions";

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function monthLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return `${MONTHS[month - 1]} ${year}`;
}

/**
 * One period of a recurring expense: its state, its expected amount (its own
 * copy, editable) and the invoice that is its real cost -- the current one,
 * or the suggested candidates (same supplier first, near months, similar
 * amount). The link is always chosen by hand here.
 */
export default async function RecurringExpensePeriodPage({
  params,
}: {
  params: Promise<{ id: string; periodId: string }>;
}) {
  const { id, periodId } = await params;
  const user = await getSession();
  if (!user) redirect("/login");

  const membership = await getCompanyForEdit(id);
  if (!membership) redirect("/companies");

  const period = await getRecurringExpensePeriod(id, periodId);
  if (!period) notFound();
  const { candidates, error: candidatesError } =
    period.status === "linked" ? { candidates: [], error: false } : await getInvoiceCandidates(periodId);

  const status = period.status as RecurringExpensePeriodStatus;
  const monthHref = `/companies/${id}/recurring-expenses?period=${period.period.slice(0, 7)}`;
  const companyCurrency = membership.company.currency;

  return (
    <div className="mx-auto flex w-full max-w-[900px] flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / GASTOS RECURRENTES / PERÍODO"
        title={`${period.expense.description} · ${monthLabel(period.period)}`}
        subtitle={[period.expense.category, period.expense.supplier_name].filter(Boolean).join(" · ") || membership.company.name}
        back={{ href: monthHref, label: "Volver al mes" }}
      />

      <Card padding="18px 20px">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex flex-col gap-1.5">
            <Badge variant={status === "estimated" ? "warning" : status === "voided" ? "outline" : "positive"}>
              {RECURRING_EXPENSE_PERIOD_STATUS_LABELS[status] ?? period.status}
            </Badge>
            {period.confirmed_amount !== null ? (
              <span className="text-[12.5px] text-[var(--color-ink-2)]">
                Confirmado sin factura: <Money value={period.confirmed_amount} currency={period.currency} />
              </span>
            ) : null}
            {period.notes ? <span className="text-[12px] text-[var(--color-muted)]">{period.notes}</span> : null}
          </div>
          <ExpectedAmountForm
            companyId={id}
            periodId={periodId}
            expected={period.expected_amount}
            currency={period.currency}
          />
        </div>
      </Card>

      {period.status === "linked" && period.cost_document_id ? (
        <Card padding="18px 20px">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-[var(--color-ink-2)]">
              El costo real de este período es la factura vinculada (su neto). No cuenta además como gasto general suelto.{" "}
              <Link href={`/companies/${id}/costs/${period.cost_document_id}`} className="text-[var(--color-accent-strong)]">
                Ver documento
              </Link>
            </p>
            <UnlinkButton companyId={id} periodId={periodId} />
          </div>
        </Card>
      ) : (
        <div className="flex flex-col gap-2">
          <h2 className="text-[14px] font-semibold text-[var(--color-ink)]">Vincular factura</h2>
          <p className="text-[12.5px] text-[var(--color-muted)]">
            Facturas generales sin asignar de ±2 meses: primero las del proveedor del gasto, después las de otros
            proveedores con un monto parecido (±15%). Al vincular, su neto pasa a ser el costo del período y deja de
            sumar como gasto general suelto.
          </p>
          {candidatesError ? (
            <p role="alert" className="text-[12.5px] text-[var(--color-negative-ink)]">
              No se pudieron buscar las facturas candidatas. Recargá la página.
            </p>
          ) : candidates.length === 0 ? (
            <TableCard>
              <tbody>
                <tr>
                  <td>
                    <EmptyState message="No hay facturas candidatas. Si el gasto no tiene factura este mes, confirmalo sin factura desde la vista del mes." />
                  </td>
                </tr>
              </tbody>
            </TableCard>
          ) : (
            <TableCard>
              <thead>
                <tr>
                  <Th>Documento</Th>
                  <Th>Proveedor</Th>
                  <Th>Fecha</Th>
                  <Th align="right">Neto</Th>
                  <Th>Coincidencia</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {candidates.map((candidate) => (
                  <Tr key={candidate.cost_document_id}>
                    <Td>
                      <Link
                        href={`/companies/${id}/costs/${candidate.cost_document_id}`}
                        className="text-[var(--color-accent-strong)] hover:underline"
                      >
                        {candidate.document_label ?? "Documento"}
                      </Link>
                    </Td>
                    <Td className="text-[var(--color-ink-2)]">{candidate.supplier_name ?? "—"}</Td>
                    <Td className="font-mono text-[12px] text-[var(--color-ink-2)]">{candidate.document_date}</Td>
                    <Td align="right">
                      <Money
                        value={candidate.net_amount}
                        currency={candidate.currency}
                        showCurrency={candidate.currency !== companyCurrency}
                      />
                    </Td>
                    <Td>
                      <div className="flex flex-wrap gap-1">
                        {candidate.same_supplier ? <Badge variant="positive">Mismo proveedor</Badge> : null}
                        <Badge variant={candidate.month_distance === 0 ? "positive" : "neutral"}>
                          {candidate.month_distance === 0
                            ? "Mismo mes"
                            : `${candidate.month_distance} mes${candidate.month_distance === 1 ? "" : "es"}`}
                        </Badge>
                        {candidate.amount_difference !== null ? (
                          <Badge variant={candidate.amount_difference <= 0.05 ? "positive" : "neutral"}>
                            {candidate.amount_difference < 0.005
                              ? "Mismo monto"
                              : `±${Math.round(candidate.amount_difference * 100)}%`}
                          </Badge>
                        ) : null}
                      </div>
                    </Td>
                    <Td align="right">
                      <LinkInvoiceButton companyId={id} periodId={periodId} costDocumentId={candidate.cost_document_id} />
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </TableCard>
          )}
        </div>
      )}
    </div>
  );
}
