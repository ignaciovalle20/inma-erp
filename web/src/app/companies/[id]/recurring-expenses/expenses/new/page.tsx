import { redirect } from "next/navigation";
import { getSession, getCompanyForEdit, getSuppliers } from "@/lib/dal";
import { serviceCountry } from "@/lib/recurringServiceTypes";
import { PageHeader } from "@/components/PageHeader";
import { Card } from "@/components/Card";
import { RecurringExpenseForm } from "../../expense-form";
import { createRecurringExpense } from "../../actions";

export default async function NewRecurringExpensePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSession();
  if (!user) redirect("/login");

  const membership = await getCompanyForEdit(id);
  if (!membership) redirect("/companies");

  const suppliers = await getSuppliers(id);
  const country = serviceCountry(membership.company.country);
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5">
      <PageHeader
        eyebrow="GESTIÓN / GASTOS RECURRENTES"
        title="Nuevo gasto recurrente"
        subtitle={membership.company.name}
        back={{ href: `/companies/${id}/recurring-expenses/expenses`, label: "Volver a Gastos" }}
      />
      <Card>
        <RecurringExpenseForm
          action={createRecurringExpense.bind(null, id)}
          defaults={{
            description: "",
            category: "",
            supplier_id: "",
            currency: country === "CL" ? "CLP" : "",
            expected_amount: "",
            frequency: "monthly",
            start_date: `${today.slice(0, 8)}01`,
            end_date: "",
            status: "active",
            usually_invoiced: true,
            notes: "",
          }}
          suppliers={suppliers.filter((supplier) => supplier.active).map((supplier) => ({ id: supplier.id, name: supplier.name }))}
          country={country}
          cancelHref={`/companies/${id}/recurring-expenses/expenses`}
          submitLabel="Crear gasto recurrente"
          showStatus={false}
          currencyLocked={false}
        />
      </Card>
    </div>
  );
}
