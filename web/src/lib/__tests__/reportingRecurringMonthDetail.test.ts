/**
 * Bug 2026-11-30: "Resultado mensual: no aparecen los servicios recurrentes
 * (ej. Mnto Web)". The case is prod's "Mantenimiento Happydog" (Uruguay, UYU
 * 2.000/mes, mes vencido, sin factura): its cycles are cobrados with no sales
 * document, so the report added them to Ventas netas, but the screen showed
 * the whole figure as "Facturas y recibos" and its drill-down (the sales list)
 * could not list them. getRecurringMonthDetail is that drill-down: same
 * ledger, same rates, so it reconciles to the cent with the monthly result,
 * the dashboard's series and the profitability breakdown -- and a cycle billed
 * with an invoice is listed apart, never counted twice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, type FakeResult } from "./fakeSupabase";

const fakeState: { queues: Record<string, FakeResult[]> } = { queues: {} };

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => createFakeSupabase(fakeState.queues),
}));

vi.mock("@/lib/dal", () => ({
  getSession: async () => ({ id: "user-1" }),
  getUserCompanies: async () => [],
  getClients: async () => [
    { id: "happydog", name: "Happydog" },
    { id: "hosting-client", name: "Leones" },
    { id: "invoiced-client", name: "Facturado SA" },
  ],
  getBusinessAreas: async () => [{ id: "area-web", name: "Web" }],
  getProjects: async () => [],
  getProjectCostStatus: async () => [],
}));

vi.mock("@/lib/exchangeRates", () => ({
  getOrSnapshotRate: async () => null,
  getRateTable: async () => new Map(),
  getConversionRate: async (from: string, to: string) => (from === to ? 1 : null),
}));

function queue(table: string, ...results: FakeResult[]) {
  fakeState.queues[table] = results;
}

const ok = (data: unknown = []): FakeResult => ({ data, error: null });

const service = (clientId: string, name: string, clientName: string, areaId: string | null = null) => ({
  client_id: clientId,
  business_area_id: areaId,
  uses_cost_pool: false,
  name,
  clients: { name: clientName },
});

const occurrences = [
  // Mnto Web, as in prod: October's cycle (mes vencido) due 30/11, cobrado
  // with no invoice and no invoiced_at -> November, 2.000 UYU.
  {
    id: "occ-happydog",
    status: "collected",
    recurring_service_id: "svc-happydog",
    amount: 2000,
    currency: "UYU",
    exchange_rate: 1,
    period: "2026-10-01",
    invoiced_at: null,
    invoice_due_date: "2026-11-30",
    sales_document_id: null,
    sales_documents: null,
    sales_allocations: [],
    recurring_services: service("happydog", "Mantenimiento Happydog", "Happydog", "area-web"),
  },
  // A USD hosting cycle with its stored rate: 59 x 40 = 2.360 UYU.
  {
    id: "occ-hosting",
    status: "collected",
    recurring_service_id: "svc-hosting",
    amount: 59,
    currency: "USD",
    exchange_rate: 40,
    period: "2026-10-01",
    invoiced_at: "2026-11-05",
    invoice_due_date: "2026-11-10",
    sales_document_id: null,
    sales_documents: null,
    sales_allocations: [],
    recurring_services: service("hosting-client", "leonestufas.uy", "Leones"),
  },
  // Billed with an invoice (confirmed allocation): the invoice is the sale.
  {
    id: "occ-invoiced",
    status: "invoiced",
    recurring_service_id: "svc-invoiced",
    amount: 1000,
    currency: "UYU",
    exchange_rate: 1,
    period: "2026-11-01",
    invoiced_at: "2026-11-03",
    invoice_due_date: "2026-11-10",
    sales_document_id: null,
    sales_documents: null,
    sales_allocations: [
      { status: "confirmed", sales_documents: { document_date: "2026-11-03", recognized_period: null, voided: false } },
    ],
    recurring_services: service("invoiced-client", "Hosting facturado", "Facturado SA"),
  },
];

// The hosting's own cost in November (fixed cost, no purchase invoice yet).
const costPeriods = [
  {
    recurring_service_id: "svc-hosting",
    period: "2026-11-01",
    expected_amount: 10,
    currency: "USD",
    exchange_rate: 40,
    recurring_services: service("hosting-client", "leonestufas.uy", "Leones"),
    cost_service_allocations: [],
  },
];

// That cycle's invoice: a sales document of November, 1.000 UYU net.
const sales = [
  { net_amount: 1000, document_type: "invoice", currency: "UYU", exchange_rate: 1, document_date: "2026-11-03", recognized_period: null },
];

function queueLedger() {
  queue("recurring_service_occurrences", ok(occurrences));
  queue("recurring_service_cost_periods", ok(costPeriods));
  queue("recurring_service_cost_allocations", ok());
}

beforeEach(() => {
  fakeState.queues = {};
});

describe("recurring services in the monthly result's drill-down", () => {
  it("lists the Mnto Web cycle without invoice and reconciles with the monthly result and the dashboard", async () => {
    const { computeMonthlyResult, getMonthlySeries, getRecurringMonthDetail } = await import("@/lib/reporting");

    queue("companies", ok({ currency: "UYU" }));
    queueLedger();
    const detail = await getRecurringMonthDetail("company-1", "2026-11-01");

    queue("companies", ok({ currency: "UYU" }));
    queue("sales_documents", ok(sales));
    queue("cost_documents", ok());
    queue("personnel", ok());
    queueLedger();
    const result = await computeMonthlyResult("company-1", "2026-11-01");

    queue("companies", ok({ currency: "UYU" }));
    queue("sales_documents", ok(sales));
    queue("cost_documents", ok());
    queue("personnel_costs", ok());
    queueLedger();
    const series = await getMonthlySeries("company-1", "2026-11-01", 1);

    // The drill-down lists both cycles without invoice, with their names.
    expect(detail.revenue.map((line) => [line.serviceName, line.clientName, line.status, line.converted])).toEqual([
      ["Mantenimiento Happydog", "Happydog", "collected", 2000],
      ["leonestufas.uy", "Leones", "collected", 2360],
    ]);
    expect(detail.revenueTotal).toBe(4360);
    expect(detail.costs.map((line) => [line.serviceName, line.kind, line.amount, line.converted])).toEqual([
      ["leonestufas.uy", "cost_period", 10, 400],
    ]);
    expect(detail.costTotal).toBe(400);
    // The invoiced cycle is not summed again: only named as "con factura".
    expect(detail.billedWithInvoice.map((source) => source.serviceName)).toEqual(["Hosting facturado"]);

    // Same figures as the report: 1.000 invoice + 4.360 recurring.
    expect(result.recurringRevenue).toBe(detail.revenueTotal);
    expect(result.recurringCosts).toBe(detail.costTotal);
    expect(result.netSales).toBe(5360);
    expect(result.netSales - result.recurringRevenue).toBe(1000); // "Facturas y recibos": the sales list's sum
    expect(result.operatingResult).toBe(4960);

    // The dashboard's KPIs come from the series: same month, same number.
    const [november] = series;
    expect(november.netSales).toBe(result.netSales);
    expect(november.recurringRevenue).toBe(detail.revenueTotal);
    expect(november.operatingResult).toBe(result.operatingResult);
  });

  it("the profitability breakdown puts the same cycle on its client and area", async () => {
    const { getProfitabilityBreakdown, getRecurringMonthDetail } = await import("@/lib/reporting");

    queue("companies", ok({ currency: "UYU" }));
    queueLedger();
    const detail = await getRecurringMonthDetail("company-1", "2026-11-01");

    queue("companies", ok({ currency: "UYU" }));
    queue("sales_documents", ok(), ok());
    queue("cost_documents", ok(), ok());
    queue("cost_allocations", ok(), ok());
    queue("work_allocations", ok(), ok());
    queueLedger();
    const breakdown = await getProfitabilityBreakdown("company-1", "2026-11-01");

    const happydogLine = detail.revenue.find((line) => line.clientName === "Happydog")!;
    expect(breakdown.clients.find((client) => client.id === "happydog")!.revenue).toBe(happydogLine.converted);
    expect(breakdown.areas.find((area) => area.id === "area-web")!.revenue).toBe(2000);
  });

  it("a cycle with no exchange rate is listed as pending and left out of the total, never as zero", async () => {
    const { getRecurringMonthDetail } = await import("@/lib/reporting");

    queue("companies", ok({ currency: "UYU" }));
    queue(
      "recurring_service_occurrences",
      ok([{ ...occurrences[1], exchange_rate: null }]),
    );
    queue("recurring_service_cost_periods", ok());
    queue("recurring_service_cost_allocations", ok());
    const detail = await getRecurringMonthDetail("company-1", "2026-11-01");

    expect(detail.revenue).toHaveLength(1);
    expect(detail.revenue[0].converted).toBeNull();
    expect(detail.revenueTotal).toBe(0);
    expect(detail.currencyConversionPending).toBe(true);
  });
});
