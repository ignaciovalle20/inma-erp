/**
 * Gastos recurrentes (20261219010000) on throwaway companies in inma-erp-dev:
 * create an expense (Chile: CLP, never asked), confirm a month without an
 * invoice, link the accountant's invoice to another month from the
 * suggestions, and see it once in the monthly result's general costs (with
 * its drill-down) and in the dashboard. Uruguay asks USD/UYU. Run with
 * `npm run test:e2e` after `npm run build`.
 */
import path from "node:path";
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { admin, assertDev, createCompany, createMember, deleteCompanies, deleteUser, newTag, ok, signIn, type Member } from "./helpers/devSession";

const tag = newTag();
const ids = { cl: "", uy: "", supplier: "", invoice: "" };
let member: Member;

const SHOTS = process.env.E2E_SHOTS_DIR ?? path.resolve(__dirname, "screenshots/recurring-expenses");
async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  assertDev();
  ids.cl = await createCompany(`${tag} Chile`, "CL", "CLP");
  ids.uy = await createCompany(`${tag} Uruguay`, "UY", "UYU");
  member = await createMember(tag, [ids.cl, ids.uy]);
  ids.supplier = (
    await ok<{ id: string }>(
      admin().from("suppliers").insert({ company_id: ids.cl, name: `${tag} Estudio Contable` }).select("id").single(),
      "supplier",
    )
  ).id;
  const doc = await member.client
    .rpc("create_cost_document", {
      p_company_id: ids.cl,
      p_supplier_id: ids.supplier,
      p_project_id: null,
      p_classification: "general",
      p_document_date: "2026-09-29",
      p_currency: "CLP",
      p_tax_amount: 57000,
      p_lines: [{ description: `${tag} honorarios septiembre`, amount: 300000 }],
    })
    .select()
    .single<{ id: string }>();
  if (doc.error || !doc.data) throw new Error(JSON.stringify(doc.error));
  ids.invoice = doc.data.id;
});

test.afterAll(async () => {
  const failures = [...(await deleteCompanies([ids.cl, ids.uy].filter(Boolean))), ...(await deleteUser(member?.userId))];
  expect(failures).toEqual([]);
});

test("Chile: create, confirm without invoice, link an invoice, and see it once in the monthly result", async ({ page, context }) => {
  await signIn(context, member);
  const base = `/companies/${ids.cl}/recurring-expenses`;

  // The menu entry.
  await page.goto(`/companies/${ids.cl}`);
  await expect(page.getByRole("link", { name: "Gastos recurrentes" })).toBeVisible();

  // Create the template: CLP is fixed, never asked.
  await page.goto(`${base}/expenses/new`);
  await expect(page.getByText("Chile · CLP")).toBeVisible();
  await page.getByLabel("Descripción").fill(`${tag} Contador`);
  await page.getByLabel("Categoría", { exact: true }).selectOption("Otra…");
  await expect(page.getByLabel("Otra categoría")).toBeVisible();
  await page.getByLabel("Categoría", { exact: true }).selectOption("Contabilidad");
  await expect(page.getByLabel("Otra categoría")).toHaveCount(0);
  await page.getByLabel("Proveedor").selectOption({ label: `${tag} Estudio Contable` });
  await page.getByLabel("Monto esperado").fill("280000");
  await page.getByLabel("Fecha de inicio").fill("2026-01-01");
  await shot(page, "01-nuevo-gasto");
  await page.getByRole("button", { name: "Crear gasto recurrente" }).click();
  await expect(page).toHaveURL(/expenses\?creado=1/);
  await expect(page.getByText(`${tag} Contador`)).toBeVisible();
  await shot(page, "02-lista-gastos");

  // August: confirm without invoice at 275.000.
  await page.goto(`${base}?period=2026-08`);
  const row = page.getByRole("row", { name: new RegExp(`${tag} Contador`) });
  await expect(row.getByText("Estimado")).toBeVisible();
  await expect(row.getByText("provisorio")).toBeVisible();
  await row.getByRole("button", { name: "Confirmar" }).click();
  await row.getByLabel("Monto real (neto)").fill("275000");
  await row.getByRole("button", { name: "Guardar" }).click();
  await expect(row.getByText("Confirmado sin factura")).toBeVisible();
  await expect(row.getByText("provisorio")).toHaveCount(0);
  await shot(page, "03-mes-confirmado");

  // September: the supplier's only invoice that month was linked when the
  // expense was saved. Unlink it, then link it again from the suggestions.
  await page.goto(`${base}?period=2026-09`);
  const september = page.getByRole("row", { name: new RegExp(`${tag} Contador`) });
  await expect(september.getByText("Con factura")).toBeVisible();
  await september.getByRole("button", { name: "Desvincular" }).click();
  await expect(september.getByText("Estimado")).toBeVisible();
  await september.getByRole("link", { name: "Vincular factura" }).click();
  await expect(page.getByText("Mismo proveedor")).toBeVisible();
  await shot(page, "04-candidatas");
  await page.getByRole("button", { name: "Vincular" }).first().click();
  await expect(page.getByRole("button", { name: "Desvincular" })).toBeVisible();
  await page.goto(`${base}?period=2026-09`);
  await expect(september.getByText("Con factura")).toBeVisible();
  await shot(page, "05-mes-con-factura");

  // The monthly result: 300.000 once, as a recurring expense, not as a loose document.
  await page.goto(`/companies/${ids.cl}/reports/monthly-result?period=2026-09`);
  const recurringRow = page.getByRole("link", { name: "Gastos recurrentes" }).last();
  await expect(recurringRow).toBeVisible();
  await expect(page.getByText("300.000").first()).toBeVisible();
  await shot(page, "06-resultado-mensual");
  await recurringRow.click();
  await expect(page).toHaveURL(/monthly-result\/recurring-expenses/);
  await expect(page.getByText("Factura", { exact: true })).toBeVisible();
  await shot(page, "07-drilldown");

  // The dashboard's waterfall shows the part.
  await page.goto(`/companies/${ids.cl}?period=2026-09`);
  await expect(page.getByRole("link", { name: "incl. gastos recurrentes" })).toBeVisible();
  await shot(page, "08-dashboard");

  // The costs list marks the invoice.
  await page.goto(`/companies/${ids.cl}/costs?from=2026-09-01&to=2026-10-01`);
  await expect(page.getByText("Vinculada a gasto recurrente")).toBeVisible();
});

test("Uruguay: the currency is asked (USD or UYU)", async ({ page, context }) => {
  await signIn(context, member);
  await page.goto(`/companies/${ids.uy}/recurring-expenses/expenses/new`);
  const currency = page.getByLabel("Moneda");
  await expect(currency).toBeVisible();
  await expect(currency.locator("option")).toHaveText(["Elegí moneda", "USD", "UYU"]);
  await shot(page, "09-uruguay-moneda");
});
