import { notFound, redirect } from "next/navigation";
import { getSession, getCompanyForEdit, getSuppliers } from "@/lib/dal";
import { getRecurringExpense, getRecurringExpensePeriodCount } from "@/lib/recurringExpensesDal";
import { serviceCountry } from "@/lib/recurringServiceTypes";
import { PageHeader } from "@/components/PageHeader";
import { Card } from "@/components/Card";
import { RecurringExpenseForm } from "../../expense-form";
import { updateRecurringExpense } from "../../actions";
import { DeleteExpenseSection } from "./delete-expense";

export default async function EditRecurringExpensePage({
  params,
}: {
  params: Promise<{ id: string; expenseId: string }>;
}) {
  const { id, expenseId } = await params;
  const user = await getSession();
  if (!user) redirect("/login");

  const membership = await getCompanyForEdit(id);
  if (!membership) redirect("/companies");

  const [expense, suppliers, periodCount] = await Promise.all([
    getRecurringExpense(id, expenseId),
    getSuppliers(id),
    getRecurringExpensePeriodCount(expenseId),
  ]);
  if (!expense) notFound();

  const supplierOptions = suppliers
    .filter((supplier) => supplier.active || supplier.id === expense.supplier_id)
    .map((supplier) => ({ id: supplier.id, name: supplier.name }));

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / GASTOS RECURRENTES"
        title={expense.description}
        subtitle={membership.company.name}
        back={{ href: `/companies/${id}/recurring-expenses/expenses`, label: "Volver a Gastos" }}
      />
      <Card>
        <RecurringExpenseForm
          action={updateRecurringExpense.bind(null, id, expenseId)}
          defaults={{
            description: expense.description,
            category: expense.category ?? "",
            supplier_id: expense.supplier_id ?? "",
            currency: expense.currency,
            expected_amount: String(expense.expected_amount),
            frequency: expense.frequency,
            start_date: expense.start_date,
            end_date: expense.end_date ?? "",
            status: expense.status,
            usually_invoiced: expense.usually_invoiced,
            notes: expense.notes ?? "",
          }}
          suppliers={supplierOptions}
          country={serviceCountry(membership.company.country)}
          cancelHref={`/companies/${id}/recurring-expenses/expenses`}
          submitLabel="Guardar cambios"
          showStatus
          currencyLocked={periodCount !== 0}
        />
      </Card>
      <p className="text-[12px] text-[var(--color-muted)]">
        Un cambio de monto re-estima los períodos estimados desde este mes; los pasados y los confirmados, con factura o
        anulados no cambian. Pausar o cancelar deja de generar períodos nuevos.
      </p>
      <DeleteExpenseSection companyId={id} expenseId={expenseId} periodCount={periodCount} />
    </div>
  );
}
