# Fix: servicios recurrentes anticipados con el período corrido un mes

Fecha: 2026-11-30 / 2026-12-01 · Rama `dev` · Aplicado en **inma-erp-dev** solamente. En prod se hicieron solo SELECT.

## 1. Causa raíz

No era un problema de fechas ni de zona horaria. La regla de anticipado/vencido del generador era correcta. El corrimiento salía de **cambiar la modalidad de un servicio que ya tenía ciclos**.

1. Los servicios Microsoft TREI, SIMTA y TOTAL GP se crearon como **vencido** (así figuran en la copia de prod que hay en dev, del 17/10). Los ciclos se generaron con esa regla: el ciclo que vence en el mes M lleva `period = M-1`.
2. En prod los pasaron a **anticipado**: TREI el 26/10, SIMTA el 04/11 y TOTAL GP el 08/11 (`recurring_services.updated_at`). EBCO QUILLOTA se creó el 19/10 como vencido y se cambió a anticipado entre el 08/11 y el 25/11.
3. Al guardar el cambio, `updateRecurringService` re-sincroniza los ciclos:
   [web/src/app/companies/[id]/recurring-services/services/[recurringServiceId]/edit/actions.ts:261-267](../web/src/app/companies/[id]/recurring-services/services/[recurringServiceId]/edit/actions.ts) llama a `syncRecurringServiceCycles` → `generate_recurring_service_occurrences_since_start`. Eso **solo crea lo que falta y nunca toca lo existente**.
4. El generador ([supabase/migrations/20261020020000_recurring_annual_anniversary_cycles.sql:79-84](../supabase/migrations/20261020020000_recurring_annual_anniversary_cycles.sql) y `:150`) usaba como clave de idempotencia el **período derivado de la modalidad**: `on conflict (recurring_service_id, period) do nothing`. Con la modalidad nueva, cada mes de la historia da un período que ya existía (el ciclo del mes siguiente lo tenía), salvo el mes en curso, cuyo período M era nuevo.

Resultado en prod:
- **toda la historia** quedó con la etiqueta de la regla vieja (vence en M, período M-1);
- **noviembre quedó con dos ciclos** para el mismo servicio: el viejo (período oct, vence 05/11) y el nuevo (período nov, vence 05/11). En la pantalla de pendientes aparecían dos "Facturar", y el matching con Nubox los marcaba "revisar vínculo (múltiple)".

Causas típicas revisadas, una por una:

| | Causa | ¿Aplica? |
|---|---|---|
| a | `new Date('YYYY-MM-DD')` (UTC) mostrado en hora local | No. `formatPeriod`, `formatDueDate`, `boardMonthOf` y `periodEnd` parten el string o usan `Date.UTC`. `DatePicker` arma la fecha local con `new Date(y, m-1, d)`. |
| b | `getMonth()` 0-based con +1 de más o de menos | No. `shiftMonth` usaba `getUTCMonth()+1` bien. `MonthlyChart` usa `getUTCMonth`. |
| c | Anticipado/vencido invertido | No en el generador: anticipado = mes M, vencido = M-1 (líneas 79-84). Sí "de hecho" en los datos, por el cambio de modalidad. |
| d | Cron en el último día del mes o en UTC | No. Vercel corre `0 6 1 * *` (06:00 UTC del día 1, que son las 03:00 en CL/UY) y el RPC usa `current_date` (UTC), que ese día es el día 1. Los recálculos desde la app usan la fecha local de la empresa (`todayForCountry`, `company_local_date`). |
| e | Dato bien y vista mal (o al revés) | No. La vista muestra lo que hay guardado. El dato estaba mal porque la clave quedó vieja. |
| f | Carga inicial a mano con otro criterio | No. Los ciclos los generó el propio generador (`created_at` coincide con las corridas de `since_start` del 05/10 y del 19/10), pero con la modalidad que tenía el servicio en ese momento. |

## 2. Corrección (dev)

### Migraciones (las dos aplicadas en inma-erp-dev, en orden)

- `supabase/migrations/20261130020000_recurring_billing_month_and_period_recalc.sql`
  - `recurring_service_period_for_month(periodicity, mode, start, end, month)`: la regla en **un solo lugar** de SQL (pura, `immutable`). El generador la usa.
  - Columna nueva `recurring_service_occurrences.billing_month`: el mes para el que se generó el ciclo (el mes en que hay que facturarlo o cobrarlo). El generador ahora **saltea un mes que el servicio ya tiene**, sea cual sea el período de ese ciclo. Un cambio de modalidad ya no puede crear ciclos. Se mantiene `unique (recurring_service_id, period)` y `on conflict do nothing`.
  - Backfill: el mes de `invoice_due_date`. En prod no hay ciclos sin vencimiento: 0 de 156, verificado el 30/11.
  - `apply_recurring_service_period_recalc(...)`: la acción "Recalcular período". Es `security definer`, verifica la membresía y vuelve a chequear cada paso contra la regla. Todo va en una sola transacción.
- `supabase/migrations/20261130030000_recurring_billing_month_annual_and_relabel_collected.sql`
  - En los **anuales**, `billing_month` sale del período (regla inversa, `recurring_service_billing_month_for_period`) y no del vencimiento. El motivo: en prod, 17 ciclos de hostings anuales vencidos conservan el vencimiento de la regla anterior al aniversario (antes de 20261020020000). Con el backfill por vencimiento aparecían como falsos "resolver a mano". En los anuales el período no depende de la modalidad, así que no hay nada que corregir ahí.
  - El RPC suma `p_include_collected` (por defecto `false`). Con `true` re-etiqueta también los cobrados: **solo cambia `period`**; estado, fechas, factura, asignaciones, partes de pool y `billing_month` quedan igual. Los anulados nunca se mueven.

### Código

- **Nuevo** `web/src/lib/recurringPeriods.ts`: helper puro de períodos, sin `Date`. Trabaja con `"YYYY-MM"` y `"YYYY-MM-DD"` como enteros.
  - `periodForBillingMonth` es el espejo de la función SQL; `billingMonthForPeriod` es la inversa.
  - Aritmética: `addMonths`, `daysInMonth`, `lastDayOf`, `addYearsToDate` (29/02 → 28/02, como Postgres) y `dayBefore`.
  - `planPeriodRecalculation(service, cycles, { includeCollected })` arma la vista previa.
  - `poolsToResplit` dice qué pools MS hay que volver a repartir y cuáles no hay que tocar.
- `web/src/lib/recurringServicePending.ts`:
  - `shiftMonth` y `periodEnd` delegan en el helper.
  - `boardMonthOf` usa `billing_month` cuando el ciclo no tiene vencimiento.
- `web/src/lib/dal.ts`: `billing_month` en `RecurringServiceOccurrenceRow` y en la consulta de ciclos.
- **Nuevo** `web/src/lib/recurringPeriodRecalc.ts`: carga los ciclos de un servicio con sus facturas y sus partes de pool, más los pools MS de la empresa, y arma los dos planes (sin y con cobrados).
- **Nuevo** `.../services/[recurringServiceId]/recalc-actions.ts`: server action `applyPeriodRecalc`. Recalcula el plan en el servidor, exige que coincida con la vista previa que vio el usuario y llama al RPC.
- **Nuevo** `.../services/[recurringServiceId]/period-recalc.tsx`, en la ficha del servicio (`page.tsx`): la sección "Recalcular período", con:
  - la vista previa;
  - la casilla "Incluir los N cobrados (solo etiqueta)";
  - la lista de pools a volver a repartir, con links, y la de pools que no hay que tocar;
  - la confirmación.

Sin cambios en `clients` ni en `projects`.

El matching con Nubox (`match_recurring_service_occurrences_to_invoices`) **no cambia**: empareja por el mes de `invoice_due_date`, que es el mes en que se genera el ciclo y es correcto en las dos modalidades. Una vez borrado el duplicado deja de dar "múltiple". La UI de pendientes (tablero, Deuda, historial) agrupa por vencimiento y muestra `formatPeriod(period)`. Con el período recalculado, muestra el correcto.

### Tests

- **Nuevo** `web/src/lib/__tests__/recurringPeriods.test.ts` (24 tests):
  - la tabla de casos esperados;
  - antes del inicio y después del fin;
  - día 31, febrero, 29/02 y años bisiestos;
  - cruce de año y anuales anticipado/vencido;
  - que la inversa es inversa;
  - el planificador con los casos reales de prod (SIMTA, TREI con pool, EBCO, anulado, regla sin ciclo);
  - "incluir cobrados" y los pools a volver a repartir o a no tocar.
- **Nuevo** `web/src/lib/__tests__/integration/recurringPeriodsAdvance.integration.test.ts` (11 tests, contra dev):
  - el generador real de 2026-09 a 2027-01 para cada caso de la tabla, regenerado dos veces;
  - **cambio de vencido a anticipado** con la action real de edición: `ciclos=0` y los mismos ids. **Este test falló antes del fix** con `two cycles due in 2026-11 for switch` y pasa después;
  - **cambio de anticipado a vencido**: `ciclos=0` y los mismos ids. El mes siguiente no genera nada, porque factura el mes ya facturado por adelantado, y el siguiente sí genera;
  - "Recalcular período" sobre el estado de prod: el cobrado bloqueado, el duplicado borrado y la vista previa vieja rechazada;
  - el RPC rechaza mover un cobrado sin la opción; con "incluir cobrados" solo cambia `period` (se comparan las demás columnas antes y después);
  - el anual con vencimiento viejo no aparece en la vista previa;
  - paridad SQL = TS de las dos funciones en 22 servicios × 40 meses.

Resultados: ver el final de §3.

## 3. Verificación en dev

Generador corrido de 2026-09 a 2027-01, dos veces, sobre servicios de prueba (empresa descartable, borrada al final):

| modalidad | frecuencia | inicio | fin | generado en | esperado | obtenido | ciclos | fuera de vigencia | 2ª corrida crea |
|---|---|---|---|---|---|---|---|---|---|
| anticipado | mensual | 2026-09-01 | | 2026-11 | 2026-11 | 2026-11 ✅ | 5 | 0 | 0 |
| anticipado | mensual | 2026-09-15 | | 2026-12 | 2026-12 | 2026-12 ✅ | 5 | 0 | 0 |
| anticipado | mensual | 2026-12-01 | | 2027-01 | 2027-01 | 2027-01 ✅ | 2 | 0 | 0 |
| vencido | mensual | 2026-09-01 | | 2026-11 | 2026-10 | 2026-10 ✅ | 4 | 0 | 0 |
| vencido | mensual | 2026-09-01 | | 2027-01 | 2026-12 | 2026-12 ✅ | 4 | 0 | 0 |
| anticipado | anual | 2026-10-01 | | 2026-10 | 2026-10 | 2026-10 ✅ | 1 | 0 | 0 |
| anticipado | mensual | 2026-09-01 | 2026-11-30 | 2026-12 | (ninguno) | (ninguno) ✅ | 3 | 0 | 0 |
| anticipado | mensual | 2026-12-01 | | 2026-11 | (ninguno) | (ninguno) ✅ | 2 | 0 | 0 |

- La segunda corrida no creó nada y no rompió `unique(recurring_service_id, period)`. No hay ciclos antes del inicio ni después del fin.
- Convención anual: el período de un anual es el mes del aniversario (`2026-10-01`), como ya estaba.

### Las dos migraciones en orden: no quedan anuales mal

Dev **no es una copia limpia**: la primera migración se aplicó el 30/11 y la segunda el 01/12, en ese orden, que es el mismo en que van a prod. No pude regenerar dev desde cero (`db reset` necesita tu aprobación). Lo verifiqué de dos maneras:

1. **En dev**: recalculé desde cero, sobre los 120 ciclos, el `billing_month` que dejan las dos migraciones en orden (paso 1: mes del vencimiento; paso 2: los anuales, por la regla inversa) y lo comparé con lo guardado.

   | frecuencia | modalidad | ciclos | `billing_month` distinto de las 2 migraciones en orden | anuales que corrigió la 2ª | período fuera de la regla |
   |---|---|---|---|---|---|
   | anual | vencido | 6 | 0 | 3 | 0 |
   | mensual | anticipado | 20 | 0 | 0 | 0 |
   | mensual | vencido | 94 | 0 | 0 | 2 |

   Vista previa de "Recalcular período" sobre **todos** los servicios de dev:

   | Servicio | Modo | Vence | Período | Estado | Acción |
   |---|---|---|---|---|---|
   | Servidor VCB | vencido | 2026-09-05 | 2026-08 | pendiente | resolver a mano |
   | Servidor VCB | vencido | 2026-10-05 | 2026-09 | pendiente | resolver a mano |

   **0 anuales.** Los 2 de Servidor VCB son ciclos posteriores a su fecha de fin (31/07). Es un dato viejo de dev, que no existe en prod, y está bien marcado.
2. **Sobre los datos de prod** (SELECT + el mismo planificador de la app, simulando los dos backfills en orden): 41 filas, todas de SIMTA, TOTAL GP, TREI y EBCO; **0 anuales**. Con solo el primer backfill aparecían 17 anuales de hosting falsos; la segunda migración los elimina.

### Resultado de las suites (01/12, con las dos migraciones en dev)

- Unit (`npx vitest run`): **70 archivos, 857 tests en verde**.
- Integración completa contra dev (`npm run test:integration`): **215 tests en verde**, 0 fallidos y 9 omitidos (`qaFase2b`, que es opcional: `skipIf(!RUN)`).
  - El archivo `boletaAmounts` figuró como fallido por un corte de red (`ECONNRESET`) en su limpieza final, no en un test. Al reintentarlo pasó 6/6. Borré de dev la empresa de prueba que había quedado.
  - `recurringPeriodsAdvance`: 11/11, incluido el cambio de modalidad en las dos direcciones.
- `npx tsc --noEmit`, `npx eslint` y `npm run build`: sin errores.

## 4. Ocurrencias afectadas en PROD (solo SELECT, 30/11 y 01/12)

Son **41 ciclos de 4 servicios**: 37 con el período de la regla vieja y 4 que comparten mes de noviembre. Ningún vencido está mal. Ningún anual está mal.

"Correcto" es el período que corresponde al mes en que vence el ciclo, con la modalidad actual (anticipado). Tienen factura todos los que muestran un número de documento.

### 4.1 Los que la acción corrige sin la casilla de cobrados (9)

| Cliente | Servicio | Vence | Período actual | Correcto | Estado | Factura | Acción |
|---|---|---|---|---|---|---|---|
| SIMTA INGENIERIA SPA | Microsoft SIMTA | 2026-10-05 | 2026-09 | 2026-10 | facturado | 2730 | se recalcula |
| SIMTA INGENIERIA SPA | Microsoft SIMTA | 2026-11-05 | 2026-10 | 2026-11 | facturado | 2731 | se recalcula |
| SIMTA INGENIERIA SPA | Microsoft SIMTA | 2026-11-05 | 2026-11 | — | pendiente | — | se elimina (duplicado) |
| Activo gerenciamiento inmobiliaria | Microsoft TOTAL GP | 2026-10-05 | 2026-09 | 2026-10 | facturado | 2736 | se recalcula |
| Activo gerenciamiento inmobiliaria | Microsoft TOTAL GP | 2026-11-05 | 2026-10 | 2026-11 | pendiente | — | se recalcula |
| Activo gerenciamiento inmobiliaria | Microsoft TOTAL GP | 2026-11-05 | 2026-11 | — | pendiente | — | se elimina (duplicado) |
| Trei Inmobiliaria SPA | Microsoft TREI | 2026-10-05 | 2026-09 | 2026-10 | facturado | 2724 | se recalcula |
| Trei Inmobiliaria SPA | Microsoft TREI | 2026-11-05 | 2026-10 | 2026-11 | pendiente | — | se recalcula |
| Trei Inmobiliaria SPA | Microsoft TREI | 2026-11-05 | 2026-11 | — | pendiente | — | se elimina (duplicado); su parte del pool de nov (455.663) pasa al ciclo que queda |

### 4.2 ⚠️ Requieren más cuidado: cobrados o con documento de venta (32)

**Cobrados (29): se corrigen solo si marcás "Incluir cobrados" (solo etiqueta).** Todos tienen factura y vencen el día 5 de cada mes. En todos, el período correcto es el mes del vencimiento.

| Cliente | Servicio | Vencen | Período actual → correcto | Facturas |
|---|---|---|---|---|
| SIMTA INGENIERIA SPA | Microsoft SIMTA | 2026-01-05 … 2026-09-05 (9) | 2025-12 … 2026-08 → 2026-01 … 2026-09 | 2536, 2563, 2577, 2598, 2612, 2623, 2641, 2660, 2685 |
| Activo gerenciamiento inmobiliaria | Microsoft TOTAL GP | 2026-01-05 … 2026-09-05 (9) | 2025-12 … 2026-08 → 2026-01 … 2026-09 | 2533, 2556, 2574, 2590, 2603, 2617, 2639, 2683, 2684 |
| Trei Inmobiliaria SPA | Microsoft TREI | 2026-01-05 … 2026-09-05 (9) | 2025-12 … 2026-08 → 2026-01 … 2026-09 | 2542, 2567, 2579, 2610, 2631, 2642, 2648, 2667, 2707 |
| EBCO S.A. | EBCO QUILLOTA FER MONCK - Mes vencido | 2026-08-05, 2026-09-05 (2) | ver §4.4 | 2626, 2665 |

**EBCO (3 facturados + sus 2 cobrados): sin corrección.** Ver §4.4: sus períodos ya son los correctos. Desde la migración `20261202010000` no aparece en la vista previa.

### 4.3 Pool de costos MS (Intcomex): reparte por `period`

**Agrupa por `period`, no por `billing_month`.** `recurring_service_cost_pool_shares` toma los ciclos con `o.period = mes del pool` (20261108020000), y `prepare_recurring_service_cost_pool_cycles` genera el mes M (anticipado) o M+1 (vencido) para que exista el ciclo de ese período. No lo cambié: con los períodos corregidos, agrupar por período es lo correcto.

**Noviembre está mal repartido.** El pool CLP de nov (1.036.626, repartido el 04/11 a las 21:08) se repartió cuando solo había dos ciclos con período nov:
- el de Licencias Razo;
- **el duplicado de TREI** (TREI ya estaba en anticipado desde el 26/10).

SIMTA y TOTAL GP todavía eran vencidos. El duplicado de SIMTA se creó 27 minutos después y el de TOTAL GP el 08/11; ninguno de los dos tiene partes. idarwin (vencido) todavía no tenía su ciclo de período nov.

Comparación entre lo repartido y lo que da el mismo reparto (mismos pesos: lo facturado, o si no lo esperado) con los períodos corregidos y sin duplicados, en CLP:

| Cliente | Servicio | Nov repartido | Nov corregido | **Nov diferencia** | Ene–oct repartido | Ene–oct corregido | Ene–oct diferencia |
|---|---|---|---|---|---|---|---|
| VCB CONSTRUCTORA SPA | Licencias Razo | 580.963 | 354.141 | **+226.822** | 2.232.379 | 2.256.008 | −23.629 |
| Trei Inmobiliaria SPA | Microsoft TREI | 455.663 | 277.762 | **+177.901** | 1.670.073 | 1.718.673 | −48.600 |
| SIMTA INGENIERIA SPA | Microsoft SIMTA | 0 | 334.398 | **−334.398** | 2.137.662 | 2.056.821 | +80.841 |
| Activo gerenciamiento inmobiliaria | Microsoft TOTAL GP | 0 | 60.468 | **−60.468** | 399.902 | 408.113 | −8.211 |
| INMOBILIARIA RGR SpA | Microsoft idarwin | 0 | 9.857 | **−9.857** | 70.078 | 70.479 | −401 |

(+ = se le cargó de más, − = de menos). El total de cada mes no cambia: el costo del pool se reconoce entero en su mes. Lo que cambia es **cuánto le toca a cada cliente**, o sea el margen por cliente. Los pools USD de Uruguay (Trimant, grupoAM) no tienen diferencias.

Diferencia absoluta por mes (suma de los |±|): ene 87.140 · feb 0 · mar 16.273 · abr 136.577 · may 18.401 · jun 19.524 · jul 56.948 · ago 37.009 · sep 12.403 · oct 60.291 · **nov 809.446**.

Qué hacer:
- **Noviembre: hay que volver a repartirlo después de "Recalcular período"**, sí o sí. La acción lo avisa con un link al pool. "Volver a repartir" vuelve a preparar los ciclos (crea el de idarwin, que es vencido) y reparte con los períodos ya corregidos. El resultado se va a parecer a la columna "Nov corregido". Puede cambiar un poco si llegan facturas, porque el peso es lo facturado.
- **Octubre**: la acción también lo pide (la cohorte cambia). Diferencias de hasta ±25.000 por cliente.
- **Ene–sep: depende de los cobrados** (punto siguiente).

#### Los 29 cobrados bloqueados y el reparto

Si el pool agrupa por período, los cobrados con la etiqueta vieja siguen en la cohorte equivocada: el pool de mayo se repartió con el ciclo que vence en junio. Como cada servicio tiene un ciclo por período, **cada servicio recibió una parte de cada pool**. El error está en el **peso**, que es lo facturado del mes vecino: son las diferencias ene–oct de la tabla. Por eso implementé la corrección **solo de la etiqueta**:

- casilla **"Incluir los N cobrados"** en "Recalcular período";
- con la casilla marcada, los cobrados aparecen como *Solo etiqueta (cobrado)* y el RPC cambia **solo `period`**. No toca estado, fecha de facturación ni de cobro, factura, asignaciones, partes de pool ni `billing_month` (que ya es el correcto). Está testeado comparando todas las demás columnas antes y después;
- **si no la marcás**: la acción mueve el ciclo de sep a oct pero deja el cobrado de ago en ago, y el servicio queda **sin ciclo con período sep**. La acción lo advierte: "No vuelvas a repartir el de sep 2026", porque el servicio saldría del reparto. El reparto actual de sep queda como está y es correcto en total.

Mi recomendación:
1. Marcá "Incluir cobrados" en SIMTA, TOTAL GP y TREI. La historia queda prolija y la cohorte de cada mes, bien.
2. Volvé a repartir **nov** (obligatorio) y **oct**.
3. Ene–sep: volver a repartirlos es **opcional**. Según la columna ene–oct, mueve como mucho unos 81.000 por cliente sumando todos esos meses (SIMTA), en meses ya cerrados y sin cambiar el total de cada mes. Si no los volvés a repartir, sus números quedan como hoy. Decidilo vos.

### 4.4 EBCO: los dos ciclos de noviembre lado a lado

Servicio "EBCO QUILLOTA FER MONCK - Mes vencido": anticipado, mensual, 49.990 CLP. **Vigencia del 01/07 al 30/11** (fecha de fin puesta el 25/11). No usa pool. Ninguno de sus ciclos tiene partes de pool.

| | Ciclo A (`067356ba`) | Ciclo B (`bc6314d7`) |
|---|---|---|
| Período | **2026-10** | **2026-11** |
| Vence | 2026-11-05 | 2026-11-05 |
| Monto | 49.990 CLP | 49.990 CLP |
| Estado | facturado (01/11), sin cobrar | facturado (25/11), sin cobrar |
| Factura vinculada | **2727** del 01/11/2026 · neto 49.900 · total 59.381 · impaga | **2746** del 25/11/2026 · neto 49.900 · total 59.381 · impaga |
| Asignaciones de venta | 2727 → 49.900, confirmada | 2746 → 49.900, confirmada |
| Partes de pool | 0 | 0 |
| Creado | 23/10 05:39 (como vencido, para nov) | 08/11 12:34 (al pasar a anticipado) |

El resto de la historia de EBCO, para el contexto:

| Período | Vence | Estado | Factura (fecha, asignado) |
|---|---|---|---|
| 2026-07 | 2026-08-05 | cobrado | 2626 (09/06, 49.990 de un neto de 408.900) |
| 2026-08 | 2026-09-05 | cobrado | 2665 (05/08, 49.900) |
| 2026-09 | 2026-10-05 | facturado | 2720 (11/09, 49.900) |
| 2026-10 | 2026-11-05 | facturado | 2727 (01/11, 49.900) |
| 2026-11 | 2026-11-05 | facturado | 2746 (25/11, 49.900) |

**Mi lectura: no hay que borrar ninguno.** EBCO estuvo 5 meses (jul–nov) y tiene 5 ciclos con períodos jul, ago, sep, oct y nov, cada uno con su factura. Eso es exactamente lo que da anticipado. Lo que está corrido es el **vencimiento** de los 4 primeros: se generaron como vencido y vencen un mes después de su período. El ciclo A es octubre, facturado tarde el 01/11, y el B es noviembre. Si borrás cualquiera, una factura queda sin ciclo y falta un mes.

**Decidido el 02/12: EBCO queda afuera, sin correcciones.** Lo revisé otra vez en dev (copia exacta de prod) y no encontré ningún problema: sus 5 períodos son los que da la regla anticipada dentro de su vigencia y tiene 5 períodos de costo. Lo único que lo hacía aparecer en "Recalcular período" era su `billing_month`, que el backfill sacó del vencimiento corrido.

La migración `20261202010000_recurring_ebco_billing_month.sql` iguala el `billing_month` de sus ciclos a su período. No cambia el período, los vencimientos, los estados, las facturas ni `updated_at`. Solo toca ciclos de ese servicio cuyo período sea el que genera la regla; en una base sin esos ciclos no hace nada.

Verificado en dev: los 5 ciclos quedaron iguales al dump salvo `billing_month`, y EBCO ya no aparece en la vista previa. Sus vencimientos siguen un mes después del período: por eso el ciclo de oct aparece en el tablero de noviembre, como hasta ahora.

## Deploy a prod (02/12/2026)

- **Antes**:
  - prod tenía 96 migraciones y faltaban exactamente las 4 de este deploy;
  - el cuerpo de `generate_recurring_service_occurrences_for_month` en prod era idéntico al de `20261020020000` (md5 sin CR);
  - la vista `project_quote_billing_summary` no la tocó ninguna migración posterior a `20261106032837`;
  - ninguno de los objetos nuevos existía.
- **Respaldo**: `G:\INMA-ERP-backups\prod-2026-12-02-periodos`, con las 43 tablas (8.285 filas, cada fila como jsonb de Postgres) y la huella de antes.
- **Migraciones**: `20261130010000`, `20261130020000`, `20261130030000` y `20261202010000`, aplicadas con `db push --remote` entre las 17:21:38 y las 17:21:44 UTC. Prod quedó con 100.
- **Después**:
  - las 43 tablas tienen la misma huella que antes (sin contar `billing_month`): ningún dato cambió y no se tocó ningún `updated_at`;
  - los 165 ciclos tienen `billing_month`; los mensuales coinciden con su mes de vencimiento, salvo EBCO, que quedó alineado con su período (5/5);
  - la vista previa sobre prod da **36 filas**: SIMTA, TOTAL GP y TREI, 12 cada uno (6 se recalculan, 3 duplicados se eliminan, 27 cobrados con la casilla). Ni EBCO ni los anuales aparecen.
- **Código**: `main` en `6d0bde0`, merge `--no-ff` de `dev` (`28d645c`), con el mismo árbol que `dev`. Incluye también los 4 commits anteriores de `dev`: resultado mensual con recurrentes y resumen del trabajo con conversión. Vercel: *Deployment has completed* a las 17:24:13 UTC.
- **No verificado por mí**: las pantallas con login en prod. "Recalcular período" y "Volver a repartir" los corrés vos (§5).

## 5. Cómo usar "Recalcular período" en prod (después del deploy)

1. Desplegá las tres migraciones **en orden** (`20261130020000`, `20261130030000`, `20261202010000`) y el código. Son aditivas: agregan la columna `billing_month` con su backfill, y alinean el de EBCO. Prod también necesita `20261130010000` (otro trabajo de dev, todavía no desplegado).
2. Entrá a **Servicios recurrentes → Servicios → el servicio** (Microsoft SIMTA, TOTAL GP, TREI). Arriba del historial aparece el recuadro **"Recalcular período"**, solo cuando hay algo que corregir.
3. Revisá la **vista previa**. Para cada ciclo muestra:
   - el mes para el que se generó;
   - el período actual y el correcto;
   - el estado y si tiene factura;
   - qué va a pasar: *Se recalcula*, *Solo etiqueta (cobrado)*, *Se elimina (duplicado)*, *Cobrado: no se toca* o *Resolver a mano*.
4. Opcional (recomendado, §4.3): marcá **"Incluir los N cobrados"**.
5. Tocá **"Recalcular período (N)"** y confirmá. Se aplica todo junto o nada. Si alguien cambió los ciclos mientras tanto, pide recargar la vista previa.
6. Lo que hace:
   - recalcula el período de los ciclos no cobrados, y de los cobrados si marcaste la casilla (solo la etiqueta);
   - borra el duplicado del mes, solo si está pendiente, sin factura y sin asignaciones de venta. Su parte de pool pasa al ciclo que queda;
   - nunca toca los anulados.

   El RPC vuelve a validar todo esto aunque la app mande otra cosa.
7. **Pools**: la acción lista con links los pools de licencias a **volver a repartir** (nov y oct; con cobrados, ene–nov) y los que **no hay que tocar**. Andá a cada uno y tocá **"Volver a repartir"**: noviembre sí o sí, ene–sep si lo decidís (§4.3). Hacé los tres servicios primero y recién después los pools, porque cada pool reparte entre todos los servicios.
8. Con el duplicado borrado, noviembre tiene un solo ciclo por servicio. La próxima vez que corra el matching con Nubox (al importar ventas), ya no lo va a marcar "múltiple".

### Prueba en dev con la copia de prod (01–02/12)

Dev tiene una copia exacta de los datos de prod del 01/12. Ahí ya se usó la acción:
- **Microsoft SIMTA** y **TREI**: recalculados incluyendo cobrados. Quedaron 12 ciclos cada uno, ene–dic, todos con período = mes de facturación.
- **Pool de nov**: vuelto a repartir. Quedó Razo 354.141 · SIMTA 334.398 · TREI 277.762 · TOTAL GP 60.468 · idarwin 9.857, igual a la columna "Nov corregido" de §4.3.
- **TOTAL GP**: todavía sin recalcular. Su parte de nov fue al ciclo duplicado (el único con período nov hasta recalcular); al recalcularlo, el duplicado se borra y esa parte pasa al ciclo que queda. En prod conviene recalcular los tres servicios **antes** de volver a repartir los pools.
- **EBCO**: fuera de la vista previa (§4.4).

## 6. Dudas y casos ambiguos

1. **EBCO**: queda sin corrección (§4.4).
2. **TOTAL GP, factura 2736 (01/11)**: está vinculada al ciclo que vence el 05/10 (octubre). Si en realidad era la de noviembre, octubre no tiene factura y el ciclo de noviembre debería llevar la 2736. Pasa lo mismo que con la 2727 de EBCO: facturas de inicio de mes que pueden ser del mes anterior. No toqué vínculos. Conviene revisarlo en la ficha después de recalcular.
3. **¿Corrección de configuración o cambio de contrato?** Implementé lo que pediste: cambiar la modalidad ya no crea ciclos, y el período de cada ciclo sale del mes en que se genera, con la modalidad actual. Eso es lo correcto cuando el cambio **corrige una configuración** (MS siempre fue anticipado). Si alguna vez un contrato **cambia de verdad** de vencido a anticipado, el mes del cambio hay que facturarlo dos veces (el mes anterior vencido y el actual anticipado), y ese segundo ciclo no se va a generar solo. Habría que cargarlo a mano. De anticipado a vencido el fix ya hace lo correcto: el mes siguiente no genera nada, porque ese período ya se facturó por adelantado (testeado).
4. **Supuesto del backfill**: en los mensuales, `billing_month` = mes del vencimiento. Si alguien hubiera corrido a mano el vencimiento de un ciclo a otro mes, ese ciclo quedaría asignado al mes nuevo. En prod no hay ningún caso salvo los de §4, que se explican por el cambio de modalidad. EBCO es el único donde el vencimiento es lo que está corrido (§4.4). Desde ahora `billing_month` lo escribe el generador y no cambia al editar el vencimiento.
