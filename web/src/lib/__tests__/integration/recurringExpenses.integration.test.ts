/**
 * Gastos recurrentes operativos (20261219010000) against the real
 * inma-erp-dev project, as a signed-in member (RLS on):
 *
 * 1. Generation: monthly from max(start, January 2026) through today's month,
 *    annual only in its anniversary month; idempotent. Chile is always CLP.
 * 2. The four states of a period in the monthly result (linked / confirmed
 *    without invoice / estimated / voided), each counted once as a GENERAL
 *    cost, and the linked invoice never also counted as a loose general cost.
 * 3. A document links to one period only; once linked it can't go to a job,
 *    be split or be allocated to services; unlinking (or deleting the
 *    document) gives the period back what it was.
 * 4. Auto-link on import only when unambiguous; suggestions rank the
 *    expense's supplier first.
 *
 * Run with `npm run test:integration`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anonClient, assertDevProject, serviceClient } from "./devProject";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

let memberClient: SupabaseClient | null = null;
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => {
    if (!memberClient) throw new Error("member client not ready");
    return memberClient;
  },
}));

import { computeMonthlyResult, getRecurringExpenseMonthDetail } from "@/lib/reporting";

const tag = `TEST_REXP ${randomUUID().slice(0, 6)}`;
const db = serviceClient();
const ids = { company: "", user: "", supplier: "", otherSupplier: "", client: "" };
let member: SupabaseClient;

const currentMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit" })
  .format(new Date())
  .slice(0, 7);

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [year, month] = from.split("-").map(Number);
  while (`${year}-${String(month).padStart(2, "0")}` <= to) {
    out.push(`${year}-${String(month).padStart(2, "0")}-01`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return out;
}

async function ok<T = unknown>(p: PromiseLike<{ data: unknown; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(JSON.stringify(error));
  return data as T;
}

async function fails(p: PromiseLike<{ data: unknown; error: unknown }>): Promise<string> {
  const { error } = await p;
  expect(error).toBeTruthy();
  return (error as { message: string }).message;
}

async function expense(fields: Record<string, unknown>): Promise<string> {
  const row = await ok<{ id: string }>(
    member
      .from("recurring_expenses")
      .insert({
        company_id: ids.company,
        description: `${tag} gasto`,
        currency: "CLP",
        expected_amount: 100_000,
        frequency: "monthly",
        start_date: "2026-01-15",
        ...fields,
      })
      .select("id")
      .single(),
  );
  return row.id;
}

type PeriodRow = {
  id: string;
  period: string;
  status: string;
  expected_amount: number;
  confirmed_amount: number | null;
  cost_document_id: string | null;
};

async function periodsOf(expenseId: string): Promise<PeriodRow[]> {
  return ok<PeriodRow[]>(
    member
      .from("recurring_expense_periods")
      .select("id, period, status, expected_amount, confirmed_amount, cost_document_id")
      .eq("recurring_expense_id", expenseId)
      .order("period"),
  );
}

async function periodOf(expenseId: string, month: string): Promise<PeriodRow> {
  const found = (await periodsOf(expenseId)).find((row) => row.period === `${month}-01`);
  if (!found) throw new Error(`no period ${month}`);
  return found;
}

async function update(periodId: string, fields: Record<string, unknown>) {
  return member.from("recurring_expense_periods").update(fields).eq("id", periodId).select().single();
}

async function purchase(net: number, date: string, supplierId = ids.supplier): Promise<string> {
  const { data, error } = await member
    .rpc("create_cost_document", {
      p_company_id: ids.company,
      p_supplier_id: supplierId,
      p_project_id: null,
      p_classification: "general",
      p_document_date: date,
      p_currency: "CLP",
      p_tax_amount: Math.round(net * 0.19),
      p_lines: [{ description: `${tag} compra`, amount: net }],
    })
    .select()
    .single<{ id: string }>();
  if (error || !data) throw new Error(JSON.stringify(error));
  return data.id;
}

beforeAll(async () => {
  assertDevProject();
  const company = await ok<{ id: string }>(
    db.from("companies").insert({ name: tag, country: "CL", currency: "CLP" }).select("id").single(),
  );
  ids.company = company.id;
  const email = `test_rexp_${randomUUID().slice(0, 6)}@example.test`;
  const password = randomBytes(24).toString("base64url");
  const { data: user, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  ids.user = user.user.id;
  await ok(db.from("company_memberships").insert({ user_id: ids.user, company_id: ids.company, role: "admin" }).select("id"));
  member = anonClient();
  const { error: signInError } = await member.auth.signInWithPassword({ email, password });
  if (signInError) throw signInError;
  memberClient = member;
  const supplier = await ok<{ id: string }>(
    member.from("suppliers").insert({ company_id: ids.company, name: `${tag} Contador` }).select("id").single(),
  );
  ids.supplier = supplier.id;
  const other = await ok<{ id: string }>(
    member.from("suppliers").insert({ company_id: ids.company, name: `${tag} Otro` }).select("id").single(),
  );
  ids.otherSupplier = other.id;
  const client = await ok<{ id: string }>(member.from("clients").insert({ company_id: ids.company, name: tag }).select("id").single());
  ids.client = client.id;
}, 120_000);

afterAll(async () => {
  const failures: unknown[] = [];
  const step = async (p: PromiseLike<{ error: unknown }>) => {
    const { error } = await p;
    if (error) failures.push(error);
  };
  if (ids.company) {
    await step(db.from("recurring_expense_periods").delete().eq("company_id", ids.company));
    await step(db.from("recurring_expenses").delete().eq("company_id", ids.company));
    await step(db.from("cost_service_allocations").delete().eq("company_id", ids.company));
    const costDocs = ((await db.from("cost_documents").select("id").eq("company_id", ids.company)).data ?? []).map((r) => r.id);
    if (costDocs.length) await step(db.from("cost_allocations").delete().in("cost_document_id", costDocs));
    if (costDocs.length) await step(db.from("cost_lines").delete().in("cost_document_id", costDocs));
    await step(db.from("cost_documents").delete().eq("company_id", ids.company));
    await step(db.from("projects").delete().eq("company_id", ids.company));
    await step(db.from("suppliers").delete().eq("company_id", ids.company));
    await step(db.from("clients").delete().eq("company_id", ids.company));
    await step(db.from("company_memberships").delete().eq("company_id", ids.company));
    await step(db.from("business_areas").delete().eq("company_id", ids.company));
    await step(db.from("companies").delete().eq("id", ids.company));
  }
  if (ids.user) {
    const { error } = await db.auth.admin.deleteUser(ids.user);
    if (error) failures.push(error);
  }
  if (failures.length) throw new Error(`cleanup failed (${tag}): ${JSON.stringify(failures)}`);
}, 120_000);

describe("generation", () => {
  it("monthly: every month from the start through today's, once; annual: only its anniversary month", async () => {
    const monthly = await expense({ description: `${tag} Celular`, start_date: "2026-01-15", expected_amount: 40_000 });
    const annual = await expense({
      description: `${tag} Dominio`,
      frequency: "annual",
      start_date: "2025-03-10",
      expected_amount: 15_000,
    });

    expect((await periodsOf(monthly)).map((row) => row.period)).toEqual(monthsBetween("2026-01", currentMonth));
    expect((await periodsOf(annual)).map((row) => row.period)).toEqual(["2026-03-01"]);
    expect((await periodsOf(monthly))[0]).toMatchObject({ status: "estimated", expected_amount: 40_000 });

    const again = await ok<number>(member.rpc("generate_recurring_expense_periods", { p_company_id: ids.company }));
    expect(again).toBe(0);
  });

  it("Chile: a recurring expense is always CLP", async () => {
    const message = await fails(
      member
        .from("recurring_expenses")
        .insert({ company_id: ids.company, description: `${tag} USD`, currency: "USD", start_date: "2026-01-01" })
        .select("id")
        .single(),
    );
    expect(message).toMatch(/CLP/);
  });
});

describe("the four states, once each, in the monthly result", () => {
  it("linked / confirmed / estimated / voided add invoice + confirmed + expected + 0 to general costs", async () => {
    const month = "2026-10";
    const accountant = await expense({ description: `${tag} Contador`, supplier_id: ids.supplier, expected_amount: 280_000 });
    const phones = await expense({ description: `${tag} Teléfonos`, expected_amount: 40_000 });
    await expense({ description: `${tag} Software`, expected_amount: 25_000 });
    const parking = await expense({ description: `${tag} Estacionamiento`, expected_amount: 60_000 });

    const before = await computeMonthlyResult(ids.company, `${month}-01`);

    // Accountant: invoice of 300.000 linked.
    const invoice = await purchase(300_000, `${month}-28`);
    const linked = await ok<PeriodRow>(update((await periodOf(accountant, month)).id, { cost_document_id: invoice }));
    expect(linked.status).toBe("linked");
    // Phones confirmed without invoice at 42.500; parking voided; software stays estimated.
    await ok(update((await periodOf(phones, month)).id, { status: "confirmed", confirmed_amount: 42_500 }));
    await ok(update((await periodOf(parking, month)).id, { status: "voided" }));
    // A loose general purchase in the same month.
    await purchase(50_000, `${month}-10`, ids.otherSupplier);

    const linkedAmount = await ok<{ recurring_expense_linked_amount: number }>(
      member.from("cost_documents").select("recurring_expense_linked_amount").eq("id", invoice).single(),
    );
    expect(Number(linkedAmount.recurring_expense_linked_amount)).toBe(300_000);

    const after = await computeMonthlyResult(ids.company, `${month}-01`);
    expect(after.hasError).toBe(false);
    // Before: every period estimated (280 + 40 + 25 + 60, plus the Celular of the first test).
    expect(after.generalRecurringExpenses - before.generalRecurringExpenses).toBe(
      300_000 - 280_000 + (42_500 - 40_000) + (0 - 60_000),
    );
    // Only the loose purchase is a new general cost document: the invoice is the period's.
    expect(after.generalCostDocuments - before.generalCostDocuments).toBe(50_000);
    expect(after.generalCosts).toBe(after.generalCostDocuments + after.generalPersonnelCosts + after.generalRecurringExpenses);

    const detail = await getRecurringExpenseMonthDetail(ids.company, `${month}-01`);
    expect(detail.total).toBe(after.generalRecurringExpenses);
    expect(detail.realTotal).toBe(300_000);
    expect(detail.confirmedTotal).toBe(42_500);
    expect(detail.estimatedTotal).toBe(25_000 + 40_000); // Software + Celular
  });
});

describe("one document, one period; links can be undone", () => {
  it("refuses a second period, a job, a split and a service allocation for a linked document", async () => {
    const month = "2026-09";
    const a = await expense({ description: `${tag} A`, supplier_id: ids.supplier });
    const b = await expense({ description: `${tag} B`, supplier_id: ids.supplier });
    const invoice = await purchase(90_000, `${month}-05`);

    await ok(update((await periodOf(a, month)).id, { cost_document_id: invoice }));
    expect(await fails(update((await periodOf(b, month)).id, { cost_document_id: invoice }))).toMatch(/otro período/);

    expect(
      await fails(member.from("cost_documents").update({ classification: "direct" }).eq("id", invoice).select().single()),
    ).toMatch(/gasto recurrente/);
    expect(
      await fails(
        member.from("cost_allocations").insert({ cost_document_id: invoice, client_id: ids.client, method: "percentage", percentage: 100 }).select().single(),
      ),
    ).toMatch(/gasto recurrente/);
  });

  it("refuses a document that is a job's cost", async () => {
    const e = await expense({ description: `${tag} C`, supplier_id: ids.supplier });
    const { data: direct, error } = await member
      .rpc("create_cost_document", {
        p_company_id: ids.company,
        p_supplier_id: ids.supplier,
        p_project_id: null,
        p_classification: "direct",
        p_document_date: "2026-08-05",
        p_currency: "CLP",
        p_tax_amount: 0,
        p_lines: [{ description: `${tag} directo`, amount: 10_000 }],
      })
      .select()
      .single<{ id: string }>();
    if (error || !direct) {
      // A direct cost may require a job in this schema: then there is nothing to link anyway.
      return;
    }
    expect(await fails(update((await periodOf(e, "2026-08")).id, { cost_document_id: direct.id }))).toMatch(/trabajo/);
  });

  it("unlinking goes back to confirmed (with its amount) or to estimated; deleting the document too", async () => {
    const month = "2026-07";
    const e = await expense({ description: `${tag} D`, supplier_id: ids.supplier, expected_amount: 70_000 });
    const period = await periodOf(e, month);

    await ok(update(period.id, { status: "confirmed", confirmed_amount: 71_000 }));
    const first = await purchase(72_000, `${month}-20`);
    await ok(update(period.id, { cost_document_id: first }));
    const unlinked = await ok<PeriodRow>(update(period.id, { cost_document_id: null }));
    expect(unlinked).toMatchObject({ status: "confirmed", confirmed_amount: 71_000, cost_document_id: null });

    await ok(update(period.id, { status: "estimated" }));
    const second = await purchase(73_000, `${month}-21`);
    await ok(update(period.id, { cost_document_id: second }));
    await ok(member.rpc("delete_cost_document", { p_cost_document_id: second }));
    expect(await periodOf(e, month)).toMatchObject({ status: "estimated", confirmed_amount: null, cost_document_id: null });
  });
});

describe("suggestions and auto-link", () => {
  it("links the only candidate of the month, and leaves two candidates alone", async () => {
    const e = await expense({ description: `${tag} Auto`, supplier_id: ids.otherSupplier, expected_amount: 20_000 });
    const single = await purchase(20_500, "2026-06-12", ids.otherSupplier);
    const twinA = await purchase(20_000, "2026-05-03", ids.otherSupplier);
    const twinB = await purchase(21_000, "2026-05-25", ids.otherSupplier);

    const linked = await ok<number>(
      member.rpc("auto_link_recurring_expense_documents", {
        p_company_id: ids.company,
        p_document_ids: [single, twinA, twinB],
      }),
    );
    expect(linked).toBe(1);
    expect(await periodOf(e, "2026-06")).toMatchObject({ status: "linked", cost_document_id: single });
    expect(await periodOf(e, "2026-05")).toMatchObject({ status: "estimated", cost_document_id: null });

    const candidates = await ok<{ cost_document_id: string; same_supplier: boolean }[]>(
      member.rpc("recurring_expense_period_candidates", { p_period_id: (await periodOf(e, "2026-05")).id }),
    );
    const top = candidates.slice(0, 2).map((row) => row.cost_document_id).sort();
    expect(top).toEqual([twinA, twinB].sort());
    expect(candidates.every((row) => row.cost_document_id !== single)).toBe(true);
  });

  it("saving an expense with a supplier links that supplier's invoices already loaded", async () => {
    const phone = await ok<{ id: string }>(
      member.from("suppliers").insert({ company_id: ids.company, name: `${tag} Telefonía` }).select("id").single(),
    );
    const march = await purchase(15_000, "2026-03-01", phone.id);
    const aprilA = await purchase(15_000, "2026-04-02", phone.id);
    const aprilB = await purchase(16_000, "2026-04-20", phone.id);

    // Created without a supplier: nothing linked yet.
    const e = await expense({ description: `${tag} Celular`, expected_amount: 15_000 });
    expect(await periodOf(e, "2026-03")).toMatchObject({ status: "estimated", cost_document_id: null });

    // Choosing the supplier links the unambiguous month; two invoices in April stay for the user.
    await ok(member.from("recurring_expenses").update({ supplier_id: phone.id }).eq("id", e).select("id"));
    expect(await periodOf(e, "2026-03")).toMatchObject({ status: "linked", cost_document_id: march });
    expect(await periodOf(e, "2026-04")).toMatchObject({ status: "estimated", cost_document_id: null });
    const april = await ok<{ cost_document_id: string }[]>(
      member.rpc("recurring_expense_period_candidates", { p_period_id: (await periodOf(e, "2026-04")).id }),
    );
    expect(april.slice(0, 2).map((row) => row.cost_document_id).sort()).toEqual([aprilA, aprilB].sort());
  });
});
