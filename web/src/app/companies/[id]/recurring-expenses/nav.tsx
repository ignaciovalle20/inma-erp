import Link from "next/link";

const TABS = [
  { key: "month", label: "Mes", path: "" },
  { key: "expenses", label: "Gastos", path: "/expenses" },
] as const;

export type RecurringExpensesTab = (typeof TABS)[number]["key"];

/** The module's sections: the month (periods and their state) and the catalog of expenses (templates). */
export function RecurringExpensesNav({ companyId, active }: { companyId: string; active: RecurringExpensesTab }) {
  return (
    <nav className="-mx-1 flex gap-1 overflow-x-auto border-b border-[var(--color-hairline)] px-1">
      {TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <Link
            key={tab.key}
            href={`/companies/${companyId}/recurring-expenses${tab.path}`}
            aria-current={isActive ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-[13px] no-underline ${
              isActive
                ? "border-[var(--color-ink)] font-semibold text-[var(--color-ink)]"
                : "border-transparent text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
