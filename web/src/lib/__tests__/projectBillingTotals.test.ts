import { describe, expect, it, vi } from "vitest";

// lib/salesAllocations is server-only and reads Supabase; projectBillingTotals
// is pure, so only its imports are stubbed.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/dal", () => ({
  getSession: vi.fn(),
  getClients: vi.fn(),
  getProjects: vi.fn(),
  getRecurringServices: vi.fn(),
}));
vi.mock("@/lib/costAllocationSuggestionsLoader", () => ({ suggestCostAllocations: vi.fn() }));

import { projectBillingTotals, type QuoteBilling } from "@/lib/salesAllocations";

function quote(overrides: Partial<QuoteBilling>): QuoteBilling {
  return {
    project_quote_id: "q",
    project_id: "p1",
    quote_number: "0",
    placeholder: false,
    quoted_amount: null,
    billed_amount: 0,
    suggested_amount: 0,
    billed_pct: null,
    billed_pending_rate: [],
    ...overrides,
  };
}

describe("projectBillingTotals: three quotes with an amount and the job's placeholder", () => {
  const quotes = [
    quote({ project_quote_id: "q1788", quote_number: "1788", quoted_amount: 48600, billed_amount: 48600 }),
    quote({ project_quote_id: "q1782", quote_number: "1782", quoted_amount: 49900, billed_amount: 20000 }),
    quote({ project_quote_id: "q1789", quote_number: "1789", quoted_amount: 36300, suggested_amount: 36300 }),
    // "Trabajo completo": no amount of its own, but what was billed to it counts.
    quote({ project_quote_id: "qsc", quote_number: "S/C-ABCDEF12", placeholder: true, billed_amount: 10000 }),
  ];

  it("quotes the sum of the three, bills every quote including the whole job", () => {
    const totals = projectBillingTotals(quotes, 134800);
    expect(totals.quoted).toBe(134800);
    expect(totals.billed).toBe(78600);
    expect(totals.suggested).toBe(36300);
    expect(totals.pct).toBe(58.3);
    expect(totals.pendingRate).toEqual([]);
  });

  it("does not take the job's own amount when the quotes carry theirs", () => {
    expect(projectBillingTotals(quotes, 48600).quoted).toBe(134800);
  });

  it("a job with only its placeholder uses the amount the view lends it", () => {
    const totals = projectBillingTotals(
      [quote({ placeholder: true, quoted_amount: 500, billed_amount: 250 })],
      500,
    );
    expect(totals.quoted).toBe(500);
    expect(totals.pct).toBe(50);
  });
});
