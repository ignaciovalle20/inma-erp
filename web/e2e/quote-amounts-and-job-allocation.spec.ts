/**
 * Quotes with their own amount and billing to one quote or to the whole job
 * (20261206010000), on the screens: the job's page ("Facturado vs. cotizado",
 * edit a quote's amount, "Facturado al trabajo completo", each invoice opens
 * its Asignar screen), "Registrar venta sin factura" ("Asignar a") and
 * "Editar trabajo" (the quoted amount read-only once the job has quotes).
 * Throwaway company and user on inma-erp-dev (helpers/devSession).
 */
import { expect, test } from "@playwright/test";
import {
  admin,
  assertDev,
  createCompany,
  createMember,
  deleteCompanies,
  deleteUser,
  formatAmount,
  newTag,
  ok,
  signIn,
  type Member,
} from "./helpers/devSession";

const tag = newTag();
const ids = { company: "", client: "", project: "", q1782: "" };
let member: Member;
const SHOTS = process.env.E2E_SHOTS_DIR;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  assertDev();
  const db = admin();
  ids.company = await createCompany(`${tag} CL`, "CL", "CLP");
  member = await createMember(tag, [ids.company]);
  ids.client = (
    await ok<{ id: string }>(db.from("clients").insert({ company_id: ids.company, name: `${tag} cliente` }).select("id").single(), "client")
  ).id;
  const area = (await ok<{ id: string }[]>(db.from("business_areas").select("id").eq("company_id", ids.company).limit(1), "areas"))[0];
  const project = await ok<{ id: string }>(
    member.client.rpc("create_project_with_quote", {
      p_company_id: ids.company,
      p_client_id: ids.client,
      p_business_area_id: area.id,
      p_name: `${tag} portón`,
      p_status: "en_ejecucion",
      p_quote_number: `${tag}-1788`,
      p_start_date: "2026-11-24",
      p_end_date: null,
      p_quoted_amount: 48_600,
      p_cost_budget: null,
      p_responsible: null,
      p_invoiceable: true,
      p_currency: "CLP",
    }),
    "project",
  );
  ids.project = project.id;
  for (const [number, amount] of [["1782", 49_900], ["1789", 36_300]] as const) {
    const row = await ok<{ id: string }>(
      member.client
        .from("project_quotes")
        .insert({ project_id: ids.project, company_id: ids.company, quote_number: `${tag}-${number}`, quoted_amount: amount })
        .select("id")
        .single(),
      `quote ${number}`,
    );
    if (number === "1782") ids.q1782 = row.id;
  }
});

test.afterAll(async () => {
  const failures = [...(await deleteCompanies([ids.company])), ...(await deleteUser(member?.userId))];
  expect(failures).toEqual([]);
});

test.beforeEach(async ({ context }) => {
  await signIn(context, member);
});

const projectPath = () => `/companies/${ids.company}/projects/${ids.project}`;

async function jobAmount(): Promise<number> {
  const row = await ok<{ quoted_amount: number }>(admin().from("projects").select("quoted_amount").eq("id", ids.project).single(), "job");
  return Number(row.quoted_amount);
}

test("the job adds its three quotes, and a quote's amount is edited on the job", async ({ page }) => {
  await page.goto(projectPath());
  const billing = page.getByRole("region", { name: "Facturado vs. cotizado" });
  await expect(billing).toContainText(formatAmount(134_800, "CLP"));
  for (const amount of [48_600, 49_900, 36_300]) await expect(billing).toContainText(formatAmount(amount, "CLP"));
  await expect(page.getByRole("region", { name: "Resumen del proyecto" })).toContainText(formatAmount(134_800, "CLP"));

  await page.getByRole("button", { name: `Editar el monto de la cotización ${tag}-1782` }).click();
  const input = page.getByRole("textbox", { name: `Monto neto de la cotización ${tag}-1782` });
  await input.fill("50000");
  await billing.getByRole("button", { name: "Guardar" }).click();
  await expect(billing).toContainText(formatAmount(134_900, "CLP"));
  expect(await jobAmount()).toBe(134_900);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/01-ficha-cotizaciones.png`, fullPage: true });

  await page.getByRole("button", { name: `Editar el monto de la cotización ${tag}-1782` }).click();
  await page.getByRole("textbox", { name: `Monto neto de la cotización ${tag}-1782` }).fill("49900");
  await billing.getByRole("button", { name: "Guardar" }).click();
  await expect(billing).toContainText(formatAmount(134_800, "CLP"));
  expect(await jobAmount()).toBe(134_800);
});

test("Editar trabajo shows the quoted amount read-only", async ({ page }) => {
  await page.goto(`${projectPath()}/edit`);
  await expect(page.getByText("Suma de las cotizaciones, se edita en la ficha.")).toBeVisible();
  await expect(page.locator("#quoted_amount")).toHaveAttribute("readonly", "");
  await expect(page.locator("input[type=hidden][name=quoted_amount]")).toHaveCount(0);
});

test("a manual sale goes to the whole job or to the quote chosen", async ({ page }) => {
  const db = admin();
  const { data: jobQuoteId } = await member.client.rpc("project_job_quote_id", { p_project_id: ids.project });

  await page.goto(`${projectPath()}/manual-sale`);
  const select = page.getByLabel("Asignar a");
  await expect(select.locator("option")).toHaveText([
    "Elegí una cotización…",
    `COT ${tag}-1788`,
    `COT ${tag}-1782`,
    `COT ${tag}-1789`,
    "Trabajo completo (sin separar por cotización)",
  ]);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/02-venta-manual.png`, fullPage: true });
  await select.selectOption({ label: "Trabajo completo (sin separar por cotización)" });
  await page.locator("#net_amount").fill("10000");
  await page.getByRole("button", { name: "Registrar venta" }).click();
  await page.waitForURL(`**${projectPath()}`);
  await expect(page.getByText(/Facturado al trabajo completo/)).toContainText(formatAmount(10_000, "CLP"));

  await page.goto(`${projectPath()}/manual-sale`);
  await page.getByLabel("Asignar a").selectOption({ label: `COT ${tag}-1782` });
  await page.locator("#net_amount").fill("20000");
  await page.getByRole("button", { name: "Registrar venta" }).click();
  await page.waitForURL(`**${projectPath()}`);

  const sales = await ok<{ id: string; net_amount: number }[]>(
    db.from("sales_documents").select("id, net_amount").eq("project_id", ids.project),
    "sales",
  );
  const allocations = await ok<{ sales_document_id: string; project_quote_id: string }[]>(
    db.from("sales_allocations").select("sales_document_id, project_quote_id").in("sales_document_id", sales.map((s) => s.id)),
    "allocations",
  );
  const targetOf = (net: number) =>
    allocations.find((a) => a.sales_document_id === sales.find((s) => Number(s.net_amount) === net)?.id)?.project_quote_id;
  expect(targetOf(10_000)).toBe(jobQuoteId);
  expect(targetOf(20_000)).toBe(ids.q1782);
});

test("an invoice of the job opens its Asignar screen, with the whole job offered", async ({ page }) => {
  await page.goto(projectPath());
  const links = page.getByRole("region", { name: "Facturado vs. cotizado" }).getByLabel("Facturas del trabajo").getByRole("link");
  await expect(links).toHaveCount(2);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/03-ficha-facturado.png`, fullPage: true });
  const href = await links.first().getAttribute("href");
  expect(href).toMatch(new RegExp(`/companies/${ids.company}/sales/[0-9a-f-]+/allocations\\?volver=`));
  await links.first().click();
  await page.waitForURL(/\/allocations/);
  await expect(page.getByText("Trabajo completo (sin separar por cotización)").first()).toBeVisible();
  await expect(page.getByRole("link", { name: /Volver|portón/ }).first()).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/04-asignar.png`, fullPage: true });
});
