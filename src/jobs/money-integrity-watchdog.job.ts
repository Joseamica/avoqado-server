// jobs/money-integrity-watchdog.job.ts

import { CronJob } from 'cron'
import { Prisma } from '@prisma/client'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { scheduleJob } from '../observability/jobContext'
import {
  baseQueDebeCubrirseSql,
  pagadoQueCubreSql,
  criterioPagadaPeroAbiertaSql,
  instanteUtcSql,
  pedidoDePlataformaQueBDejaAbiertoSql,
} from '../services/shared/pagadaPeroAbierta'
import { ordenDescuentaInventarioSql } from '../services/inventory/inventoryPosting.service'
import { sqlDebeSuVale } from '../services/online-ordering/alLlegar/visibilidad'
import { historicalStockMovementSql, LEGACY_INVENTORY_NOTICE } from './money-integrity-watchdog-legacy'
import {
  abrirCasosPorDetectores,
  buildAbrirCasosSql,
  cuentaDelSobrepagoSql,
  detalleDelSobrepagoSql,
  type CandidatoDelVigilante,
} from '../services/moneyCases/casosDelVigilante'

/**
 * Vigilante de integridad del dinero — PERMANENTE.
 *
 * Origen (2026-08-03): auditando clases de error de Odoo/ERPNext/Square encontramos un bug REAL
 * (descuentos apilados dejaban `Order.total` NEGATIVO y `remainingBalance = Math.max(0,…)` lo
 * disfrazaba de cuenta pagada). La orden de Mindform con −$1,776 estuvo 2 días en prod sin que
 * nadie lo notara, y unas propinas huérfanas de diciembre llevaban 7 meses ahí. Se encontraron por
 * casualidad, no por vigilancia.
 *
 * Este job convierte esas revisiones manuales en una alarma automática: corre cada 6 h, calla si
 * todo está bien, y grita con detalle si algo se rompe.
 *
 * Nació como prueba de 4 días (hasta 2026-08-07); el 2026-08-06 se extendió al 31-dic-2026 y
 * el 2026-12-09 se volvió permanente (hz:38974bf4:D1): es la única detección automática de
 * estos errores de dinero y la regla de dinero del método («siempre hay un control») se apoya
 * en él. Para apagarlo: quitar el .start() en server.ts.
 *
 * ── Calibración (verificada contra producción 2026-08-03, NO cambiar a ciegas) ────────────────
 * Estas convenciones son la diferencia entre una alarma útil y 1,465 falsos positivos:
 *  • `Order.paidAmount` = Σ(Payment.amount) + Σ(Payment.tipAmount)  → la propina SÍ va incluida.
 *  • En PROPINA, las órdenes con REEMBOLSO no cuadran por diseño (el cobro original permanece) → se excluyen. SOBREPAGO sí las mira.
 *  • Los venues demo/seed traen datos sembrados con otras convenciones → se excluyen.
 *  • `Order.total` incluye la propina en el camino TPV; los seeds la omiten. Por eso NO validamos
 *    la fórmula del total: solo que no sea NEGATIVO, que es el bug real.
 *  • (2026-09-02) La propina sólo se juzga cuando la orden TIENE cobros. El 31-ago-2026 se borraron
 *    a propósito 1,092 `Payment` (limpieza de cuentas Blumon "Externo"; respaldo en
 *    `Avoqado/respaldos/2026-08-31-limpieza-blumon/`) y sus 1,091 órdenes siguen PAID sin cobro:
 *    comparar contra una suma que vale 0 disparó 672 alertas de un dato que nadie va a restaurar
 *    (decisión del founder). Una orden PAID sin ningún cobro es OTRA invariante (abajo), acotada
 *    a lo creado después de esa limpieza para que el pasado no entrene a ignorar la alarma.
 *  • El resumen reporta el total REAL por tipo (consulta de conteo sin tope); el detalle sí lleva
 *    `LIMIT`. Antes el «201 constante» en Better Stack era el tope, no el estado.
 */

/**
 * Corte de la invariante «orden pagada sin cobro»: sólo órdenes creadas desde este día. Es la
 * fecha de la limpieza Blumon del 31-ago-2026 (ver calibración arriba). Va inline en el SQL como
 * literal, NO como bind de fecha — es una fecha civil fija, no un instante.
 */
export const HUERFANAS_DESDE = '2026-08-31'

/**
 * Tope del DETALLE (una línea de log por violación) **por invariante**, no global. Los totales
 * se cuentan aparte, sin tope.
 *
 * 🔴 Era un `LIMIT` global de 200 repartido entre todas, y eso deja a una invariante enterrar a
 * las demás: el detalle ordena por nombre, así que 300 filas de 'ORDEN SIN VALE DE INVENTARIO'
 * —el modo de falla EN SERIE que estrena la 7ª, ver su comentario— se comen el cupo antes de
 * llegar a 'SOBREPAGO' y 'TOTAL NEGATIVO'. Los totales sobreviven (salen de `counts`), pero el
 * `orderId` que alguien necesita para investigar dinero cobrado de más, no. Con el tope por
 * invariante cada una tiene sus líneas garantizadas.
 *
 * 30 y no 200: ocho invariantes × 30 = 240 errores como máximo. El grupo histórico de
 * inventario tiene otros 30 detalles, agrupados en UN aviso (hasta 240 filas consultadas).
 * El total real siempre va en el resumen, así que el tope no esconde el tamaño del problema.
 */
export const DETAIL_LIMIT_POR_CHECK = 30

/**
 * El vigilante sólo alerta lo que el barrido paid-order-reconciler YA tuvo oportunidad de
 * cerrar: su gracia (5 min sobre `updatedAt`) más un ciclo completo suyo (corre cada 10 min).
 * Por debajo de esto una orden pagada-pero-abierta es un estado que se sana solo; alertarlo
 * enseña a ignorar la alerta.
 */
export const VENTANA_DEL_BARRIDO_MIN = 15

/**
 * Corte de la invariante «orden sin vale de inventario»: sólo órdenes creadas desde este día.
 * La migración del outbox se aplicó en producción el 14-ago-2026 a las 17:45 UTC. Eso NO
 * certifica cuándo cada camino empezó a crear vales. Se conserva este piso conservador y
 * se distingue la evidencia de deducciones históricas mediante historicalStockMovementSql.
 * Quitar el piso haría vigilar toda la historia anterior al outbox: medido el 3-sep-2026
 * contra la base local, el check pasaba de 0 a 774 alertas. Literal UTC de Prisma, sin bind.
 */
export const VALES_DESDE = '2026-08-14'

/**
 * Ventana de alerta: sólo GRITA (logger.error con 🚨, lo que dispara Better Stack) lo que pasó en
 * las últimas 24 h. Lo anterior se sigue contando, sin tope, en UNA línea info.
 *
 * Decisión del founder (19-sep, reiterada el 28-sep): «quítalos, cállalos y de hoy en adelante
 * hazle caso a los recientes». Las mismas 10 órdenes (16-may a 18-sep) gritaban cada 6 h desde
 * hacía semanas; una alarma que repite lo viejo entrena a ignorarla.
 *
 * 🔴 RODANTE de 24 h, NO el día civil: el cron corre a las 00:17, 06:17, 12:17 y 18:17 (CDMX).
 * Con día civil, un cobro doble a las 19:00 caería en la corrida de las 00:17, ya como «ayer», y
 * no se alertaría nunca — justo la franja en que cierran las cafeterías. Con 24 h cada problema
 * se ve en 4 corridas y después calla.
 *
 * «Reciente» = la orden O su último cobro caen dentro de la ventana: un cobro NUEVO sobre una
 * cuenta vieja (el caso Mindform de agosto) sí grita. Y una violación que no se puede fechar
 * cuenta como reciente: en dinero, la duda alerta.
 */
export const VENTANA_DE_ALERTA_HORAS = 24

/**
 * Inicio de la ventana como literal UTC `YYYY-MM-DD HH:MM:SS.mmm`. Va INLINE como `TIMESTAMP '…'`,
 * nunca como bind: las columnas son `timestamp without time zone` guardadas en UTC, y un `Date`
 * de Prisma llega como `timestamptz` que Postgres convertiría con la zona de la SESIÓN (seis horas
 * de corrimiento en la Mac local). Sale de un `Date`, así que no hay texto externo que escapar.
 */
export function corteDeAlerta(now: Date): string {
  return new Date(now.getTime() - VENTANA_DE_ALERTA_HORAS * 3_600_000).toISOString().replace('T', ' ').replace('Z', '')
}

/**
 * Filtro de venues reales — los demo/seed usan convenciones propias.
 *
 * 🔴 Excluir por slug NO basta: la org de pruebas del founder ("Grupo Avoqado Prime") tiene 4 venues
 * y sólo UNO trae "demo" en el slug. `Avoqado Full` (147 órdenes) se colaba y aportaba 89 de los 92
 * falsos positivos de sobrepago del 2026-08-04. Se filtra por ORGANIZACIÓN, no por nombre de venue.
 * Y por ESTADO: los negocios demo de prospectos (`LIVE_DEMO`) se llaman normal y se recrean cada noche (1-nov).
 */
const REAL_VENUES = `v.slug NOT LIKE '%demo%' AND v.name NOT LIKE 'Live Demo%' AND v.status::text <> 'LIVE_DEMO'
        AND NOT EXISTS (SELECT 1 FROM "Organization" org WHERE org.id = v."organizationId" AND org.name = 'Grupo Avoqado Prime')`

/**
 * Casos YA revisados que NO se pueden arreglar de nuestro lado: dependen de la decisión de
 * un TERCERO. Se excluyen de la alarma (con motivo escrito) para que el vigilante pueda
 * llegar a verde — una alarma que grita lo mismo cada 6 h entrena a todos a ignorarla, que
 * es justo lo que este job existe para evitar.
 *
 * 🔴 NO agregues aquí un caso "para que deje de sonar". Sólo entra lo que ya se investigó y
 * cuya resolución NO está en nuestras manos. Todo lo demás se arregla.
 *
 * 🔴 Es por ORDEN, no por (orden, invariante): silenciar una orden aquí la silencia en TODAS
 * —si esa misma cuenta desarrolla después un sobrepago, nadie se entera—. Se deja así a propósito
 * (son casos ya investigados de punta a punta, no de una regla suelta), pero hay que saberlo al
 * agregar una entrada. Y por lo mismo NO es la salida para un camino que falla EN SERIE: serían
 * miles de entradas y ocho puntos ciegos por cada una. Eso se arregla en el camino.
 *
 * Revisión: 2026-08-08 (el resto del backlog se limpió; ver ActivityLog `origen:
 * reparacion-manual-money-watchdog`).
 */
export const TRIAGED_AWAITING_THIRD_PARTY: Record<string, string> = {
  // Venta de SIM de $100 en efectivo sobre un ítem de catálogo con precio $0. Su
  // SaleVerification quedó COMPLETED y revisada el 2026-06-16 → ya fue la base de lo que
  // Walmart le pagó a PlayTelecom. Reescribir el precio ahora desincroniza un registro ya
  // aprobado y facturado. Decisión de Isaac Mayoral.
  cmpxaycfu012vnh29j14xha8k: 'BAE: venta de SIM ya aprobada y facturada a Walmart — espera decisión de PlayTelecom',

  // Cuenta de $380 (VISA) con dos cobros AMEX posteriores ($122 y $232, otro día,
  // autorizaciones distintas): son ventas REALES de otro cliente que cayeron sobre un
  // cheque ya cerrado. No es doble cobro; es atribución. Reconstruir qué se vendió sería
  // inventar datos. Decisión de Mindform.
  cmqnz0gkb0bc9o12a0fuc6deg: 'Mindform: cobros reales atribuidos a un cheque cerrado — espera que Mindform identifique la venta',
}

interface Violation {
  check: string
  venue: string
  orderId: string
  detalle: string
}

export interface WatchdogRun {
  /** Total REAL de violaciones (sin tope), ya sin los casos triados. */
  total: number
  /** Cuántas se escribieron al log (acotado por DETAIL_LIMIT_POR_CHECK, por invariante). */
  mostrados: number
  porTipo: Record<string, number>
  /** Faltan vales históricos, pero hay deducciones: revisión pendiente, agrupada como WARN. */
  historicalInventory?: { total: number; mostrados: number }
  /** Violaciones de días anteriores (fuera de VENTANA_DE_ALERTA_HORAS): se cuentan, no gritan. */
  backlog?: { total: number; porTipo: Record<string, number> }
}

/**
 * Las 8 invariantes de dinero como un CTE, y tres consultas encima: los totales por tipo (sin
 * tope), el detalle (con tope) y los casos de dinero que hay que abrir o poner al día (sin la
 * ventana de 24 h; hz:38974bf4:D2). Cada rama trae también `venue_id` y `monto` (pesos) para el
 * caso; los totales y el detalle no los leen. Exportado puro para poder probar su forma y correrlo
 * a mano contra producción en sólo lectura. Consultas probadas contra prod el 2026-08-03 y el 2026-09-02.
 */
export function buildWatchdogSql(now: Date = new Date()): { counts: string; details: string; casos: string } {
  const corte = corteDeAlerta(now)
  const cte = `
    WITH v AS (
        -- 1. Cuentas en NEGATIVO (el bug de descuentos apilados, corregido en 268c5fc6).
        --    remainingBalance usa Math.max(0,…), así que una cuenta negativa APARENTA estar pagada.
        SELECT 'TOTAL NEGATIVO' AS "check", v.name AS venue, o.id AS order_id,
               'total=' || o.total || ' subtotal=' || o.subtotal || ' descuento=' || o."discountAmount" AS detalle,
               v.id AS venue_id, ABS(o.total) AS monto
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        WHERE o.total < 0 AND ${REAL_VENUES}

        UNION ALL

        -- 2. Descuento MAYOR que el consumo — regalaría más de lo que vale la cuenta.
        --    B2c F2: desde B2/B2c la cabecera es Σ filas SIN tope (una cortesía sobre un fijo deja 160 sobre 150, total 0 —
        --    el total sí se topa—). Sólo es daño la cabecera que sus FILAS no explican: sin filas, o Σ filas ≠ cabecera.
        SELECT 'DESCUENTO EXCEDE EL CONSUMO', v.name, o.id,
               'descuento=' || o."discountAmount" || ' > subtotal=' || o.subtotal || ' filas=' || COALESCE(f.suma::text, 'ninguna'),
               v.id, o."discountAmount" - o.subtotal
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        LEFT JOIN LATERAL (SELECT SUM(od.amount) AS suma FROM "OrderDiscount" od WHERE od."orderId" = o.id) f ON true
        WHERE o."discountAmount" > o.subtotal AND o.subtotal > 0 AND ${REAL_VENUES}
          AND f.suma IS DISTINCT FROM o."discountAmount"

        UNION ALL

        -- 8. DESCUENTO MAL REPARTIDO (hz:427d8cf9:D1): lo que se le rebajó a la cuenta no es lo que se repartió entre sus productos.
        --    Al cliente se le cobró un importe y la factura, las comisiones y los reportes salen de otro.
        --    🔴 Mira el DINERO, no el registro: un fijo a mano conserva su importe cuando se anula un producto y deja de caber
        --    (guarda 80, la cuenta vale 50, reparte 50 y el cliente paga 0). Por eso lo rebajado se topa a la cuenta. Sin el tope
        --    gritaba 2,287 veces en 20,000 cuentas al azar sin una sola mal cobrada; en producción, 90 días: 1 fila, del 26-oct.
        --    Sólo juzga una cuenta con TODAS sus filas repartidas (las de antes de B2 no lo guardan) y legibles: un JSON raro no
        --    puede tumbar la consulta entera, que es la de las ocho reglas.
        SELECT 'DESCUENTO MAL REPARTIDO', v.name, o.id,
               'rebajado=' || r.rebajado || ' repartido=' || r.repartido || ' subtotal=' || o.subtotal || ' total=' || o.total,
               v.id, ABS(r.rebajado - r.repartido)
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        JOIN LATERAL (
          SELECT LEAST(SUM(od.amount), o.subtotal) AS rebajado, ROUND(SUM(x.centavos) / 100, 2) AS repartido, BOOL_AND(x.legible) AS legible
          FROM "OrderDiscount" od
          CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(CASE WHEN jsonb_typeof(e.value) = 'number' THEN e.value::text::numeric END), 0) AS centavos,
                   jsonb_typeof(od.reparto->'renglones') IS NOT DISTINCT FROM 'object'
                     AND COALESCE(BOOL_AND(jsonb_typeof(e.value) = 'number'), TRUE) AS legible
            FROM jsonb_each(CASE WHEN jsonb_typeof(od.reparto->'renglones') = 'object' THEN od.reparto->'renglones' ELSE '{}'::jsonb END) e
          ) x
          WHERE od."orderId" = o.id
        ) r ON r.legible AND r.rebajado <> r.repartido
        WHERE o.status <> 'CANCELLED' AND ${REAL_VENUES}

        UNION ALL

        -- 3. La propina de la orden no coincide con la de sus cobros → propina perdida o duplicada.
        --    🔴 JOIN, no LEFT JOIN: sin ningún Payment no hay con qué comparar (ver calibración:
        --    los 1,092 cobros borrados a propósito el 31-ago-2026). Una orden PAID sin cobro es la
        --    invariante 5; una CANCELLED con propina precalculada y sin cobro no es un problema.
        SELECT 'PROPINA NO CUADRA', v.name, o.id,
               'orden=' || o."tipAmount" || ' cobros=' || pp.propina || ' pagos=' || pp.n,
               v.id, ABS(o."tipAmount" - pp.propina)
        FROM "Order" o
        JOIN "Venue" v ON v.id = o."venueId"
        JOIN (
          SELECT "orderId", COUNT(*) AS n,
                 COUNT(*) FILTER (WHERE status = 'REFUNDED' AND "originSystem" = 'POS_SOFTRESTAURANT') AS refunded_imports,
                 COALESCE(SUM("tipAmount") FILTER (WHERE status = 'COMPLETED' AND type <> 'REFUND'), 0) AS propina
          FROM "Payment" GROUP BY "orderId"
        ) pp ON pp."orderId" = o.id
        WHERE (o."tipAmount" > 0 OR pp.propina > 0)
          AND ROUND(o."tipAmount"::numeric, 2) <> ROUND(pp.propina::numeric, 2)
          -- Los reembolsos descuadran por diseño: el cobro original permanece registrado.
          AND NOT EXISTS (SELECT 1 FROM "Payment" r WHERE r."orderId" = o.id AND r.type = 'REFUND')
          -- SoftRestaurant también representa la cancelación con status REFUNDED en el cobro
          -- original. Sólo excluimos la orden cancelada e importada con TODOS sus cobros así.
          AND NOT (o.status = 'CANCELLED' AND o."originSystem" = 'POS_SOFTRESTAURANT' AND pp.refunded_imports = pp.n)
          AND ${REAL_VENUES}

        UNION ALL

        -- 4. SOBREPAGO: se cobró MÁS de lo que la cuenta vale.
        --    recordOrderPayment no filtra por estado, así que una cuenta ya COMPLETED/PAID sigue
        --    aceptando cobros — y remainingBalance = Math.max(0,...) los vuelve invisibles. Caso real:
        --    Mindform 2026-06-21/22, cuenta de $380 con $734 cobrados en 3 tarjetazos (2026-08-04).
        --    Se compara contra Payment.amount (SIN propina): la propina es dinero extra legítimo.
        --    🔴 La «cuenta» es la BASE CANÓNICA (baseQueDebeCubrirseSql): max(0, subtotal − descuento)
        --    + cargo por servicio + max(0, IVA). El IVA sólo pesa cuando taxAmount > 0, que es la
        --    convención «va separado y suma al total» (SoftRestaurant/Testarudo); con taxAmount = 0
        --    el precio ya lo trae y no suma nada. La fórmula a mano que vivió aquí hasta el 5-sep-2026
        --    sumaba el IVA sin clampar (una cortesía total salía como SOBREPAGO de $300 con $0
        --    cobrados); la del 5 al 7-sep lo quitó del todo y marcó como sobrepago a 31,241 clientes
        --    de Testarudo que pagaron exactamente su cuenta. La base vive en el helper, no aquí.
        --    🔴 hz:80ad6cb1:D2 (founder 14-dic «A», un solo dueño del «Cobro de más»): también las cuentas con devolución, con la
        --    MISMA cuenta del SERVIDOR (summarizeRefunds): lo cobrado MENOS lo que una devolución de abono volvió a deber
        --    (reopenedAmount, D19) y MENOS el ajuste de una app de reparto que bajó el total (restaDeUnaDevolucionSql). Otra
        --    devolución no resta (18-ago: pudo ser un producto), pero el detalle la dice (otras_devoluciones): si era el exceso,
        --    quien lo revisa lo cierra «Devuelto» (un caso de más, nunca uno perdido). Antes se dejaban fuera y nadie las vigilaba.
        SELECT 'SOBREPAGO', v.name, o.id,
               ${detalleDelSobrepagoSql('pg')},
               v.id, pg.cobrado - pg.resta - pg.cuenta
        FROM "Order" o
        JOIN "Venue" v ON v.id = o."venueId"
        JOIN LATERAL ${cuentaDelSobrepagoSql('o')} pg ON TRUE
        WHERE pg.cobrado - pg.resta > pg.cuenta + 0.01
          AND ${REAL_VENUES}

        UNION ALL

        -- 5. ORDEN PAGADA SIN COBRO: dice PAID con dinero y no tiene ni un Payment detrás.
        --    Acotada a lo creado desde HUERFANAS_DESDE: las 1,091 huérfanas de la limpieza del
        --    31-ago-2026 son deliberadas (decisión del founder, 2026-09-02) y no se restauran.
        --    paidAmount > 0 deja fuera las ventas de $0 (SIM de PlayTelecom), que son normales.
        SELECT 'ORDEN PAGADA SIN COBRO', v.name, o.id,
               'pagado=' || o."paidAmount" || ' total=' || o.total || ' creada=' || o."createdAt"::date,
               v.id, o."paidAmount"
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        WHERE o."paymentStatus" = 'PAID' AND o."paidAmount" > 0
          AND o."createdAt" >= '${HUERFANAS_DESDE}'
          AND NOT EXISTS (SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id)
          AND ${REAL_VENUES}

        UNION ALL

        -- 6. PAGADA PERO ABIERTA: los cobros YA cubren la cuenta y la orden sigue sin cerrar.
        --    Caso semilla ORD-1788276418170 (Testarudo, 1-sep-2026): el Payment quedó COMPLETED
        --    y la transición a PAID nunca aterrizó, así que el Cierre del día la lista como
        --    pendiente para siempre — y esa pantalla es de sólo lectura.
        --    🔴 El criterio NO se escribe aquí: sale del MISMO módulo que usa el barrido
        --    paid-order-reconciler.job.ts (cada 10 min). Si divergieran, el barrido cerraría un
        --    conjunto de órdenes y el vigilante vigilaría otro.
        --    Qué puede aparecer aquí SIN que el barrido haya fallado — son cuatro clases, y por eso
        --    esto NO es «lo que el barrido no pudo cerrar» a secas:
        --      · una cuenta con el IVA SEPARADO (taxAmount > 0, histórico de SoftRestaurant): el
        --        barrido la excluye a propósito porque su reparador le quitaría el IVA al total
        --        (findPaidButOpenOrders); se cierra a mano;
        --      · lo que intentó y no pudo cerrar (p. ej. falló el vale de inventario): el motivo
        --        está en el log de ESE job, y una que reaparece pasada tras pasada NO se cierra
        --        a mano;
        --      · lo anterior a su lookback (LOOKBACK_DAYS = 30 días): nunca lo intentó. Es el
        --        rezago viejo de producción, el que cierra el script de la fase 5;
        --      · lo que excede su lote por tick (50 órdenes por pasada): lo alcanza en los
        --        ticks siguientes.
        --    Y lo que la ventana de VENTANA_DEL_BARRIDO_MIN deja fuera es, a propósito, lo que
        --    todavía está a tiempo de sanarse solo.
        --    🔴 Y NO es «pagada pero abierta» un pedido de PLATAFORMA (Rappi, Uber…) pagado y aceptado que
        --    la decisión B del founder (22-oct-2026) deja abierto a propósito: la cocina lo prepara y su día
        --    del negocio (el de la caja, con corte a las 04:00 del venue) no ha terminado. Se resta con la MISMA función que decide el barrido, con el reloj de
        --    esta corrida: en cuanto la cocina lo termina o se acaba su día, si sigue abierto, grita.
        --    Sin tope de fecha a propósito, al revés que la invariante 5: el barrido sólo mira
        --    30 días hacia atrás, así que el rezago más viejo no lo vigila nadie más.
        SELECT 'PAGADA PERO ABIERTA', v.name, o.id,
               'status=' || o.status || ' paymentStatus=' || o."paymentStatus" ||
               ' base=' || ${baseQueDebeCubrirseSql('o')} ||
               ' pagado=' || ${pagadoQueCubreSql('o')},
               v.id, ${pagadoQueCubreSql('o')}
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        WHERE ${criterioPagadaPeroAbiertaSql('o')}
          AND o."updatedAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '${VENTANA_DEL_BARRIDO_MIN} minutes'
          AND NOT (${pedidoDePlataformaQueBDejaAbiertoSql('o', instanteUtcSql(now))})
          AND ${REAL_VENUES}

        UNION ALL

        -- 7. ORDEN SIN VALE DE INVENTARIO: se cerró vendiendo mercancía que descuenta stock y no
        --    existe el vale (InventoryPosting) que lo respalda — la deducción se perdió, y sin
        --    esta invariante se pierde EN SILENCIO.
        --    Caso semilla ORD-1788276418170 (Testarudo, 1-sep-2026, $74.75, 1 CAPUCCINO): la
        --    segunda transacción del cobro murió, así que el vale nunca nació — y por eso mismo
        --    la orden se quedó abierta. Cuando el barrido la cerró (2-sep) hizo lo correcto, pero
        --    con eso borró la ÚNICA señal que quedaba: la invariante 6 dejó de verla y ninguna
        --    otra la mira. Medido el 3-sep-2026: de 219 órdenes COMPLETED de Testarudo del 1 y 2
        --    de sep, 217 tienen vale y 2 no.
        --    🔴 Esto OBSERVA, no repara, y es deliberado: inventory-posting-sweeper sólo
        --    reclama vales que YA existen (PENDING/PARTIAL_FAILED/APPLYING) y no puede rescatar
        --    uno que nunca nació; y crear el vale días después reabriría la doble deducción que
        --    settledBeforeThisPayment existe para evitar. El faltante ya se contó en el
        --    inventario físico: descontarlo tarde lo cobra dos veces.
        --    ⚠️ Lo que también va a caer aquí y NO es ruido: un camino de cobro que cierre la
        --    orden sin llamar a createSalePostingInTx. Un venue con recetas que cobre por ahí
        --    aparecerá en serie — es el MISMO defecto en otro camino, no un falso positivo. Lo
        --    mismo una cortesía total cerrada sin cobro. Por eso el detalle lleva 'via=' con
        --    Order.source: quien reciba la alerta separa la pérdida puntual del TPV —accionable
        --    ya— del defecto sistémico de un camino entero, que se arregla en el camino, no
        --    orden por orden.
        --    Estado de los dos que se auditaron el 3-sep-2026:
        --      · b4bit (cripto) — ARREGLADO ese mismo día: el vale nace en la misma transacción
        --        que la transición a pagado ('settleOrderForConfirmedCryptoPayment'). 🔴 Así que
        --        un 'via=TPV' de una venta cripto que caiga aquí YA NO es el defecto conocido:
        --        es una pérdida real que hay que investigar como cualquier otra.
        --      · pos-sync (SoftRestaurant) — SIGUE sin crear vale, y es una PREGUNTA ABIERTA,
        --        no una decisión: el POS externo podría ser el dueño de ese inventario, pero
        --        nadie lo escribió nunca. Se vigila a propósito hasta que alguien decida (el
        --        razonamiento y la exposición medida están en 'processPaymentsForOrder', en
        --        services/pos-sync/posSyncOrder.service.ts).
        --    🔴 Y para eso TRIAGED_AWAITING_THIRD_PARTY no sirve: está llaveado por orderId, así
        --    que contra una fuente EN SERIE sería una entrada por venta, para siempre (y además
        --    silenciaría esa orden en TODAS las invariantes, sobrepago incluido). Lo que sí se
        --    hace es arreglar el camino; lo que NO se hace nunca es ensanchar el criterio para
        --    que deje de sonar.
        -- Las deducciones antiguas verificadas se agrupan como WARN. Tener movimientos NO
        -- prueba cobertura completa del stock: el faltante sigue visible y no se repara aquí.
        SELECT CASE WHEN ${historicalStockMovementSql('o')}
                    THEN '${LEGACY_INVENTORY_NOTICE}' ELSE 'ORDEN SIN VALE DE INVENTARIO' END, v.name, o.id,
               'orden=' || o."orderNumber" || ' via=' || o.source || ' cerrada=' ||
               COALESCE(o."completedAt"::date::text, 'sin fecha') || ' total=' || o.total,
               v.id, o.total
        FROM "Order" o JOIN "Venue" v ON v.id = o."venueId"
        WHERE o.status = 'COMPLETED'
          AND o."createdAt" >= '${VALES_DESDE}'
          AND ${ordenDescuentaInventarioSql('o')}
          -- El vale de VENTA: una reversa (CANCELLATION/CUSTOMER_RETURN) no es una deducción.
          AND NOT EXISTS (
            SELECT 1 FROM "InventoryPosting" ip
            WHERE ip."orderId" = o.id AND ip."effectKind" = 'SALE'
          )
          -- La pagada con tarjeta que se prepara al llegar no descuenta hasta «Ya llegó», y devuelta sin llegar nunca (hz:be9ff982:D1).
          AND ${sqlDebeSuVale('o.id').sql}
          -- Misma gracia que la invariante 6: una orden que el barrido acaba de cerrar todavía
          -- puede estar recibiendo su vale, y gritar por eso enseña a ignorar la alarma.
          AND o."updatedAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '${VENTANA_DEL_BARRIDO_MIN} minutes'
          AND ${REAL_VENUES}
    ),
    -- Ventana de alerta (VENTANA_DE_ALERTA_HORAS). Ninguna invariante sabe de fechas: la
    -- marca se pone aquí, encima de todas, para que una octava no tenga que acordarse.
    -- LEFT JOIN + COALESCE(…, TRUE): lo que no se puede fechar cuenta como reciente y grita.
    w AS (
      SELECT v.*,
             COALESCE(
               GREATEST(o."createdAt", (SELECT MAX(p."createdAt") FROM "Payment" p WHERE p."orderId" = o.id))
                 >= TIMESTAMP '${corte}',
               TRUE) AS reciente
      FROM v LEFT JOIN "Order" o ON o.id = v.order_id
    )`

  return {
    counts: `${cte}
    SELECT "check", reciente, COUNT(*)::int AS n FROM w GROUP BY "check", reciente`,
    // El tope va POR INVARIANTE (ver DETAIL_LIMIT_POR_CHECK): con un LIMIT global, la que más
    // filas produce entierra a las demás — y ordenando por nombre, no siempre es la más grave.
    // El filtro de la ventana va ANTES del ROW_NUMBER: lo viejo no le quita cupo a lo de hoy.
    // El aviso histórico de inventario no es alarma (va como WARN agrupado) y no se ventanea.
    details: `${cte}
    SELECT "check", venue, order_id, detalle FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY "check" ORDER BY venue, order_id) AS rn FROM w
      WHERE reciente OR "check" = '${LEGACY_INVENTORY_NOTICE}'
    ) t
    WHERE rn <= ${DETAIL_LIMIT_POR_CHECK}
    ORDER BY "check", venue, order_id`,
    casos: buildAbrirCasosSql(cte, Object.keys(TRIAGED_AWAITING_THIRD_PARTY)),
  }
}

/**
 * Tope por consulta (`statement_timeout`, lo corta Postgres) de la lectura compartida de alertas y casos. El `timeout` de la
 * transacción de Prisma (120 s) NO cancela una consulta que ya corre: sólo rechaza cuando termina, y una consulta de casos lenta
 * retrasaría las alertas toda su duración. Con este tope Postgres la corta y las alertas salen por el camino de respaldo.
 */
export const LIMITE_DE_LA_LECTURA_COMPARTIDA_MS = 110_000

export class MoneyIntegrityWatchdogJob {
  private job: CronJob | null = null

  /** Cada 6 h, en el minuto 17 para no chocar con la estampida del :00 (ver cron-jobs.md). */
  private readonly CRON_PATTERN = '17 */6 * * *'

  /** `limiteDeLaLecturaCompartidaMs` sólo lo cambian las pruebas (para provocar una consulta lenta sin esperar 110 s). */
  constructor(private readonly opciones: { limiteDeLaLecturaCompartidaMs?: number } = {}) {
    this.job = scheduleJob('money-integrity-watchdog', this.CRON_PATTERN, this.run.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    if (!this.job) return
    this.job.start()
    logger.info(`💰 Money integrity watchdog started — ${this.CRON_PATTERN}`)
  }

  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('💰 Money integrity watchdog stopped')
    }
  }

  private async run(): Promise<void> {
    await this.runNow()
  }

  /**
   * Una pasada completa. Nunca lanza: un fallo se reporta y el cron sigue vivo.
   * Primero las alertas de siempre; después, aparte, los casos de dinero (hz:38974bf4:D2): una falla
   * al abrirlos nunca esconde una alerta ni cambia lo que devuelve la pasada.
   */
  async runNow(now: Date = new Date()): Promise<WatchdogRun> {
    const lectura: { casos?: CandidatoDelVigilante[] | Error } = {}
    const resultado = await this.revisar(now, lectura)
    try {
      const porDetector = await abrirCasosPorDetectores(lectura.casos)
      if (Object.values(porDetector).some(n => n > 0)) logger.info('💰 [Casos de dinero] abiertos', { porDetector })
    } catch (err) {
      logger.error('❌ [Casos de dinero] La apertura de casos falló', { error: err instanceof Error ? err.message : err })
    }
    return resultado
  }

  /** La revisión de las alertas. Deja en `lectura.casos` lo que leyó para los casos (o el error de esa consulta). */
  private async revisar(now: Date, lectura: { casos?: CandidatoDelVigilante[] | Error }): Promise<WatchdogRun> {
    const quiet: WatchdogRun = { total: 0, mostrados: 0, porTipo: {} }
    try {
      const { counts: todos, rows, casos } = await this.check(now)
      lectura.casos = casos

      // Lo de días anteriores se cuenta aparte y deja de gritar. `reciente` ausente = reciente
      // (fail-open: en dinero la duda alerta). El aviso histórico de inventario no se ventanea.
      const counts: Array<{ check: string; n: number }> = []
      const backlogPorTipo: Record<string, number> = {}
      for (const c of todos) {
        if (c.reciente === false && c.check !== LEGACY_INVENTORY_NOTICE) backlogPorTipo[c.check] = (backlogPorTipo[c.check] ?? 0) + c.n
        else {
          const prev = counts.find(x => x.check === c.check)
          if (prev) prev.n += c.n
          else counts.push({ check: c.check, n: c.n })
        }
      }
      const backlogTotal = Object.values(backlogPorTipo).reduce((a, b) => a + b, 0)
      const backlogResult = backlogTotal > 0 ? { backlog: { total: backlogTotal, porTipo: backlogPorTipo } } : {}
      if (backlogTotal > 0) {
        logger.info(
          `💰 [Money watchdog] ${backlogTotal} problema(s) de días anteriores — fuera de la ventana de ${VENTANA_DE_ALERTA_HORAS} h, ya no se repiten como alerta`,
          { porTipo: backlogPorTipo },
        )
      }

      const historicalRows = rows.filter(v => v.check === LEGACY_INVENTORY_NOTICE)
      const errorRows = rows.filter(v => v.check !== LEGACY_INVENTORY_NOTICE)
      const violations = errorRows.filter(v => !TRIAGED_AWAITING_THIRD_PARTY[v.orderId])
      const silenced = errorRows.filter(v => TRIAGED_AWAITING_THIRD_PARTY[v.orderId])
      const historicalTotal = counts.find(c => c.check === LEGACY_INVENTORY_NOTICE)?.n ?? 0
      const historicalResult =
        historicalTotal > 0 || historicalRows.length > 0
          ? { historicalInventory: { total: historicalTotal, mostrados: historicalRows.length } }
          : {}

      // Totales REALES (sin tope) menos lo triado. Si un caso triado quedara fuera del tope del
      // detalle, el total lo contaría de más en 1 — el sesgo aceptable va en esa dirección.
      const porTipo: Record<string, number> = {}
      for (const c of counts) if (c.check !== LEGACY_INVENTORY_NOTICE) porTipo[c.check] = c.n
      for (const s of silenced) porTipo[s.check] = (porTipo[s.check] ?? 0) - 1
      for (const k of Object.keys(porTipo)) if (porTipo[k] <= 0) delete porTipo[k]
      const total = Object.values(porTipo).reduce((a, b) => a + b, 0)

      // Se reportan como INFO (no error) para que no se pierdan de vista sin disparar alarma.
      if (silenced.length > 0) {
        logger.info(`💰 [Money watchdog] ${silenced.length} caso(s) ya triado(s), esperando a un tercero`, {
          casos: silenced.map(v => ({ orderId: v.orderId, check: v.check, motivo: TRIAGED_AWAITING_THIRD_PARTY[v.orderId] })),
        })
      }

      if (historicalResult.historicalInventory) {
        logger.warn('💰 [Money watchdog] Vales históricos ausentes con movimientos — cobertura de inventario pendiente de revisión', {
          ...historicalResult.historicalInventory,
          topePorCheck: DETAIL_LIMIT_POR_CHECK,
          casos: historicalRows.map(v => ({ venueName: v.venue, orderId: v.orderId, detalle: v.detalle })),
        })
      }

      if (total === 0) {
        if (!historicalResult.historicalInventory && backlogTotal === 0) logger.info('💰 [Money watchdog] Todo cuadra ✅')
        return { ...quiet, ...historicalResult, ...backlogResult }
      }

      // BetterStack debe alertar sobre '🚨 [Money watchdog]'.
      for (const v of violations) {
        // `venueName` (not `venue`) is the field the rest of the platform stamps, so a money
        // alert filters and reads exactly like every other log line.
        logger.error(`🚨 [Money watchdog] ${v.check}`, { venueName: v.venue, orderId: v.orderId, detalle: v.detalle })
      }
      logger.error(`🚨 [Money watchdog] ${total} problema(s) de dinero detectado(s)`, {
        porTipo,
        mostrados: violations.length,
        topePorCheck: DETAIL_LIMIT_POR_CHECK,
      })
      return { total, mostrados: violations.length, porTipo, ...historicalResult, ...backlogResult }
    } catch (err) {
      logger.error('❌ [Money watchdog] La revisión falló', { error: err instanceof Error ? err.message : err })
      return quiet
    }
  }

  /**
   * Las 8 invariantes de dinero: totales sin tope + detalle acotado + los casos por abrir, en UNA
   * transacción REPEATABLE READ: la alerta y los casos ven la misma foto de la base.
   * 🔴 Las alertas nunca dependen de los casos: si esa transacción falla por lo que sea (tiempo,
   * serialización, espera del pool, la consulta de casos), las alertas se leen como siempre —fuera
   * de toda transacción y con su reintento— y el error va a `casos`.
   */
  private async check(now: Date): Promise<{
    counts: Array<{ check: string; n: number; reciente?: boolean }>
    rows: Violation[]
    casos: CandidatoDelVigilante[] | Error
  }> {
    const sql = buildWatchdogSql(now)
    try {
      return await prisma.$transaction(
        async tx => {
          const limite = Math.trunc(this.opciones.limiteDeLaLecturaCompartidaMs ?? LIMITE_DE_LA_LECTURA_COMPARTIDA_MS)
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${limite}`)
          const counts = await tx.$queryRawUnsafe<FilaDeConteo[]>(sql.counts)
          const rows = await tx.$queryRawUnsafe<FilaDeDetalle[]>(sql.details)
          const casos = await tx.$queryRawUnsafe<CandidatoDelVigilante[]>(sql.casos)
          return { ...alertasDe(counts, rows), casos }
        },
        // `maxWait` como el `pool_timeout` de Prisma (10 s): con el default de una transacción (2 s) un pool ocupado
        // mandaría la corrida al camino de respaldo y los casos esperarían a la siguiente.
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 120_000, maxWait: 10_000 },
      )
    } catch (err) {
      // Entry read con retry por la regla de cron-jobs.md (lecturas puras, seguras de reintentar): lo de siempre, sin el tope.
      const alertas = await retry(
        async () =>
          alertasDe(await prisma.$queryRawUnsafe<FilaDeConteo[]>(sql.counts), await prisma.$queryRawUnsafe<FilaDeDetalle[]>(sql.details)),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'money-watchdog.check' },
      ).catch((fallo: unknown) => {
        // Si el respaldo también falla, la línea de «La revisión falló» sólo traería su error: se deja también el primero.
        logger.error('❌ [Money watchdog] La lectura junto con los casos falló antes que la de respaldo', {
          error: err instanceof Error ? err.message : err,
        })
        throw fallo
      })
      return { ...alertas, casos: err instanceof Error ? err : new Error(String(err)) }
    }
  }
}

type FilaDeConteo = { check: string; n: number; reciente?: boolean }
type FilaDeDetalle = { check: string; venue: string; order_id: string; detalle: string }

function alertasDe(counts: FilaDeConteo[], rows: FilaDeDetalle[]): { counts: FilaDeConteo[]; rows: Violation[] } {
  return {
    counts: counts.map(c => ({ check: c.check, n: Number(c.n), reciente: c.reciente })),
    rows: rows.map(r => ({ check: r.check, venue: r.venue, orderId: r.order_id, detalle: r.detalle })),
  }
}

export const moneyIntegrityWatchdogJob = new MoneyIntegrityWatchdogJob()
