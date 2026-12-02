/**
 * Períodos de servicios recurrentes anticipado / vencido
 * (docs/fix-periodos-anticipado.md), end to end against inma-erp-dev: the
 * real generator, the real edit action and "Recalcular período", run as a
 * signed-in member of a throwaway Chile company. Everything is deleted in
 * afterAll. Run with `npm run test:integration`.
 *
 * The bug it pins down (prod, 2026-11): a service whose mode was changed
 * from vencido to anticipado kept its cycles keyed with the old rule
 * (period = due month - 1), and the re-sync created a second cycle for the
 * current month next to the old one.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anonClient, assertDevProject, serviceClient } from "./devProject";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  },
}));

let memberClient: SupabaseClient | null = null;
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => {
    if (!memberClient) throw new Error("member client not ready");
    return memberClient;
  },
}));

import { createRecurringService } from "@/app/companies/[id]/recurring-services/services/new/actions";
import { updateRecurringService } from "@/app/companies/[id]/recurring-services/services/[recurringServiceId]/edit/actions";
import { applyPeriodRecalc } from "@/app/companies/[id]/recurring-services/services/[recurringServiceId]/recalc-actions";
import { loadPeriodRecalcPreview } from "@/lib/recurringPeriodRecalc";
import { todayForCountry } from "@/lib/recurringServicePending";
import {
  addMonths,
  billingMonthForPeriod,
  periodForBillingMonth,
  type PeriodRuleService,
  type RecalcPlan,
} from "@/lib/recurringPeriods";

const tag = `zz-test-periods-${randomUUID().slice(0, 8)}`;

const ids = {
  company: "",
  client: "",
  services: {} as Record<string, string>,
  user: "",
};

type Cycle = {
  id: string;
  period: string;
  status: string;
  invoice_due_date: string | null;
  billing_month: string;
};

async function cyclesOf(key: string): Promise<Cycle[]> {
  const { data, error } = await serviceClient()
    .from("recurring_service_occurrences")
    .select("id, period, status, invoice_due_date, billing_month")
    .eq("recurring_service_id", ids.services[key])
    .order("period");
  if (error) throw error;
  return data as Cycle[];
}

const baseFields: Record<string, string> = {
  reference_amount: "100000",
  currency: "CLP",
  periodicity: "monthly",
  invoicing_mode: "advance",
  due_day: "5",
  service_type: "ms_licenses",
  requires_invoice: "on",
  status: "active",
};

function formFor(key: string, fields: Record<string, string>): FormData {
  const form = new FormData();
  form.set("client_id", ids.client);
  form.set("name", `${tag} ${key}`);
  for (const [name, value] of Object.entries({ ...baseFields, ...fields })) form.set(name, value);
  return form;
}

/** Creates a service through the real action (which generates its cycles up to this month). */
async function create(key: string, fields: Record<string, string>) {
  try {
    const result = await createRecurringService(
      ids.company,
      { error: null, values: {} } as unknown as Parameters<typeof createRecurringService>[1],
      formFor(key, fields),
    );
    throw new Error(`create ${key} did not redirect: ${result.error}`);
  } catch (error) {
    const url = (error as { url?: string }).url;
    if (!url) throw error;
    ids.services[key] = url.match(/services\/([0-9a-f-]{36})/)![1];
  }
}

/** Saves the service through the real edit action; returns where it redirected. */
async function edit(key: string, fields: Record<string, string>): Promise<string> {
  try {
    await updateRecurringService(ids.company, ids.services[key], { error: null }, formFor(key, fields));
  } catch (error) {
    if ((error as Error).message !== "NEXT_REDIRECT") throw error;
    return (error as { url: string }).url;
  }
  throw new Error(`edit ${key} did not redirect`);
}

/** Runs the real generator for one month and one service, as the member. */
async function generate(key: string, month: string) {
  const { error } = await memberClient!.rpc("generate_recurring_service_occurrences_for_month", {
    p_month: `${month}-01`,
    p_company_id: ids.company,
    p_service_id: ids.services[key],
  });
  if (error) throw error;
}

const MONTHS = ["2026-09", "2026-10", "2026-11", "2026-12", "2027-01"];

/** This month (company time, as the edit / create actions use) moved `delta` months: "YYYY-MM". */
function m(delta: number): string {
  return addMonths(todayForCountry("CL").slice(0, 7), delta);
}

async function planOf(key: string, includeCollected = false): Promise<RecalcPlan> {
  const { preview } = await loadPeriodRecalcPreview(memberClient!, ids.company, ids.services[key]);
  if (!preview) throw new Error(`no plan for ${key}`);
  return includeCollected ? preview.planWithCollected : preview.plan;
}

/** "YYYY-MM" the cycle is due in -> "YYYY-MM" of its period. */
async function periodsByDueMonth(key: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const cycle of await cyclesOf(key)) {
    if (cycle.status === "void" || !cycle.invoice_due_date) continue;
    const due = cycle.invoice_due_date.slice(0, 7);
    // Generated for the month it is due in.
    expect(cycle.billing_month.slice(0, 7)).toBe(due);
    expect(out[due], `two cycles due in ${due} for ${key}`).toBeUndefined();
    out[due] = cycle.period.slice(0, 7);
  }
  return out;
}

beforeAll(async () => {
  assertDevProject();
  const db = serviceClient();

  const { data: company, error } = await db
    .from("companies")
    .insert({ name: tag, country: "CL", currency: "CLP" })
    .select("id")
    .single();
  if (error) throw error;
  ids.company = company.id;

  const { data: client, error: clientError } = await db
    .from("clients")
    .insert({ company_id: ids.company, name: `${tag} cliente` })
    .select("id")
    .single();
  if (clientError) throw clientError;
  ids.client = client.id;

  const email = `${tag}@example.test`;
  const password = randomBytes(24).toString("base64url");
  const { data: created, error: userError } = await db.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (userError) throw userError;
  ids.user = created.user.id;

  const { error: membershipError } = await db
    .from("company_memberships")
    .insert({ user_id: created.user.id, company_id: company.id, role: "admin" });
  if (membershipError) throw membershipError;

  const member = anonClient();
  const { error: signInError } = await member.auth.signInWithPassword({ email, password });
  if (signInError) throw signInError;
  memberClient = member;
});

afterAll(async () => {
  const db = serviceClient();
  const failures: unknown[] = [];
  const step = async (p: PromiseLike<{ error: unknown }>) => {
    const { error } = await p;
    if (error) failures.push(error);
  };

  if (ids.company) {
    const { data: services } = await db.from("recurring_services").select("id").eq("company_id", ids.company);
    const serviceIds = (services ?? []).map((s) => s.id);
    if (serviceIds.length > 0) {
      const { data: occurrences } = await db
        .from("recurring_service_occurrences")
        .select("id")
        .in("recurring_service_id", serviceIds);
      const occurrenceIds = (occurrences ?? []).map((o) => o.id);
      if (occurrenceIds.length > 0) {
        await step(db.from("recurring_service_occurrence_bulk_changes").delete().in("occurrence_id", occurrenceIds));
      }
      await step(db.from("recurring_service_occurrences").delete().in("recurring_service_id", serviceIds));
      await step(db.from("recurring_service_cost_periods").delete().in("recurring_service_id", serviceIds));
      await step(db.from("recurring_services").delete().in("id", serviceIds));
    }
    await step(db.from("company_memberships").delete().eq("company_id", ids.company));
    await step(db.from("clients").delete().eq("company_id", ids.company));
    await step(db.from("business_areas").delete().eq("company_id", ids.company));
    await step(db.from("companies").delete().eq("id", ids.company));
  }
  if (ids.user) {
    const { error } = await db.auth.admin.deleteUser(ids.user);
    if (error) failures.push(error);
  }

  if (failures.length > 0) {
    throw new Error(`Fixture cleanup failed (tag ${tag}): ${JSON.stringify(failures)}`);
  }
});

describe("el generador, mes a mes de 2026-09 a 2027-01", () => {
  // generado en (due month) -> período esperado; months with no entry generate nothing.
  const cases: { key: string; fields: Record<string, string>; expected: Record<string, string> }[] = [
    {
      key: "adv-0901",
      fields: { invoicing_mode: "advance", start_date: "2026-09-01" },
      expected: { "2026-09": "2026-09", "2026-10": "2026-10", "2026-11": "2026-11", "2026-12": "2026-12", "2027-01": "2027-01" },
    },
    {
      key: "adv-0915",
      fields: { invoicing_mode: "advance", start_date: "2026-09-15" },
      expected: { "2026-09": "2026-09", "2026-10": "2026-10", "2026-11": "2026-11", "2026-12": "2026-12", "2027-01": "2027-01" },
    },
    {
      key: "adv-1201",
      fields: { invoicing_mode: "advance", start_date: "2026-12-01" },
      expected: { "2026-12": "2026-12", "2027-01": "2027-01" },
    },
    {
      key: "arr-0901",
      fields: { invoicing_mode: "arrears", start_date: "2026-09-01" },
      expected: { "2026-10": "2026-09", "2026-11": "2026-10", "2026-12": "2026-11", "2027-01": "2026-12" },
    },
    {
      key: "adv-annual-1001",
      fields: { invoicing_mode: "advance", periodicity: "annual", start_date: "2026-10-01" },
      expected: { "2026-10": "2026-10" },
    },
    {
      key: "adv-end-1130",
      fields: { invoicing_mode: "advance", start_date: "2026-09-01", end_date: "2026-11-30" },
      expected: { "2026-09": "2026-09", "2026-10": "2026-10", "2026-11": "2026-11" },
    },
  ];

  for (const { key, fields, expected } of cases) {
    it(`${key}: cada mes factura el período de la regla`, async () => {
      await create(key, fields);
      for (const month of MONTHS) await generate(key, month);
      expect(await periodsByDueMonth(key)).toEqual(expected);

      // Nothing before the start or after the end.
      const cycles = await cyclesOf(key);
      for (const cycle of cycles) {
        expect(cycle.period.slice(0, 7) >= fields.start_date.slice(0, 7)).toBe(true);
        if (fields.end_date) expect(cycle.period <= fields.end_date).toBe(true);
      }

      // Re-generating every month again creates nothing and breaks nothing
      // (unique (recurring_service_id, period)).
      for (const month of MONTHS) await generate(key, month);
      expect((await cyclesOf(key)).map((c) => c.id)).toEqual(cycles.map((c) => c.id));
    });
  }
});

describe("cambiar la modalidad de vencido a anticipado", () => {
  it("no crea ciclos: tampoco un segundo ciclo para el mes en curso", async () => {
    // Vencido since two months ago; the create generated through this
    // month: due M-1 (period M-2) and due M (period M-1).
    await create("switch", { invoicing_mode: "arrears", start_date: `${m(-2)}-01` });
    expect(await periodsByDueMonth("switch")).toEqual({ [m(-1)]: m(-2), [m(0)]: m(-1) });

    // Now anticipado: the edit re-syncs the service through this month,
    // and creates nothing.
    const idsBefore = (await cyclesOf("switch")).map((c) => c.id);
    const url = await edit("switch", { invoicing_mode: "advance", start_date: `${m(-2)}-01` });
    expect(url).toContain("ciclos=0");
    await generate("switch", m(0));
    expect((await cyclesOf("switch")).map((c) => c.id)).toEqual(idsBefore);

    // One cycle per month it is due in, with the old keys until
    // "Recalcular período" is run.
    expect(await periodsByDueMonth("switch")).toEqual({ [m(-1)]: m(-2), [m(0)]: m(-1) });
    const plan = await planOf("switch");
    expect(plan.moves.map((move) => move.period)).toEqual([`${m(-1)}-01`, `${m(0)}-01`]);

    const result = await applyPeriodRecalc(ids.company, ids.services.switch, { moves: 2, deletes: 0 });
    expect(result).toMatchObject({ error: null, moved: 2, deleted: 0 });
    expect(await periodsByDueMonth("switch")).toEqual({ [m(-1)]: m(-1), [m(0)]: m(0) });
    expect((await planOf("switch")).rows).toEqual([]);

    // The next months follow the new rule, with nothing duplicated.
    await generate("switch", m(1));
    await generate("switch", m(2));
    await generate("switch", m(0));
    expect(await periodsByDueMonth("switch")).toEqual({
      [m(-1)]: m(-1),
      [m(0)]: m(0),
      [m(1)]: m(1),
      [m(2)]: m(2),
    });
  });
});

describe("cambiar la modalidad de anticipado a vencido", () => {
  it("tampoco crea ciclos nuevos", async () => {
    // Anticipado since four months ago: M-4..M, each billing its own month.
    await create("back", { invoicing_mode: "advance", start_date: `${m(-4)}-01` });
    const before = await cyclesOf("back");
    expect(before.map((c) => c.period.slice(0, 7))).toEqual([m(-4), m(-3), m(-2), m(-1), m(0)]);

    const url = await edit("back", { invoicing_mode: "arrears", start_date: `${m(-4)}-01` });
    expect(url).toContain("ciclos=0");
    for (let i = -4; i <= 0; i += 1) await generate("back", m(i));
    expect((await cyclesOf("back")).map((c) => c.id)).toEqual(before.map((c) => c.id));

    // Next month, vencido bills this month, already billed in advance (its
    // period is taken): nothing. The month after bills next month.
    await generate("back", m(1));
    expect((await cyclesOf("back")).length).toBe(5);
    await generate("back", m(2));
    const after = await cyclesOf("back");
    expect(after.length).toBe(6);
    expect(after[5]).toMatchObject({ period: `${m(1)}-01`, billing_month: `${m(2)}-01` });
  });
});

describe("Recalcular período sobre el estado que dejó el bug en prod", () => {
  it("borra el duplicado sin factura, recalcula lo pendiente y no toca lo cobrado", async () => {
    // Vencido since three months ago: due M-2 (period M-3), M-1 (M-2), M (M-1).
    await create("prod-like", { invoicing_mode: "arrears", start_date: `${m(-3)}-01` });
    const before = await cyclesOf("prod-like");
    expect(before.map((c) => c.period)).toEqual([`${m(-3)}-01`, `${m(-2)}-01`, `${m(-1)}-01`]);
    const db = serviceClient();
    await db
      .from("recurring_service_occurrences")
      .update({ status: "collected", collected_at: `${m(-2)}-10`, invoiced_at: `${m(-2)}-05` })
      .eq("id", before[0].id);
    await db
      .from("recurring_service_occurrences")
      .update({ status: "invoiced", invoiced_at: `${m(-1)}-05` })
      .eq("id", before[1].id);

    // Switched to anticipado the way prod was: the mode changed, and the
    // old generator added this month's cycle next to the old one.
    await db.from("recurring_services").update({ invoicing_mode: "advance" }).eq("id", ids.services["prod-like"]);
    const { data: dup, error } = await db
      .from("recurring_service_occurrences")
      .insert({
        recurring_service_id: ids.services["prod-like"],
        period: `${m(0)}-01`,
        invoice_due_date: `${m(0)}-05`,
        collection_due_date: `${m(0)}-05`,
        amount: 100000,
        currency: "CLP",
        status: "pending_invoice",
      })
      .select("id, billing_month")
      .single();
    if (error) throw error;
    expect(dup.billing_month).toBe(`${m(0)}-01`);

    const plan = await planOf("prod-like");
    const actions = Object.fromEntries(plan.rows.map((r) => [r.currentPeriod, r.action]));
    expect(actions).toEqual({
      [m(-3)]: "blocked_collected",
      [m(-2)]: "move",
      [m(-1)]: "move",
      [m(0)]: "delete_duplicate",
    });

    // A stale preview is refused.
    expect((await applyPeriodRecalc(ids.company, ids.services["prod-like"], { moves: 1, deletes: 1 })).error).toMatch(
      /cambiaron/,
    );

    const result = await applyPeriodRecalc(ids.company, ids.services["prod-like"], { moves: 2, deletes: 1 });
    expect(result).toMatchObject({ error: null, moved: 2, deleted: 1 });

    const after = await cyclesOf("prod-like");
    expect(after.map((c) => [c.period, c.invoice_due_date, c.status])).toEqual([
      [`${m(-3)}-01`, `${m(-2)}-05`, "collected"], // collected: left as it was
      [`${m(-1)}-01`, `${m(-1)}-05`, "invoiced"],
      [`${m(0)}-01`, `${m(0)}-05`, "pending_invoice"],
    ]);
    // Same ids: nothing re-created, only re-keyed.
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));

    // The hole the collected cycle leaves (period M-2) is not regenerated:
    // month M-2 already has its cycle.
    await generate("prod-like", m(-2));
    expect((await cyclesOf("prod-like")).length).toBe(3);

    // The database refuses to move a collected cycle, whatever the app sends.
    const { error: refused } = await memberClient!.rpc("apply_recurring_service_period_recalc", {
      p_service_id: ids.services["prod-like"],
      p_moves: [{ id: before[0].id, period: `${m(-2)}-01` }],
      p_deletes: [],
    });
    expect(refused?.message).toMatch(/cobrado/);

    // Unless the person ticks "incluir cobrados": only the label moves.
    const { data: collectedBefore } = await db
      .from("recurring_service_occurrences")
      .select("status, invoiced_at, collected_at, invoice_due_date, billing_month, amount, sales_document_id")
      .eq("id", before[0].id)
      .single();
    expect((await planOf("prod-like", true)).moves).toEqual([{ id: before[0].id, period: `${m(-2)}-01` }]);
    const relabel = await applyPeriodRecalc(ids.company, ids.services["prod-like"], {
      moves: 1,
      deletes: 0,
      includeCollected: true,
    });
    expect(relabel).toMatchObject({ error: null, moved: 1 });
    const { data: collectedAfter } = await db
      .from("recurring_service_occurrences")
      .select("period, status, invoiced_at, collected_at, invoice_due_date, billing_month, amount, sales_document_id")
      .eq("id", before[0].id)
      .single();
    const { period, ...rest } = collectedAfter!;
    expect(period).toBe(`${m(-2)}-01`);
    expect(rest).toEqual(collectedBefore);
    expect((await planOf("prod-like", true)).rows).toEqual([]);
  });
});

describe("ciclos anuales con el vencimiento de la regla anterior al aniversario", () => {
  it("su mes de facturación sale del período, y Recalcular no los marca", async () => {
    // Like prod's hostings: anual vencido from 2025-04-01 (the year ends
    // 2026-03-31, so the rule generates it in March), with a cycle due
    // 2026-04-30 from before 20261020020000.
    await create("annual-old", { periodicity: "annual", invoicing_mode: "arrears", start_date: "2025-04-01" });
    await serviceClient().from("recurring_service_occurrences").delete().eq("recurring_service_id", ids.services["annual-old"]);
    const { data, error } = await serviceClient()
      .from("recurring_service_occurrences")
      .insert({
        recurring_service_id: ids.services["annual-old"],
        period: "2025-04-01",
        invoice_due_date: "2026-04-30",
        collection_due_date: "2026-04-30",
        amount: 100000,
        currency: "CLP",
        status: "collected",
      })
      .select("billing_month")
      .single();
    if (error) throw error;
    expect(data.billing_month).toBe("2026-03-01");
    expect((await planOf("annual-old")).rows).toEqual([]);
  });
});

describe("la regla SQL y la de la app son la misma", () => {
  it("recurring_service_period_for_month = periodForBillingMonth", async () => {
    const services: PeriodRuleService[] = [];
    for (const invoicingMode of ["advance", "arrears"]) {
      for (const startDate of ["2026-01-31", "2026-09-01", "2026-09-15", "2026-12-01", "2028-02-29"]) {
        services.push({ periodicity: "monthly", invoicingMode, startDate, endDate: null });
        services.push({ periodicity: "annual", invoicingMode, startDate, endDate: null });
      }
      services.push({ periodicity: "monthly", invoicingMode, startDate: "2026-09-01", endDate: "2026-11-30" });
      services.push({ periodicity: "annual", invoicingMode, startDate: "2026-10-01", endDate: "2027-09-30" });
    }
    const months = Array.from({ length: 40 }, (_, i) => addMonths("2026-01", i));

    const mismatches: string[] = [];
    await Promise.all(
      services.map(async (service) => {
        for (const month of months) {
          const { data, error } = await memberClient!.rpc("recurring_service_period_for_month", {
            p_periodicity: service.periodicity,
            p_invoicing_mode: service.invoicingMode,
            p_start_date: service.startDate,
            p_end_date: service.endDate,
            p_month: `${month}-01`,
          });
          if (error) throw error;
          const sql = data ? (data as string).slice(0, 7) : null;
          const app = periodForBillingMonth(service, month);
          if (sql !== app) mismatches.push(`${JSON.stringify(service)} ${month}: sql ${sql} app ${app}`);

          // And the inverse (billing month of a period), used for annual cycles.
          const inverse = await memberClient!.rpc("recurring_service_billing_month_for_period", {
            p_periodicity: service.periodicity,
            p_invoicing_mode: service.invoicingMode,
            p_start_date: service.startDate,
            p_period: `${month}-01`,
          });
          if (inverse.error) throw inverse.error;
          const sqlInverse = (inverse.data as string).slice(0, 7);
          const appInverse = billingMonthForPeriod(service, month);
          if (sqlInverse !== appInverse) {
            mismatches.push(`${JSON.stringify(service)} inverse ${month}: sql ${sqlInverse} app ${appInverse}`);
          }
        }
      }),
    );
    expect(mismatches).toEqual([]);
  });
});
