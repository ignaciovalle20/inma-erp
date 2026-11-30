/**
 * project_quote_billing_summary with an invoice that has no exchange rate
 * into the job's currency (20261130010000), against the real inma-erp-dev
 * project as a company member (RLS on).
 *
 * Before: `sum(amount * null)` skipped the allocation without a word -- the
 * job's Total facturado came out lower and its % looked complete. Now it is
 * still out of billed_amount (never 1:1), but listed in billed_pending_rate
 * and the % is unknown. Run with `npm run test:integration`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anonClient, assertDevProject, serviceClient } from "./devProject";

const tag = `TEST_PENDRATE ${randomUUID().slice(0, 6)}`;
const db = serviceClient();
const ids = { company: "", user: "", client: "", area: "" };
let member: SupabaseClient;

async function ok<T = unknown>(p: PromiseLike<{ data: unknown; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(JSON.stringify(error));
  return data as T;
}

async function invoice(fields: { net: number; date: string; number: string; currency: string; projectId: string }) {
  const row = await ok<{ id: string }>(
    db
      .from("sales_documents")
      .insert({
        company_id: ids.company,
        client_id: ids.client,
        project_id: fields.projectId,
        document_type: "invoice",
        document_number: `${fields.number}-${tag}`,
        document_date: fields.date,
        currency: fields.currency,
        net_amount: fields.net,
        tax_amount: 0,
        total_amount: fields.net,
        source: "import",
        payment_status: "impago",
      })
      .select("id")
      .single(),
  );
  return row.id;
}

beforeAll(async () => {
  assertDevProject();
  const company = await ok<{ id: string }>(
    db.from("companies").insert({ name: tag, country: "UY", currency: "UYU" }).select("id").single(),
  );
  ids.company = company.id;
  const email = `test_pendrate_${randomUUID().slice(0, 6)}@example.test`;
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

describe("project_quote_billing_summary: an invoice with no exchange rate", () => {
  it("is left out of billed_amount, listed in billed_pending_rate, and the % is unknown", async () => {
    const { data: project, error } = await member.rpc("create_project_with_quote", {
      p_company_id: ids.company,
      p_client_id: ids.client,
      p_business_area_id: ids.area,
      p_name: `${tag} trabajo USD`,
      p_status: "en_ejecucion",
      p_quote_number: `COT-${tag}`,
      p_start_date: "2000-01-01",
      p_end_date: null,
      p_quoted_amount: 1_000,
      p_cost_budget: null,
      p_responsible: null,
      p_invoiceable: true,
      p_currency: "USD",
    });
    if (error) throw new Error(error.message);
    const projectId = (project as { id: string }).id;

    // Same currency as the job: counts as is.
    await invoice({ net: 100, date: "2000-01-10", number: "P1", currency: "USD", projectId });
    // Pesos dated before any snapshot: there is no UYU -> USD rate.
    await invoice({ net: 4_000, date: "2000-01-15", number: "P2", currency: "UYU", projectId });

    const confirmed = await ok<{ status: string }[]>(
      member.from("sales_allocations").select("status").eq("company_id", ids.company),
    );
    expect(confirmed.map((row) => row.status)).toEqual(["confirmed", "confirmed"]);

    const billing = await ok<{
      billed_amount: number;
      billed_pct: number | null;
      currency: string;
      billed_pending_rate: { currency: string; amount: number }[];
    }>(
      member
        .from("project_quote_billing_summary")
        .select("billed_amount, billed_pct, currency, billed_pending_rate")
        .eq("project_id", projectId)
        .single(),
    );
    expect(billing.currency).toBe("USD");
    expect(Number(billing.billed_amount)).toBe(100); // the pesos are never added 1:1
    expect(billing.billed_pending_rate.map((item) => ({ currency: item.currency, amount: Number(item.amount) }))).toEqual([
      { currency: "UYU", amount: 4_000 },
    ]);
    expect(billing.billed_pct).toBeNull(); // 10 % would be understated
  });
});
