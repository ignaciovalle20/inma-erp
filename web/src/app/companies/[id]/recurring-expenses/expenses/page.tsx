import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit } from "@/lib/dal";
import { getRecurringExpenses } from "@/lib/recurringExpensesDal";
import {
  RECURRING_EXPENSE_FREQUENCY_LABELS,
  RECURRING_EXPENSE_STATUS_LABELS,
} from "@/lib/recurringExpenses";
import { PageHeader } from "@/components/PageHeader";
import { LinkButton } from "@/components/Button";
import { Badge } from "@/components/Badge";
import { Money } from "@/components/Money";
import { TableCard, Th, Td, Tr } from "@/components/Table";
import { EmptyState } from "@/components/EmptyState";
import { RecurringExpensesNav } from "../nav";

const FLASH: Record<string, string> = {
  creado: "Gasto creado. Sus períodos ya están en la vista del mes.",
  guardado: "Cambios guardados.",
  eliminado: "Gasto eliminado, con sus períodos. Las facturas que tenía vinculadas vuelven a ser gastos generales sueltos.",
};

/** The catalog of recurring expenses (templates), grouped by status. */
export default async function RecurringExpensesListPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const user = await getSession();
  if (!user) redirect("/login");

  const membership = await getCompanyForEdit(id);
  if (!membership) redirect("/companies");

  const expenses = await getRecurringExpenses(id);
  const currency = membership.company.currency;
  const flash = Object.keys(FLASH).find((key) => query[key] === "1");
  const order = { active: 0, paused: 1, cancelled: 2 } as const;
  const sorted = [...expenses].sort(
    (a, b) =>
      order[a.status] - order[b.status] ||
      (a.category ?? "").localeCompare(b.category ?? "", "es") ||
      a.description.localeCompare(b.description, "es"),
  );

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / GASTOS RECURRENTES / GASTOS"
        title="Gastos recurrentes"
        subtitle={membership.company.name}
        actions={
          <LinkButton href={`/companies/${id}/recurring-expenses/expenses/new`} variant="primary">
            Nuevo gasto
          </LinkButton>
        }
      />

      <RecurringExpensesNav companyId={id} active="expenses" />

      {flash ? (
        <p role="status" className="rounded-lg bg-[var(--color-accent-soft)] px-3 py-2 text-[12.5px] text-[var(--color-accent-strong)]">
          {FLASH[flash]}
        </p>
      ) : null}

      <p className="text-[12.5px] text-[var(--color-muted)]">
        Gastos fijos de la empresa que no son de un trabajo ni de un servicio a un cliente (contador, celulares,
        software, arriendo…). Suman a los costos generales de cada mes.
      </p>

      {sorted.length === 0 ? (
        <TableCard>
          <tbody>
            <tr>
              <td>
                <EmptyState message="No hay gastos recurrentes todavía. Creá el primero con “Nuevo gasto”." />
              </td>
            </tr>
          </tbody>
        </TableCard>
      ) : (
        <TableCard>
          <thead>
            <tr>
              <Th>Gasto</Th>
              <Th>Proveedor</Th>
              <Th align="right">Esperado</Th>
              <Th>Frecuencia</Th>
              <Th>Vigencia</Th>
              <Th>Estado</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {sorted.map((expense) => (
              <Tr key={expense.id}>
                <Td>
                  <span className="font-medium text-[var(--color-ink)]">{expense.description}</span>
                  <span className="block text-[11.5px] text-[var(--color-muted)]">
                    {[expense.category, expense.usually_invoiced ? "con factura" : "sin factura"]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </Td>
                <Td className="text-[var(--color-ink-2)]">{expense.supplier_name ?? "—"}</Td>
                <Td align="right">
                  <Money
                    value={expense.expected_amount}
                    currency={expense.currency}
                    showCurrency={expense.currency !== currency}
                  />
                </Td>
                <Td className="text-[var(--color-ink-2)]">{RECURRING_EXPENSE_FREQUENCY_LABELS[expense.frequency]}</Td>
                <Td className="font-mono text-[12px] text-[var(--color-ink-2)]">
                  {expense.start_date} → {expense.end_date ?? "sin fin"}
                </Td>
                <Td>
                  <Badge variant={expense.status === "active" ? "positive" : expense.status === "paused" ? "warning" : "outline"}>
                    {RECURRING_EXPENSE_STATUS_LABELS[expense.status]}
                  </Badge>
                </Td>
                <Td align="right">
                  <Link
                    href={`/companies/${id}/recurring-expenses/expenses/${expense.id}`}
                    className="text-[12.5px] font-medium text-[var(--color-accent-strong)]"
                  >
                    Editar
                  </Link>
                </Td>
              </Tr>
            ))}
          </tbody>
        </TableCard>
      )}
    </div>
  );
}
