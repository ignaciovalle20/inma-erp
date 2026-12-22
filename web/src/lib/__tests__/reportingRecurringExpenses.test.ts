/**
 * Gastos recurrentes operativos (20261219010000): each period adds to its
 * month's GENERAL costs exactly once --
 *   linked     the invoice's net (not the expected amount),
 *   confirmed  the amount confirmed without an invoice,
 *   estimated  the expected amount (flagged as an estimate, never zero),
 *   voided     nothing --
 * and an invoice linked to a period is never also a loose general cost
 * (recurring_expense_linked_amount takes it out of the cost documents).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSupabase, type FakeResult } from "./fakeSupabase";
import { generalNet, recurringExpensePeriodCost } from "@/lib/recurringExpenses";

const fakeState: { queues: Record<string, FakeResult[]> } = { queues: {} };

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => createFakeSupabase(fakeState.queues),
}));

vi.mock("@/lib/dal", () => ({
  getSession: async () => ({ id: "user-1" }),
  getUserCompanies: async () => [],
  getClients: async () => [],
  getBusinessAreas: async () => [],
  getProjects: async () => [],
  getProjectCostStatus: async () => [],
}));

vi.mock("@/lib/exchangeRates", () => ({
  getOrSnapshotRate: async () => null,
  getRateTable: async () => new Map(),
  getConversionRate: async (from: string, to: string) => (from === to ? 1 : null),
}));

const ok = (data: unknown = []): FakeResult => ({ data, error: null });

function queue(table: string, ...results: FakeResult[]) {
  fakeState.queues[table] = results;
}

const NOV = "2026-11-01";

/** The accountant's invoice: 300.000 net, general, linked to November's period. */
const accountantInvoice = {
  net_amount: 300_000,
  classification: "general",
  currency: "CLP",
  exchange_rate: 1,
  document_date: "2026-11-28",
  recognized_period: null,
  covered_by_cost_pool_id: null,
  service_allocated_amount: 0,
  technician_linked_amount: 0,
  recurring_expense_linked_amount: 300_000,
};

/** A loose general purchase (office supplies): no recurring expense. */
const looseGeneral = {
  ...accountantInvoice,
  net_amount: 50_000,
  document_date: "2026-11-10",
  recurring_expense_linked_amount: 0,
};

function period(
  status: "estimated" | "confirmed" | "linked" | "voided",
  fields: {
    expected: number;
    confirmed?: number | null;
    document?: { net_amount: number; currency: string; exchange_rate: number; document_date: string } | null;
    id: string;
  },
) {
  return {
    id: fields.id,
    recurring_expense_id: `expense-${fields.id}`,
    period: NOV,
    status,
    expected_amount: fields.expected,
    confirmed_amount: fields.confirmed ?? null,
    currency: "CLP",
    exchange_rate: 1,
    cost_document_id: fields.document ? "doc-accountant" : null,
    cost_documents: fields.document ?? null,
    recurring_expenses: { description: `Gasto ${fields.id}`, category: null, suppliers: null },
  };
}

const FOUR_STATES = [
  // Accountant: expected 280.000, invoice 300.000 -> counts 300.000.
  period("linked", {
    id: "accountant",
    expected: 280_000,
    document: { net_amount: 300_000, currency: "CLP", exchange_rate: 1, document_date: "2026-11-28" },
  }),
  // Phones: expected 40.000, confirmed at 42.500 without invoice -> 42.500.
  period("confirmed", { id: "phones", expected: 40_000, confirmed: 42_500 }),
  // Software: still estimated -> 25.000 (provisional).
  period("estimated", { id: "software", expected: 25_000 }),
  // Parking: voided this month -> 0.
  period("voided", { id: "parking", expected: 60_000 }),
];

function queueMonth(costs: unknown[], expensePeriods: unknown[]) {
  queue("companies", ok({ currency: "CLP" }));
  queue("sales_documents", ok());
  queue("cost_documents", ok(costs));
  queue("personnel", ok());
  queue("recurring_service_occurrences", ok());
  queue("recurring_expense_periods", ok(expensePeriods));
}

function queueSeries(costs: unknown[], expensePeriods: unknown[]) {
  queue("companies", ok({ currency: "CLP" }));
  queue("sales_documents", ok());
  queue("cost_documents", ok(costs));
  queue("personnel_costs", ok());
  queue("recurring_service_occurrences", ok());
  queue("recurring_expense_periods", ok(expensePeriods));
}

beforeEach(() => {
  fakeState.queues = {};
});

describe("recurringExpensePeriodCost (one figure per period)", () => {
  it("linked: the invoice's net, never the expected amount", () => {
    const cost = recurringExpensePeriodCost(FOUR_STATES[0]);
    expect(cost).toMatchObject({ amount: 300_000, basis: "invoice", date: "2026-11-28" });
  });

  it("confirmed without invoice: the confirmed amount", () => {
    expect(recurringExpensePeriodCost(FOUR_STATES[1])).toMatchObject({ amount: 42_500, basis: "confirmed" });
  });

  it("estimated: the expected amount, flagged as an estimate (a pending cost is not zero)", () => {
    expect(recurringExpensePeriodCost(FOUR_STATES[2])).toMatchObject({ amount: 25_000, basis: "estimated" });
  });

  it("voided: nothing", () => {
    expect(recurringExpensePeriodCost(FOUR_STATES[3])).toBeNull();
  });

  it("a linked invoice in another currency keeps its own currency and stored rate", () => {
    const cost = recurringExpensePeriodCost({
      ...FOUR_STATES[0],
      currency: "UYU",
      cost_documents: { net_amount: 100, currency: "USD", exchange_rate: 40.5, document_date: "2026-11-03" },
    });
    expect(cost).toMatchObject({ amount: 100, currency: "USD", rate: 40.5 });
  });

  it("generalNet takes a linked invoice out of the loose general costs", () => {
    expect(generalNet(accountantInvoice)).toBe(0);
    expect(generalNet(looseGeneral)).toBe(50_000);
  });
});

describe("monthly result: recurring expenses count once, as general costs", () => {
  it("the four states add 300.000 + 42.500 + 25.000 + 0, and the linked invoice is not added again", async () => {
    const { computeMonthlyResult } = await import("@/lib/reporting");
    queueMonth([accountantInvoice, looseGeneral], FOUR_STATES);

    const result = await computeMonthlyResult("company-1", NOV);

    expect(result.generalRecurringExpenses).toBe(367_500);
    expect(result.generalRecurringExpensesEstimated).toBe(25_000);
    // Only the loose purchase is a general cost document: the accountant's
    // invoice is counted by its period.
    expect(result.generalCostDocuments).toBe(50_000);
    expect(result.generalCosts).toBe(417_500);
    expect(result.generalCosts).toBe(
      result.generalCostDocuments + result.generalPersonnelCosts + result.generalRecurringExpenses,
    );
    expect(result.directCosts).toBe(0);
    expect(result.operatingResult).toBe(-417_500);
    expect(result.summaries.generalCosts.local).toBe(417_500);
    expect(result.hasError).toBe(false);
  });

  it("without the link (period estimated, invoice loose) the month shows both: that is why linking matters", async () => {
    const { computeMonthlyResult } = await import("@/lib/reporting");
    queueMonth(
      [{ ...accountantInvoice, recurring_expense_linked_amount: 0 }],
      [period("estimated", { id: "accountant", expected: 280_000 })],
    );

    const result = await computeMonthlyResult("company-1", NOV);

    expect(result.generalCostDocuments).toBe(300_000);
    expect(result.generalRecurringExpenses).toBe(280_000);
    expect(result.generalRecurringExpensesEstimated).toBe(280_000);
  });

  it("the 12-month series gives the same month figures (dashboard, waterfall)", async () => {
    const { getMonthlySeries } = await import("@/lib/reporting");
    queueSeries([accountantInvoice, looseGeneral], FOUR_STATES);

    const [october, november] = await getMonthlySeries("company-1", NOV, 2);

    expect(october.generalCosts).toBe(0);
    expect(november.generalRecurringExpenses).toBe(367_500);
    expect(november.generalRecurringExpensesEstimated).toBe(25_000);
    expect(november.generalCostDocuments).toBe(50_000);
    expect(november.generalCosts).toBe(417_500);
    expect(november.operatingResult).toBe(-417_500);
  });

  it("the drill-down adds up to the same figure, splits it by basis and lists voided periods at 0", async () => {
    const { getRecurringExpenseMonthDetail } = await import("@/lib/reporting");
    queue("companies", ok({ currency: "CLP" }));
    queue("recurring_expense_periods", ok(FOUR_STATES));

    const detail = await getRecurringExpenseMonthDetail("company-1", NOV);

    expect(detail.total).toBe(367_500);
    expect(detail.realTotal).toBe(300_000);
    expect(detail.confirmedTotal).toBe(42_500);
    expect(detail.estimatedTotal).toBe(25_000);
    // Expected of the non-voided periods: 280.000 + 40.000 + 25.000.
    expect(detail.expectedTotal).toBe(345_000);
    expect(detail.lines).toHaveLength(4);
    expect(detail.lines.find((line) => line.status === "voided")).toMatchObject({ basis: "voided", converted: 0 });
    expect(detail.lines.reduce((sum, line) => sum + (line.converted ?? 0), 0)).toBe(detail.total);
  });
});
