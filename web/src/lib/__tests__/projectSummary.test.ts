import { describe, expect, it } from "vitest";
import {
  computeProjectSummary,
  costAllocationShare,
  projectSummaryFromRows,
  quotedTotal,
  totalProjectSummaries,
  type ProjectSummary,
  type ProjectSummaryInput,
  type ProjectSummaryRows,
} from "@/lib/projectSummary";

describe("quotedTotal (list column = detail card)", () => {
  it("adds the quotes that have an amount (numeric strings too)", () => {
    expect(quotedTotal([{ quoted_amount: 100 }, { quoted_amount: null }, { quoted_amount: "50.5" }], 999)).toBe(150.5);
  });
  it("falls back to the job's quoted amount when no quote has one, or there are no quotes", () => {
    expect(quotedTotal([{ quoted_amount: null }], 700)).toBe(700);
    expect(quotedTotal([], 700)).toBe(700);
    expect(quotedTotal([], null)).toBeNull();
  });
  it("adds the original quote and the two added ones; the placeholder (no amount) and the job's amount don't count", () => {
    // 20261206010000: the original quote keeps its own amount, the job's
    // "Trabajo completo" placeholder carries none.
    const quotes = [
      { quoted_amount: 48600 }, // 1788, original
      { quoted_amount: "49900" }, // 1782
      { quoted_amount: 36300 }, // 1789
      { quoted_amount: null }, // S/C-… placeholder
    ];
    expect(quotedTotal(quotes, 134800)).toBe(134800);
    // Whatever projects.quoted_amount says, the quotes rule.
    expect(quotedTotal(quotes, 999)).toBe(134800);
  });
});

function input(overrides: Partial<ProjectSummaryInput> = {}): ProjectSummaryInput {
  return {
    currency: "CLP",
    quoted: 1_000_000,
    billed: 800_000,
    costs: [],
    technicianCharges: [],
    technicianDocumentIds: new Set(),
    ...overrides,
  };
}

describe("computeProjectSummary", () => {
  it("adds costs and technicians and computes the margin over what was billed", () => {
    const summary = computeProjectSummary(
      input({
        costs: [
          { costDocumentId: "c1", currency: "CLP", amount: 200_000 },
          { costDocumentId: "c2", currency: "CLP", amount: 50_000 },
        ],
        technicianCharges: [{ costDocumentId: "t1", linkedDocumentIds: [], netAmount: 150_000, currency: "CLP" }],
      }),
    );
    expect(summary).toMatchObject({
      quoted: 1_000_000,
      billed: 800_000,
      expenses: 250_000,
      technicians: 150_000,
      margin: 400_000,
      marginPct: 50,
      excluded: [],
    });
  });

  it("counts a technician's cost documents only in Técnicos (own document and linked factura/boleta)", () => {
    const summary = computeProjectSummary(
      input({
        costs: [
          { costDocumentId: "own-doc", currency: "CLP", amount: 100_000 },
          { costDocumentId: "factura", currency: "CLP", amount: 100_000 },
          { costDocumentId: "other-tech-doc", currency: "CLP", amount: 30_000 },
          { costDocumentId: "material", currency: "CLP", amount: 40_000 },
        ],
        technicianCharges: [
          { costDocumentId: "own-doc", linkedDocumentIds: ["factura"], netAmount: 100_000, currency: "CLP" },
        ],
        technicianDocumentIds: new Set(["other-tech-doc"]),
      }),
    );
    expect(summary.expenses).toBe(40_000);
    expect(summary.technicians).toBe(100_000);
    expect(summary.margin).toBe(660_000);
  });

  it("shows no margin percentage when nothing was billed", () => {
    const summary = computeProjectSummary(
      input({ billed: 0, costs: [{ costDocumentId: "c1", currency: "CLP", amount: 10_000 }] }),
    );
    expect(summary.margin).toBe(-10_000);
    expect(summary.marginPct).toBeNull();
  });

  it("rounds the margin percentage to one decimal and keeps negatives", () => {
    const summary = computeProjectSummary(
      input({ billed: 300, currency: "USD", costs: [{ costDocumentId: "c", currency: "USD", amount: 400 }] }),
    );
    expect(summary.margin).toBe(-100);
    expect(summary.marginPct).toBe(-33.3);
  });

  it("without exchange rates (no fx) amounts in another currency are left out and reported, never 1:1", () => {
    const summary = computeProjectSummary(
      input({
        currency: "USD",
        billed: 1_000,
        quoted: 1_200,
        costs: [
          { costDocumentId: "usd", currency: "USD", amount: 100.1 },
          { costDocumentId: "usd2", currency: "USD", amount: 0.2 },
          { costDocumentId: "uyu", currency: "UYU", amount: 4_000 },
        ],
        technicianCharges: [
          { costDocumentId: "t", linkedDocumentIds: [], netAmount: 8_000, currency: "UYU" },
          { costDocumentId: "t2", linkedDocumentIds: [], netAmount: 50, currency: "USD" },
        ],
      }),
    );
    expect(summary.expenses).toBe(100.3);
    expect(summary.technicians).toBe(50);
    expect(summary.margin).toBe(849.7);
    expect(summary.excluded).toEqual([
      { kind: "tecnicos", currency: "UYU", amount: 8_000 },
      { kind: "gastos", currency: "UYU", amount: 4_000 },
    ]);
  });

  it("is unknown (null), not zero, when a read failed", () => {
    const noCharges = computeProjectSummary(input({ technicianCharges: null }));
    expect(noCharges.technicians).toBeNull();
    expect(noCharges.expenses).toBeNull();
    expect(noCharges.margin).toBeNull();
    expect(noCharges.marginPct).toBeNull();

    const noCosts = computeProjectSummary(input({ costs: null }));
    expect(noCosts.expenses).toBeNull();
    expect(noCosts.technicians).toBe(0);
    expect(noCosts.margin).toBeNull();
    expect(noCosts.marginPct).toBeNull();
    expect(noCosts.billed).toBe(800_000);

    const noQuote = computeProjectSummary(input({ quoted: null }));
    expect(noQuote.quoted).toBeNull();
    expect(noQuote.margin).toBe(800_000);
  });
});

describe("costAllocationShare", () => {
  it("is a percentage of the document's net, or the fixed amount", () => {
    expect(costAllocationShare({ method: "percentage", percentage: "25", amount: null, documentNet: "1000" })).toBe(250);
    expect(costAllocationShare({ method: "fixed_amount", percentage: null, amount: "300.5", documentNet: 1000 })).toBe(300.5);
  });
});

function rows(overrides: Partial<ProjectSummaryRows> = {}): ProjectSummaryRows {
  return {
    currency: "CLP",
    projectQuotedAmount: 900,
    quoteBilling: [],
    costs: [],
    technicianCharges: [],
    technicianDocumentIds: new Set(),
    ...overrides,
  };
}

describe("projectSummaryFromRows (job page = report = assistant)", () => {
  it("builds the six figures from the database rows", () => {
    const summary = projectSummaryFromRows(
      rows({
        quoteBilling: [
          { quoted_amount: "1000", billed_amount: "600.10" },
          { quoted_amount: null, billed_amount: 200.2 },
        ],
        costs: [
          { id: "material", currency: "CLP", amount: 100 },
          { id: "charge-doc", currency: "CLP", amount: 150 },
          { id: "boleta", currency: "CLP", amount: 150 },
          { id: "other-job-factura", currency: "CLP", amount: 70 },
        ],
        technicianCharges: [
          { cost_document_id: "charge-doc", net_amount: "150", currency: "CLP", document_links: [{ document: { id: "boleta" } }] },
        ],
        technicianDocumentIds: new Set(["boleta", "other-job-factura"]),
      }),
    );
    expect(summary).toEqual({
      currency: "CLP",
      quoted: 1000,
      billed: 800.3,
      expenses: 100,
      technicians: 150,
      margin: 550.3,
      marginPct: 68.8,
      excluded: [],
      converted: [],
    });
  });

  it("falls back to the job's quoted amount and bills zero without quotes", () => {
    const summary = projectSummaryFromRows(rows());
    expect(summary).toMatchObject({ quoted: 900, billed: 0, expenses: 0, technicians: 0, margin: 0, marginPct: null });
  });

  it("lists invoices with no exchange rate as pending facturado, outside the billed total", () => {
    const summary = projectSummaryFromRows(
      rows({
        currency: "USD",
        quoteBilling: [
          { quoted_amount: 1_000, billed_amount: 100, billed_pending_rate: [{ currency: "UYU", amount: "4000" }] },
          { quoted_amount: null, billed_amount: 0, billed_pending_rate: [{ currency: "UYU", amount: 500 }] },
        ],
      }),
    );
    expect(summary.billed).toBe(100);
    expect(summary.excluded).toEqual([{ kind: "facturado", currency: "UYU", amount: 4_500 }]);
  });

  it("leaves cotizado, facturado and margen unknown (not zero) when the billing could not be read", () => {
    const summary = projectSummaryFromRows(rows({ quoteBilling: null, costs: [{ id: "c", currency: "CLP", amount: 10 }] }));
    expect(summary.quoted).toBeNull();
    expect(summary.billed).toBeNull();
    expect(summary.expenses).toBe(10);
    expect(summary.margin).toBeNull();
    expect(summary.marginPct).toBeNull();
  });

  it("leaves gastos, técnicos and margen unknown when the charges or their documents were not read", () => {
    for (const broken of [rows({ technicianCharges: null }), rows({ technicianDocumentIds: null }), rows({ costs: null })]) {
      const summary = projectSummaryFromRows({ ...broken, quoteBilling: [{ quoted_amount: 10, billed_amount: 5 }] });
      expect(summary.billed).toBe(5);
      expect(summary.expenses).toBeNull();
      expect(summary.margin).toBeNull();
      expect(summary.marginPct).toBeNull();
    }
    expect(projectSummaryFromRows(rows({ technicianDocumentIds: null })).technicians).toBeNull();
  });
});

/**
 * Bug 2026-11-30: "Resumen del total en Proyectos: no incluye los montos en
 * dólares". Prod's "Camara nueva madre" (UYU job, Uruguay) carries a 43,23 USD
 * share of a purchase invoice of 24/11 whose stored rate is 40,21 UYU/USD;
 * Total gastos left it out ("No incluye montos en otra moneda"). Now it
 * converts with the document's stored rate (or the snapshot of its date), and
 * only what has no rate at all stays out, listed as pending.
 */
describe("Resumen del proyecto with amounts in dollars (toJobCurrency)", () => {
  // Snapshot table: 1 USD = 40 UYU in November; nothing for CLP.
  const fx = {
    companyCurrency: "UYU",
    convert: (amount: number, from: string, to: string, date: string) => {
      if (!date.startsWith("2026-11")) return null;
      if (from === "USD" && to === "UYU") return amount * 40;
      if (from === "UYU" && to === "USD") return amount / 40;
      return null;
    },
  };

  it("adds a USD share of a UYU job with its document's stored rate", () => {
    const summary = projectSummaryFromRows(
      rows({
        currency: "UYU",
        quoteBilling: [{ quoted_amount: 10_000, billed_amount: 10_000 }],
        costs: [
          { id: "material", currency: "UYU", amount: 1_000, document_date: "2026-11-02", exchange_rate: null },
          { id: "camara", currency: "USD", amount: 43.23, document_date: "2026-11-24", exchange_rate: "40.21" },
        ],
        fx,
      }),
    );
    expect(summary.expenses).toBe(Math.round((1_000 + 43.23 * 40.21) * 100) / 100); // 2.738,28
    expect(summary.margin).toBe(Math.round((10_000 - 1_000 - 43.23 * 40.21) * 100) / 100);
    expect(summary.converted).toEqual([{ kind: "gastos", currency: "USD", amount: 43.23 }]);
    expect(summary.excluded).toEqual([]);
  });

  it("uses the snapshot of the date when the document stores no rate, also for technician charges and USD jobs", () => {
    const uyuJob = projectSummaryFromRows(
      rows({
        currency: "UYU",
        costs: [{ id: "usd", currency: "USD", amount: 10, document_date: "2026-11-10", exchange_rate: null }],
        technicianCharges: [
          { cost_document_id: "tc", net_amount: 5, currency: "USD", charge_date: "2026-11-12", document_links: [] },
        ],
        fx,
      }),
    );
    expect(uyuJob.expenses).toBe(400);
    expect(uyuJob.technicians).toBe(200);

    // A USD job in a UYU company: a UYU invoice converts with the snapshot
    // (its stored rate is UYU per UYU, useless here).
    const usdJob = projectSummaryFromRows(
      rows({
        currency: "USD",
        costs: [{ id: "uyu", currency: "UYU", amount: 4_000, document_date: "2026-11-10", exchange_rate: 1 }],
        fx,
      }),
    );
    expect(usdJob.expenses).toBe(100);
  });

  it("leaves out what has no rate at all, as pending, instead of adding it 1:1 or as zero", () => {
    const summary = projectSummaryFromRows(
      rows({
        currency: "UYU",
        quoteBilling: [{ quoted_amount: 500, billed_amount: 500 }],
        costs: [
          { id: "uyu", currency: "UYU", amount: 100 },
          { id: "old-usd", currency: "USD", amount: 7, document_date: "2025-01-10", exchange_rate: null },
        ],
        fx,
      }),
    );
    expect(summary.expenses).toBe(100);
    expect(summary.excluded).toEqual([{ kind: "gastos", currency: "USD", amount: 7 }]);
    expect(summary.converted).toEqual([]);
  });
});

describe("totalProjectSummaries (client, area, month, company)", () => {
  const job = (overrides: Partial<ProjectSummary>): ProjectSummary => ({
    currency: "UYU",
    quoted: 0,
    billed: 0,
    expenses: 0,
    technicians: 0,
    margin: 0,
    marginPct: null,
    excluded: [],
    converted: [],
    ...overrides,
  });
  // 1 USD = 40 UYU in 2026-10, 50 in 2026-11; no rate for CLP.
  const convert = (amount: number, from: string, date: string) =>
    from === "USD" ? amount * (date.startsWith("2026-11") ? 50 : 40) : null;

  it("adds jobs of the company's currency as they are, without flagging a conversion", () => {
    const totals = totalProjectSummaries(
      [
        { summary: job({ quoted: 1000, billed: 800, expenses: 200, technicians: 100, margin: 500 }), date: "2026-10-05" },
        { summary: job({ quoted: null, billed: 200, expenses: 300, technicians: 0, margin: -100 }), date: "2026-11-05" },
      ],
      "UYU",
      convert,
    );
    expect(totals).toEqual({
      currency: "UYU",
      jobs: 2,
      quoted: 1000,
      billed: 1000,
      expenses: 500,
      technicians: 100,
      margin: 400,
      marginPct: 40,
      converted: false,
      unconverted: [],
      unknownJobs: 0,
    });
  });

  it("converts a job in another currency with the rate of the job's date; what its cards left out stays out", () => {
    const totals = totalProjectSummaries(
      [
        { summary: job({ currency: "USD", quoted: 100, billed: 80, expenses: 10, technicians: 5, margin: 65 }), date: "2026-10-05" },
        {
          summary: job({
            billed: 10_000,
            expenses: 1_000,
            excluded: [
              { kind: "gastos", currency: "USD", amount: 20 },
              { kind: "tecnicos", currency: "USD", amount: 4 },
            ],
          }),
          date: "2026-11-20",
        },
      ],
      "UYU",
      convert,
    );
    // Before 2026-11-30 the excluded USD 20 + 4 were retried with the job's
    // date (50 UYU/USD) and counted, while the job's own card said "pending".
    expect(totals).toMatchObject({
      quoted: 4_000,
      billed: 13_200,
      expenses: 400 + 1_000,
      technicians: 200,
      margin: 13_200 - 1_400 - 200,
      converted: true,
      unconverted: [
        { kind: "gastos", currency: "USD", amount: 20 },
        { kind: "tecnicos", currency: "USD", amount: 4 },
      ],
    });
    expect(totals.marginPct).toBe(87.9);
  });

  it("counts an excluded amount that is already in the totals' currency (a UYU cost of a USD job)", () => {
    const totals = totalProjectSummaries(
      [
        {
          summary: job({ currency: "USD", billed: 100, expenses: 0, excluded: [{ kind: "gastos", currency: "UYU", amount: 800 }] }),
          date: "2026-10-05",
        },
      ],
      "UYU",
      convert,
    );
    expect(totals).toMatchObject({ billed: 4_000, expenses: 800, unconverted: [] });
  });

  it("an invoice with no exchange rate stays out of facturado and is listed, never retried", () => {
    const totals = totalProjectSummaries(
      [{ summary: job({ billed: 500, excluded: [{ kind: "facturado", currency: "USD", amount: 10 }] }), date: "2026-11-05" }],
      "UYU",
      convert,
    );
    expect(totals.billed).toBe(500);
    expect(totals.unconverted).toEqual([{ kind: "facturado", currency: "USD", amount: 10 }]);
  });

  it("leaves out what has no exchange rate and says how much, never 1:1", () => {
    const totals = totalProjectSummaries(
      [
        { summary: job({ currency: "CLP", quoted: 500, billed: 300, expenses: 100, technicians: 0, margin: 200 }), date: "2026-10-05" },
        { summary: job({ billed: 1_000, excluded: [{ kind: "gastos", currency: "CLP", amount: 50 }] }), date: "2026-10-05" },
      ],
      "UYU",
      convert,
    );
    expect(totals).toMatchObject({ quoted: 0, billed: 1_000, expenses: 0, margin: 1_000, converted: false });
    expect(totals.unconverted).toEqual([
      { kind: "cotizado", currency: "CLP", amount: 500 },
      { kind: "facturado", currency: "CLP", amount: 300 },
      { kind: "gastos", currency: "CLP", amount: 150 },
    ]);
  });

  it("counts the jobs with an unknown figure instead of passing them for zero", () => {
    const totals = totalProjectSummaries(
      [
        { summary: job({ billed: 500, expenses: null, technicians: null, margin: null }), date: "2026-10-05" },
        { summary: job({ billed: 100, expenses: 40, margin: 60 }), date: "2026-10-05" },
      ],
      "UYU",
      convert,
    );
    expect(totals).toMatchObject({ billed: 600, expenses: 40, unknownJobs: 1 });
  });

  it("has no margin percentage when nothing positive was billed", () => {
    const totals = totalProjectSummaries([{ summary: job({ expenses: 10, margin: -10 }), date: "2026-10-05" }], "UYU", convert);
    expect(totals).toMatchObject({ margin: -10, marginPct: null });
  });
});
