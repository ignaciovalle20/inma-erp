# Deploy a prod — gastos recurrentes operativos y Next 16.5.3 (2026-12-22)

- **Prod:** `jxkfpkgyvjiyufmfxsfp`. La CLI **no se re-enlazó**: siguió linkeada a DEV (`sczgankronafrxybpvnh`) todo el tiempo. Los comandos usaron el ref de prod explícito (`--project-ref` o `--remote=<ref>`, su reemplazo en la CLI v3).
- **Código:** `main` = `284ab9c` (merge de `dev` `ee8ec39`). Vercel producción: **Ready** 16:48:33 UTC (`https://vercel.com/nachovalle20-8464s-projects/inma-erp/AG2qWgRDyrQMMRfCoeLKrVs3ehsh`), sirviendo Next **16.5.3**.
- **Resultado:** 2 migraciones aplicadas y **ningún monto cambió**. No hizo falta restaurar.
- **Falta:** abrir las pantallas con sesión iniciada en prod (sección 5).

## 1. Qué se desplegó

| Commit | Qué es |
|---|---|
| `6afcd1a` / `96b7ae1` | Módulo Gastos recurrentes operativos |
| `37c1b74` / `80ca7a5` | Next y eslint-config-next 16.4.3 → 16.5.3 (avisos de seguridad) |
| `235e485` | Facturas vinculadas al guardar el gasto; categoría como lista |
| `ee8ec39` | Solo un test: el e2e del menú esperaba la lista sin "Gastos recurrentes". Se agregó durante este deploy; no toca la app |

| Migración | Qué hace |
|---|---|
| `20261219010000_recurring_expenses` | Tablas `recurring_expenses` y `recurring_expense_periods` (RLS por empresa), generación de períodos, vínculo con facturas y guardas contra el doble conteo |
| `20261221010000_recurring_expense_auto_link_on_save` | Vincula las facturas sin ambigüedad al guardar un gasto con proveedor |

Aplicadas entre 16:46:00 y 16:46:08 UTC, sin error. Prod pasó de 101 a **103** (= dev).

## 2. Tests en dev

| Chequeo | Resultado |
|---|---|
| `npm ci`, `tsc --noEmit`, `eslint`, `npm run build` | Sin errores; el build no muestra el aviso de seguridad de Next |
| `vitest` | 873 de 873 |
| Integración de gastos recurrentes (contra dev) | 8 de 8 |
| Resto de la integración | Todo pasa (`accounting.golden`, 25 de 25, en un segundo intento: el primero se cortó por la red). `qaFase2b` (9) se omite |
| e2e de gastos recurrentes, Chile y Uruguay | Pasan: crear (CL sin pregunta de moneda; UY con USD/UYU), Confirmar, Anular, Reabrir, vincular y desvincular |
| Doble conteo en Resultado mensual | Factura vinculada: 3.000 en "Gastos recurrentes" y 0 en "Documentos de costo". Desvinculada: 3.000 en "Documentos de costo" y 2.800 estimado en "Gastos recurrentes" |
| Humo con los datos reales de dev | 43 pantallas de Chile y Uruguay sin errores de página, consola ni red |
| Preview de Vercel de `dev` | Ready (`235e485` y `ee8ec39`) |

- **Imágenes:** la app no usa `next/image` ni tiene pantallas con fotos; solo SVG propios (marca e ícono), que cargan bien.
- **Login:** se comprobó que la pantalla carga y que sin sesión se redirige a ella. No se escribió una contraseña en el formulario: las pruebas entran con una sesión creada por API.
- **e2e que ya fallaban:** la suite completa (86) tiene 5 tests desactualizados, en `cost-document-delete`, `currency-parity`, `navigation-and-search`, `technician-backing-documents` y `technician-payment-currency`. Fallan **igual, con los mismos valores**, con el código que estaba en prod (`7ff158f`, Next 16.4.3): no son regresiones de este deploy. Conviene actualizarlos.

## 3. Antes de aplicar

- `migration list` contra prod: faltaban exactamente las 2 de arriba, ninguna solo-remota. El dry-run mostró las mismas 2, en orden.
- La única función existente que se reemplaza es `covered_by_cost_pool_id`. Su cuerpo en prod era idéntico al de su última migración (`20261109010000`): no se pisó ningún cambio hecho a mano.

### Respaldo

En `G:\INMA-ERP-dumps\prod-2026-12-22-gastos-recurrentes\` (fuera del repo):

| Ruta | Contenido |
|---|---|
| `antes\tables\*.rows.json` | Las 43 tablas de `public` (8.429 filas), cada una verificada contra su `count(*)`. Las huellas md5 de antes y después de leer son iguales: nadie escribió durante el respaldo. Incluye `mcp_access_tokens` y `user_ai_settings`: **no compartir** |
| `antes\schema.json` | Historial de migraciones (101), 177 funciones, columnas, constraints, índices, triggers, policies, RLS, vistas y permisos |
| `antes\fingerprint.json`, `computed.json` | Huella md5 por tabla y columnas calculadas de cada costo |
| `despues\` | Lo mismo, después de migrar |
| `reportes-antes.json`, `reportes-despues.json` | Resultado mensual y rentabilidad de 2026 |
| `scripts\` | Los scripts usados (solo lectura) |

No es un `pg_dump` (en esta máquina no hay, y pide la contraseña de la base). No incluye los esquemas `auth` ni `storage`.

### Cómo volver atrás

1. **Código:** en Vercel, volver a promover el deploy de producción anterior (`7ff158f`). No conviene confiar en revertir `main` y recompilar: el build con Next 16.4.3 puede cortarse con `SecurityFatalError` (pasó en 1 de 2 intentos hoy).
2. **Base:** migración inversa que quite los triggers, funciones y tablas nuevas y recree `covered_by_cost_pool_id` desde `antes\schema.json`. Las migraciones no modificaron filas existentes, así que no hay datos para recargar.

## 4. Verificación antes y después

Se corrieron **las funciones reales de los reportes de la app** sobre los datos leídos de prod: el código anterior de `main` con los datos de antes, y el nuevo con los datos de después. El método se validó contra dev: 21.903 cifras iguales a las de la app consultando la base.

| Qué | Resultado |
|---|---|
| Huella md5 de las 43 tablas | **Idénticas** (incluidas las 4 pedidas, abajo) |
| Resultado mensual por empresa y mes de 2026 (ventas, costos directos y generales, resultado) | **Idéntico** |
| Rentabilidad por cliente, proyecto y área, cada mes de 2026 | **Idéntica** |
| Parte de cada costo asignada a servicios, técnicos o pool de licencias (1.700 costos) | **Idéntica** |
| Funciones, triggers, policies y permisos existentes | Sin cambios, salvo `covered_by_cost_pool_id`. Lo nuevo es igual a dev |

Los costos por empresa y mes están dentro del resultado mensual (directos y generales).

| Tabla | Filas | md5 (antes = después) |
|---|---:|---|
| `cost_documents` | 1.700 | `1c2a3e1e7b8a763ac4cd0c5131d36f22` |
| `cost_lines` | 1.700 | `451277424aaa58fb977b19d8525ffe14` |
| `cost_allocations` | 14 | `e10bdba58f81dbc382bb521c454f994e` |
| `cost_service_allocations` | 20 | `920b2cf511c4803b5d34c83e068b4697` |

**Diferencias encontradas:** ninguna en montos. Solo aparecen las 2 tablas nuevas, vacías, y los campos nuevos de gastos recurrentes, todos en 0.

## 5. Humo en prod

- `/login` y el ícono responden 200. Inicio, empresas, consolidado y, en las dos empresas, dashboard, resultado mensual, gastos recurrentes y costos redirigen a `/login` (307) sin error.
- **No verificado:** esas pantallas con sesión iniciada. No hay una sesión de prod disponible y las contraseñas no pasan por el chat. Para cerrarlo, entrar y abrir el dashboard, Resultado mensual y **Gestión → Gastos recurrentes** (tiene que aparecer vacía). Ninguna debería mostrar "Datos incompletos".

## 6. Pendientes

1. Abrir las tres pantallas de la sección 5 con sesión.
2. Cargar los gastos recurrentes en prod: los de dev no se copiaron. Al guardarlos con su proveedor se vinculan solas las facturas que no dejan dudas; desde ahí los meses sin factura suman su monto estimado a costos generales.
3. Actualizar los 5 e2e desactualizados.
4. Borrar el respaldo cuando ya no haga falta (tiene datos sensibles).
