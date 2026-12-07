# Cotizaciones: monto propio y asignación a cotización o trabajo completo (2026-12-06)

Rama `fix/cotizaciones-monto-y-asignacion` → PR contra `dev`. Migración `20261206010000_project_quotes_amount_and_job_allocation.sql` (aplicada solo en **dev**, `inma-erp-dev`).

## Qué cambió

### 1. El monto de la cotización original ya no se pierde
- **Backfill:** en cada trabajo, la cotización original (la primera real, por `created_at, id`) que no tenía monto toma `projects.quoted_amount`.
- **`create_project_with_quote`** guarda el monto también en la fila de `project_quotes` que crea.
- **Trigger `project_quotes_sync_project_quoted_amount`** (insert / update de `quoted_amount`, `placeholder`, `project_id` / delete): un trabajo con al menos una cotización real tiene `projects.quoted_amount` = suma de los montos no nulos de sus cotizaciones reales (null si ninguna tiene). Sin cotizaciones reales no se toca. Así la lista de trabajos, los informes (`lib/reporting.ts`) y el asistente leen la misma cifra que la ficha, sin cambiar su código.
- **Trigger `project_quotes_inherit_job_amount`** (agregado a lo pedido): un trabajo creado sin cotización con monto a mano, al que se le agrega su **primera** cotización **sin** monto, se lo pasa a esa cotización. Sin esto, el trigger anterior dejaba el trabajo en null (se perdía el monto).
- **Vista `project_quote_billing_summary`:** cada cotización usa su propio monto; solo la placeholder de un trabajo **sin** cotizaciones reales toma `projects.quoted_amount`. Mismas columnas, mismo orden.
- `suggest_sales_allocations` ya no existe en SQL (se eliminó en 20261017010000); la sugerencia vive en `lib/allocationSuggestionsLoader.ts` y lee `quoted_amount` de la vista por cotización: sigue igual (la placeholder de un trabajo con cotizaciones no tiene monto y no se sugiere). `quotedTotal` / `projectBillingTotals` siguen sumando las cotizaciones con monto.

### 2. Lo facturado se puede asignar a una cotización o al trabajo completo
- **`project_job_quote_id(p_project_id)`:** devuelve o crea la placeholder del trabajo (`S/C-…`), "Trabajo completo (sin separar por cotización)". `project_default_quote_id` ahora la usa (mismo resultado que antes).
- **`create_manual_sale_without_invoice(…, p_project_quote_id uuid default null)`:** se borró la firma de 6 argumentos (con las dos, una llamada con 6 nombres sería ambigua). Con cotización: valida que sea del trabajo y mueve la asignación ahí. Con null y cotizaciones reales: al trabajo completo. Sin cotizaciones reales: igual que antes. Grants como los demás RPC.
- **`project_quotes_take_over_placeholder`:** solo mueve lo de la placeholder cuando la cotización insertada es la **primera** real del trabajo.

### Pantallas
- **Ficha del trabajo → Facturado vs. cotizado:** "Editar" en la columna Cotizado de cada cotización (form inline, `updateProjectQuoteAmount`). Cada factura de "Facturas:" abre `/sales/{id}/allocations?volver=…` para reasignarla. "Facturado al trabajo sin cotización" → "Facturado al trabajo completo" cuando el trabajo tiene cotizaciones.
- **Editar trabajo:** con cotizaciones reales, el monto cotizado es solo lectura ("Suma de las cotizaciones, se edita en la ficha.") y no se envía en el update (la acción lo verifica en el servidor). Sin cotizaciones, igual que hoy.
- **Registrar venta sin factura:** select "Asignar a" con cada `COT nnnn` + "Trabajo completo (sin separar por cotización)"; con una sola cotización viene elegida; sin cotizaciones no aparece.
- **Ventas → Asignar:** siempre se ofrece "Trabajo completo (sin separar por cotización)" por trabajo; si la placeholder no existe todavía se ofrece el trabajo (`type: "project"`) y se crea al guardar con `project_job_quote_id`.

## Verificación
- `tsc --noEmit`, `eslint`, `vitest run`: 71 archivos, 863 tests en verde. Nuevos: `projectBillingTotals.test.ts` y casos en `projectSummary.test.ts` (3 cotizaciones con monto + placeholder), `projectCurrency.test.ts` (updateProject con y sin cotizaciones).
- `test:integration` contra dev: 26 archivos, 224 tests en verde (1 archivo omitido, como antes). Nuevo `quoteAmountsAndJobAllocation.integration.test.ts` reproduce: original 48.600 + 1782 (49.900) + 1789 (36.300) → Total cotizado y `projects.quoted_amount` = 134.800; editar un monto mueve el del trabajo; venta manual a una cotización puntual; otra a "Trabajo completo"; cotización de otro trabajo rechazada; reasignación con `set_sales_allocations` (a otra cotización y al trabajo completo); una cotización nueva no mueve lo del trabajo completo; trabajo sin cotización: la primera se lleva lo facturado y hereda el monto.
- e2e (`npm run build` + `playwright test e2e/quote-amounts-and-job-allocation.spec.ts`, 4/4): ficha, edición del monto, Editar trabajo solo lectura, venta manual con "Asignar a", link de factura a Asignar.
- Dev después de la migración: `updated_at` de `projects` y `project_quotes` sin cambios (triggers `set_updated_at` apagados durante el backfill), `sales_allocations` idénticas, 31 cotizaciones originales tomaron el monto del trabajo; las 7 funciones en dev = cuerpos del archivo (md5 sin CR).

## Deploy a prod (2026-12-07)

- Antes: prod tenía las 100 migraciones del repo, menos la `20261206010000`. Los cuerpos de `project_default_quote_id`, `project_quotes_take_over_placeholder`, `create_project_with_quote` (13 args) y `create_manual_sale_without_invoice` (6 args) eran iguales a los del repo (md5 sin CR), y la vista tenía 11 columnas.
- Respaldo (filas como jsonb text) de `projects`, `project_quotes` y `sales_allocations`, más la huella de las 43 tablas (count + md5 + max(updated_at)), en `G:\INMA-ERP-backups\prod-2026-12-07-cotizaciones\`.
- `db push --remote=jxkfpkgyvjiyufmfxsfp`: 19:01:48–55 UTC. Las 7 funciones en prod son iguales al archivo.
- Después: de las 43 tablas solo cambiaron `projects` y `project_quotes`, y solo en `quoted_amount` (ninguna otra columna; ningún `updated_at` tocado).
  - 33 cotizaciones originales tomaron el monto de su trabajo.
  - 3 trabajos cambiaron de monto:

    | Trabajo | Antes | Después |
    |---|---|---|
    | Sensor y perfil acero porton Tomas | 171.100 | 257.300 |
    | Cambio de Rack | 449.800 | 929.300 |
    | Soporte TREI NOV | — | 370.000 (su única cotización, 1798; Total cotizado ya mostraba 370.000) |

  - `sales_allocations` no cambió.
- Código: `main` `a90e7ca` (merge `--no-ff` de dev `6d453d9`). Vercel: deploy terminado a las 19:03:46 UTC.

**Pendiente del usuario:** en prod, "Sensor y perfil acero porton Tomas" tenía 171.100 (modificado el 03-12), que es justo 48.600 + 49.900 + 36.300 + 36.300. La cotización 1788 tomó ese monto y el total quedó en 257.300. Corregir el monto de la 1788 desde la ficha (Facturado vs. cotizado → 1788 → Editar); el total del trabajo se recalcula solo.

## Pasos en prod después del deploy

1. **Antes del push**, ver qué trabajos cambian de monto (los que ya tienen alguna cotización con monto propio; el resto queda igual):

   ```sql
   with r as (
     select q.*, row_number() over (partition by q.project_id order by q.created_at, q.id) rn
     from project_quotes q where not q.placeholder
   )
   select p.name, p.quoted_amount as antes,
          sum(r.quoted_amount) + case when bool_or(r.rn = 1 and r.quoted_amount is null) then coalesce(p.quoted_amount, 0) else 0 end as despues,
          string_agg(r.quote_number || '=' || coalesce(r.quoted_amount::text, '—'), ', ' order by r.created_at) as cotizaciones
   from projects p join r on r.project_id = p.id
   group by p.id
   having count(r.quoted_amount) > 0
   order by p.name;
   ```

   En dev (copia de prod del 01-12) son dos:
   - **Cambio de Rack:** 1757 toma 449.800 (el monto del trabajo no se tocó desde que se creó, antes de las otras dos) → total 449.800 + 355.800 + 123.700 = **929.300**.
   - **Sensor y perfil acero porton Tomas:** 1788 toma 134.800 → total **221.000**. Pero 134.800 = 48.600 + 49.900 + 36.300 exacto y las tres cotizaciones se cargaron en el mismo minuto que el trabajo: es probable que 134.800 ya fuera el total cargado a mano. Si es así, en la ficha → Facturado vs. cotizado → 1788 → **Editar** y poner **48.600** (queda 134.800).
   Revisar cualquier otro trabajo que aparezca en prod con el mismo criterio: si "antes" ya era la suma de todas, corregir la original desde la ficha.

2. **Ventas asignadas a la primera cotización** en trabajos con más de una cotización (incluye las ventas manuales, que hasta ahora iban todas a la primera). Reasignar desde la ficha (tocar la factura en "Facturas:") o Ventas → Asignar, a la cotización que corresponda o a "Trabajo completo":

   ```sql
   select p.name, sd.document_type, sd.document_number, sd.document_date, a.amount, q.quote_number, a.status
   from sales_documents sd
   join sales_allocations a on a.sales_document_id = sd.id
   join project_quotes q on q.id = a.project_quote_id
   join projects p on p.id = q.project_id
   where (select count(*) from project_quotes q2 where q2.project_id = p.id and not q2.placeholder) > 1
   order by p.name, sd.document_date;
   ```

   En dev no hay ventas manuales en esos trabajos; sí facturas de "Cambio de Rack" (2538, 2682, sugeridas) y de "Instalacion casa Jose…" (2561, 2627 sugeridas; 2717, 2718, 2719 confirmadas), todas en la primera cotización.

3. Después del deploy, en la ficha del trabajo con las cotizaciones 1788 / 1782 / 1789: las tres con monto, Total cotizado = la suma, y en la lista de trabajos y en Rentabilidad el mismo número.
