/**
 * Quotes keep their own amount and what is billed can go to one quote or to
 * the whole job (20261206010000), against the real inma-erp-dev project as a
 * company member (RLS on). Run with `npm run test:integration`.
 *
 * - The original quote of a job keeps the amount it was created with; two
 *   more quotes with an amount add up: Total cotizado = the three, and
 *   projects.quoted_amount follows (list, reports, assistant).
 * - A manual sale goes to the quote chosen, or to the whole job ("Trabajo
 *   completo", the job's placeholder) when none is; it can be reassigned
 *   (Ventas → Asignar, set_sales_allocations); a new quote does not take
 *   what was assigned to the whole job.
 * - A job billed without a quote: its first quote takes over what it had,
 *   and inherits the job's amount when added without one.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anonClient, assertDevProject, serviceClient } from "./devProject";
import { quotedTotal } from "@/lib/projectSummary";

const tag = `TEST_QUOTEAMT ${randomUUID().slice(0, 6)}`;
const db = serviceClient();
const ids = { company: "", user: "", client: "", area: "" };
let member: SupabaseClient;

async function ok<T = unknown>(p: PromiseLike<{ data: unknown; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(JSON.stringify(error));
  return data as T;
}

async function createJob(name: string, quoteNumber: string | null, amount: number | null): Promise<string> {
  const project = await ok<{ id: string }>(
    member.rpc("create_project_with_quote", {
      p_company_id: ids.company,
      p_client_id: ids.client,
      p_business_area_id: ids.area,
      p_name: `${tag} ${name}`,
      p_status: quoteNumber ? "en_ejecucion" : "por_cotizar",
      p_quote_number: quoteNumber ? `${quoteNumber}-${tag}` : null,
      p_start_date: "2000-01-01",
      p_end_date: null,
      p_quoted_amount: amount,
      p_cost_budget: null,
      p_responsible: null,
      p_invoiceable: true,
      p_currency: "CLP",
    }),
  );
  return project.id;
}

/** As add-quote-form does (addProjectQuote). */
async function addQuote(projectId: string, quoteNumber: string, amount: number | null): Promise<string> {
  const row = await ok<{ id: string }>(
    member
      .from("project_quotes")
      .insert({ project_id: projectId, company_id: ids.company, quote_number: `${quoteNumber}-${tag}`, quoted_amount: amount })
      .select("id")
      .single(),
  );
  return row.id;
}

async function quoteId(projectId: string, quoteNumber: string): Promise<string> {
  const row = await ok<{ id: string }>(
    member.from("project_quotes").select("id").eq("project_id", projectId).eq("quote_number", `${quoteNumber}-${tag}`).single(),
  );
  return row.id;
}

async function manualSale(projectId: string, net: number, projectQuoteId: string | null): Promise<string> {
  const sale = await ok<{ id: string }>(
    member.rpc("create_manual_sale_without_invoice", {
      p_company_id: ids.company,
      p_project_id: projectId,
      p_document_date: "2026-12-01",
      p_net_amount: net,
      p_tax_amount: 0,
      p_description: tag,
      p_project_quote_id: projectQuoteId,
    }),
  );
  return sale.id;
}

/** project_quote_id → amount of the document's allocations. */
async function allocationsOf(salesDocumentId: string): Promise<Record<string, number>> {
  const rows = await ok<{ project_quote_id: string; amount: number }[]>(
    member.from("sales_allocations").select("project_quote_id, amount").eq("sales_document_id", salesDocumentId),
  );
  return Object.fromEntries(rows.map((row) => [row.project_quote_id, Number(row.amount)]));
}

type SummaryRow = { project_quote_id: string; quote_number: string; placeholder: boolean; quoted_amount: number | null; billed_amount: number };

async function summary(projectId: string): Promise<SummaryRow[]> {
  const rows = await ok<SummaryRow[]>(
    member
      .from("project_quote_billing_summary")
      .select("project_quote_id, quote_number, placeholder, quoted_amount, billed_amount")
      .eq("project_id", projectId),
  );
  return rows.map((row) => ({
    ...row,
    quoted_amount: row.quoted_amount === null ? null : Number(row.quoted_amount),
    billed_amount: Number(row.billed_amount),
  }));
}

async function jobAmount(projectId: string): Promise<number | null> {
  const row = await ok<{ quoted_amount: number | null }>(member.from("projects").select("quoted_amount").eq("id", projectId).single());
  return row.quoted_amount === null ? null : Number(row.quoted_amount);
}

beforeAll(async () => {
  assertDevProject();
  const company = await ok<{ id: string }>(
    db.from("companies").insert({ name: tag, country: "CL", currency: "CLP" }).select("id").single(),
  );
  ids.company = company.id;
  const email = `test_quoteamt_${randomUUID().slice(0, 6)}@example.test`;
  const password = randomBytes(24).toString("base64url");
  const { data: user, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  ids.user = user.user.id;
  await ok(db.from("company_memberships").insert({ user_id: ids.user, company_id: ids.company, role: "admin" }).select("id"));
  member = anonClient();
  const { error: signInError } = await member.auth.signInWithPassword({ email, password });
  if (signInError) throw signInError;
  const client = await ok<{ id: string }>(member.from("clients").insert({ company_id: ids.company, name: tag }).select("id").single());
  ids.client = client.id;
  const area = await ok<{ id: string }[]>(member.from("business_areas").select("id").eq("company_id", ids.company).limit(1));
  ids.area = area[0]?.id ?? "";
}, 120_000);

afterAll(async () => {
  const failures: unknown[] = [];
  const step = async (p: PromiseLike<{ error: unknown }>) => {
    const { error } = await p;
    if (error) failures.push(error);
  };
  if (ids.company) {
    await step(db.from("sales_allocations").delete().eq("company_id", ids.company));
    const sales = ((await db.from("sales_documents").select("id").eq("company_id", ids.company)).data ?? []).map((r) => r.id);
    if (sales.length) await step(db.from("sales_lines").delete().in("sales_document_id", sales));
    await step(db.from("sales_documents").delete().eq("company_id", ids.company));
    const projects = ((await db.from("projects").select("id").eq("company_id", ids.company)).data ?? []).map((r) => r.id);
    if (projects.length) {
      await step(db.from("project_notes").delete().in("project_id", projects));
      await step(db.from("project_checklist_items").delete().in("project_id", projects));
    }
    await step(db.from("project_quotes").delete().eq("company_id", ids.company));
    await step(db.from("projects").delete().eq("company_id", ids.company));
    await step(db.from("company_memberships").delete().eq("company_id", ids.company));
    await step(db.from("clients").delete().eq("company_id", ids.company));
    await step(db.from("business_areas").delete().eq("company_id", ids.company));
    await step(db.from("companies").delete().eq("id", ids.company));
  }
  if (ids.user) {
    const { error } = await db.auth.admin.deleteUser(ids.user);
    if (error) failures.push(error);
  }
  if (failures.length) throw new Error(`cleanup failed (${tag}): ${JSON.stringify(failures)}`);
}, 120_000);

describe("a job with its original quote and two more with an amount", () => {
  let projectId = "";
  const q: Record<string, string> = {};

  it("keeps the original's amount and adds the three: Total cotizado and projects.quoted_amount", async () => {
    projectId = await createJob("tres cotizaciones", "1788", 48_600);
    q["1788"] = await quoteId(projectId, "1788");
    q["1782"] = await addQuote(projectId, "1782", 49_900);
    q["1789"] = await addQuote(projectId, "1789", 36_300);

    const rows = await summary(projectId);
    const byNumber = Object.fromEntries(rows.map((row) => [row.quote_number.replace(`-${tag}`, ""), row.quoted_amount]));
    expect(byNumber).toEqual({ "1788": 48_600, "1782": 49_900, "1789": 36_300 });
    expect(await jobAmount(projectId)).toBe(134_800);
    expect(quotedTotal(rows, await jobAmount(projectId))).toBe(134_800);
  });

  it("an edited quote amount (the job's page) moves the job's amount", async () => {
    await ok(member.from("project_quotes").update({ quoted_amount: 50_000 }).eq("id", q["1782"]).select("id"));
    expect(await jobAmount(projectId)).toBe(134_900);
    await ok(member.from("project_quotes").update({ quoted_amount: 49_900 }).eq("id", q["1782"]).select("id"));
    expect(await jobAmount(projectId)).toBe(134_800);
  });

  let toQuote = "";
  let toJob = "";

  it("a manual sale goes to the quote chosen", async () => {
    toQuote = await manualSale(projectId, 20_000, q["1782"]);
    expect(await allocationsOf(toQuote)).toEqual({ [q["1782"]]: 20_000 });
  });

  it("a manual sale without a quote goes to the whole job (its placeholder), not to the first quote", async () => {
    toJob = await manualSale(projectId, 10_000, null);
    const { data: jobQuote } = await member.rpc("project_job_quote_id", { p_project_id: projectId });
    expect(await allocationsOf(toJob)).toEqual({ [jobQuote as string]: 10_000 });

    const rows = await summary(projectId);
    const placeholder = rows.find((row) => row.placeholder);
    expect(placeholder).toMatchObject({ quoted_amount: null, billed_amount: 10_000 });
    // The placeholder adds no amount: still the three quotes.
    expect(quotedTotal(rows, await jobAmount(projectId))).toBe(134_800);
  });

  it("refuses a quote of another job", async () => {
    const other = await createJob("otro", "9999", 1_000);
    const otherQuote = await quoteId(other, "9999");
    const { error } = await member.rpc("create_manual_sale_without_invoice", {
      p_company_id: ids.company,
      p_project_id: projectId,
      p_document_date: "2026-12-01",
      p_net_amount: 1,
      p_tax_amount: 0,
      p_description: tag,
      p_project_quote_id: otherQuote,
    });
    expect(error?.message).toMatch(/does not belong to this job/);
  });

  it("can be reassigned from Ventas → Asignar (to another quote, or to the whole job)", async () => {
    await ok(
      member.rpc("set_sales_allocations", {
        p_sales_document_id: toQuote,
        p_allocations: [{ target_type: "quote", target_id: q["1789"], amount: 20_000, status: "confirmed", notes: null, suggestion_reason: null }],
      }),
    );
    expect(await allocationsOf(toQuote)).toEqual({ [q["1789"]]: 20_000 });

    // "Trabajo completo" offered as the job: resolved to its placeholder on save.
    const { data: jobQuote } = await member.rpc("project_job_quote_id", { p_project_id: projectId });
    await ok(
      member.rpc("set_sales_allocations", {
        p_sales_document_id: toQuote,
        p_allocations: [
          { target_type: "quote", target_id: q["1789"], amount: 5_000, status: "confirmed", notes: null, suggestion_reason: null },
          { target_type: "quote", target_id: jobQuote, amount: 15_000, status: "confirmed", notes: null, suggestion_reason: null },
        ],
      }),
    );
    expect(await allocationsOf(toQuote)).toEqual({ [q["1789"]]: 5_000, [jobQuote as string]: 15_000 });
  });

  it("a new quote does not take what was assigned to the whole job", async () => {
    const { data: jobQuote } = await member.rpc("project_job_quote_id", { p_project_id: projectId });
    const q1795 = await addQuote(projectId, "1795", 1_000);
    expect(await allocationsOf(toJob)).toEqual({ [jobQuote as string]: 10_000 });
    expect((await allocationsOf(toQuote))[jobQuote as string]).toBe(15_000);
    expect(Object.keys(await allocationsOf(toJob))).not.toContain(q1795);
    expect(await jobAmount(projectId)).toBe(135_800);
  });
});

describe("a job billed before it had a quote", () => {
  it("its first quote takes what was billed to the job and inherits the job's amount", async () => {
    const projectId = await createJob("sin cotizacion", null, 70_000);
    const sale = await manualSale(projectId, 30_000, null);
    const before = await summary(projectId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ placeholder: true, quoted_amount: 70_000, billed_amount: 30_000 });

    const first = await addQuote(projectId, "1800", null);
    expect(await allocationsOf(sale)).toEqual({ [first]: 30_000 });
    const after = await summary(projectId);
    expect(after.find((row) => !row.placeholder)).toMatchObject({ quoted_amount: 70_000, billed_amount: 30_000 });
    expect(after.find((row) => row.placeholder)).toMatchObject({ quoted_amount: null, billed_amount: 0 });
    expect(await jobAmount(projectId)).toBe(70_000);
  });

  it("a job without quotes keeps the amount edited by hand", async () => {
    const projectId = await createJob("a mano", null, 5_000);
    await ok(member.from("projects").update({ quoted_amount: 6_000 }).eq("id", projectId).select("id"));
    expect(await jobAmount(projectId)).toBe(6_000);
    await manualSale(projectId, 100, null); // creates the placeholder
    expect(await jobAmount(projectId)).toBe(6_000);
    expect((await summary(projectId))[0]).toMatchObject({ placeholder: true, quoted_amount: 6_000 });
  });
});
