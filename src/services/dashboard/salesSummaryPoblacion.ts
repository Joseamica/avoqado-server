/**
 * Quién cuenta en la cabecera del Resumen de ventas (carril B, 21-nov-2026). Vive aparte de `sales-summary.dashboard.service.ts`
 * para que el correo nocturno (`nightly-sales-summary.job.ts`) use la MISMA población sin importar el servicio, que sus pruebas
 * sustituyen entero (Codex r2 #2).
 *
 * D6 · base de caja (founder 15-sep-2026, «como Square»): una cuenta es VENTA cuando ya se cobró. Lo demás abierto es «Sin cobrar».
 * `o` es el alias de la fila de `Order`: `"Order"` (sin alias) u `o`. Texto de confianza (código propio), nunca entrada de usuario.
 */
import { Prisma } from '@prisma/client'
import { sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
import { sqlFilaEsperaLlegada } from '@/services/online-ordering/alLlegar/visibilidad'
import { sqlYaEsVenta } from '@/services/shared/cuentaDeEncargo'
import { sqlHoraReal } from '@/services/shared/horaRealDelAparato'
import { sqlImpuestoQueSeCobraAparte } from '@/services/shared/orderBalance'
import { pagadoQueCubreSql } from '@/services/shared/pagadaPeroAbierta'
import { diaDeNegocioSqlRaw } from '@/utils/diaDeNegocioSql'

export type AliasDeOrden = '"Order"' | 'o'

/**
 * hz:2949dded:D1 · ¿esta devolución baja las ventas de la cabecera? El ajuste de una app de reparto (Uber retiró un producto) no: la misma
 * transacción que lo escribe ya bajó la cuenta (`reprecio`, `deliveryReconciliation.service.ts`), y restarlo otra vez contaba el producto
 * dos veces. Una devolución hecha a mano y un contracargo de la app no bajan la cuenta: se restan. Sólo en la vista de ventas: con filtro
 * de método o de comercio la vista es de movimientos y este dinero sí salió.
 * NULL-safe las dos: el contracargo no trae `processorData` y las devoluciones viejas no traen `provenance` (un `NOT` a secas las perdía).
 */
export const WHERE_NO_ES_AJUSTE_DE_LA_APP = {
  OR: [
    { processorData: { path: ['provenance'], equals: Prisma.DbNull } },
    { NOT: { processorData: { path: ['provenance'], equals: 'PROVIDER_ADJUSTMENT' } } },
  ],
} satisfies Prisma.PaymentWhereInput

/** La gemela en SQL; `p` es el alias del cobro. Texto de confianza (código propio), nunca entrada de usuario. */
export function sqlNoEsAjusteDeLaApp(p: 'p' | 'r' | '"Payment"'): Prisma.Sql {
  return Prisma.raw(`${p}."processorData"->>'provenance' IS DISTINCT FROM 'PROVIDER_ADJUSTMENT'`)
}

/**
 * hz:0a8a6dbd:D1 · los cargos del negocio en un pedido de app (bolsa, envío), la gemela en SQL de `cargosDeAppVigentes` (`ticketTotals.ts`;
 * una prueba las compara): lo que el total trae encima de la comida. No es `deliveryFeeAmount`, que se queda con el cargo del cobro cuando
 * la app retira un producto. 0 en toda cuenta que no es de una app.
 */
export function sqlCargosDeAppVigentes(o: AliasDeOrden): string {
  const encima = `(${o}.total - ${o}.subtotal + ${o}."discountAmount" - ${o}."serviceChargeAmount" - ${sqlImpuestoQueSeCobraAparte(o)})`
  return `(CASE WHEN ${o}."originSystem" <> 'DELIVERY_PLATFORM' OR (${o}.source <> 'UBER_EATS' AND ${o}."deliveryFeeAmount" = 0 AND ${encima} = ${o}."tipAmount") THEN 0 ELSE GREATEST(${encima}, 0) END)`
}

/** Los cargos de la cuenta que son venta («Cargos por servicio» del Resumen): el del negocio (servicio, descorche) y el de un pedido de app. */
export function sqlCargosDeLaCuenta(o: AliasDeOrden): string {
  return `(${o}."serviceChargeAmount" + ${sqlCargosDeAppVigentes(o)})`
}

/** Lo que la cuenta cobra sin propina, en las unidades de las ventas brutas: mercancía (con tope en 0) + IVA aparte + cargos. */
export function sqlLoQueCobraLaCuenta(o: AliasDeOrden): string {
  return `(GREATEST(0, ${o}.subtotal - ${o}."discountAmount") + ${sqlImpuestoQueSeCobraAparte(o)} + ${sqlCargosDeLaCuenta(o)})`
}

/** D6 · «Sin cobrar» de UNA cuenta abierta: lo que todavía debe sin propina (lo pagado que cubre: sin propina y con los abonos devueltos que volvieron a deberse). */
export function sqlLoQueFaltaCobrar(o: AliasDeOrden): string {
  return `GREATEST(0, ${sqlLoQueCobraLaCuenta(o)} - ${pagadoQueCubreSql(o)})`
}

/**
 * D6 · ¿la cuenta ya es venta? `PAID`, o abierta (`PENDING`/`PARTIAL`) pero con cobros que ya la cubren (Codex r1 #1: la TPV
 * registra el cobro de una cuenta de SoftRestaurant y el cierre lo hace el otro sistema; si ese aviso se pierde, la bandera se
 * queda atrás y la venta desaparecería). Criterio de «pagada pero abierta»: un cobro positivo y lo pagado ≥ lo que cobra la cuenta.
 * B3 (revisión de apps viejas, hallazgo 4): un cobro viejo con `type` NULL SÍ es cobro, como en el resto del resumen (transacciones:
 * «type distinto de REFUND, con NULL adentro») y en `pagadoQueCubreSql`. Antes la puerta pedía REGULAR/FAST y una cuenta de $100
 * cubierta por un cobro NULL de $100 salía con $0 de venta y $0 «Sin cobrar». El barrido que CIERRA cuentas conserva su puerta
 * conservadora (`criterioPagadaPeroAbiertaSql`): escribe, y esto sólo lee. El CASE corta antes de las subconsultas en la `PAID`.
 */
export function sqlCuentaCobrada(o: AliasDeOrden): string {
  return `(CASE WHEN ${o}."paymentStatus" = 'PAID' THEN TRUE WHEN ${o}."paymentStatus" IN ('PENDING', 'PARTIAL') THEN (EXISTS (SELECT 1 FROM "Payment" pc WHERE pc."orderId" = ${o}.id AND pc.status = 'COMPLETED' AND (pc.type IS NULL OR pc.type IN ('REGULAR', 'FAST')) AND pc.amount > 0) AND ${pagadoQueCubreSql(o)} >= ${sqlLoQueCobraLaCuenta(o)} - 0.01) ELSE FALSE END)`
}

/**
 * B3 (hz:fefa11b6:D19): ¿la fila es una CUENTA? `PENDING` NO es «borrador»: es el estado por default de `Order` y el de toda cuenta
 * viva de la TPV mientras sigue abierta (abrir mesa, Cobrar, «Pagar después», separar, el check-in de una reserva, una cuenta
 * reabierta). Tratarla como borrador sacaba de la cabecera las mesas abiertas («Sin cobrar» en $0) y las ya cubiertas (fuera de las
 * ventas). La referencia son las listas de cuentas abiertas de la TPV y del POS (`getOrders`, `listOrders`) más «lo que nadie aceptó
 * ni se cobró en el negocio no es cuenta». Pasada exhaustiva y sus verificaciones: `docs/audit/2026-11-21-resumen-de-ventas/mesas/`.
 * Una `PENDING` todavía NO es cuenta:
 *  - el reparto en modo manual sin aceptar (aceptarlo a mano no cambia el estado: sólo estampa `providerAcceptedAt`), aunque la
 *    plataforma ya lo haya pagado: ese dinero se revierte si el negocio lo rechaza;
 *  - el kiosco legacy (abandonado, `OrderSource.KIOSK`) y el pedido en línea por aceptar (`PENDING_ACCEPTANCE`: «Mi equipo» sin
 *    aceptar, el apartado con tarjeta y el folio por pagar de la tienda híbrida, «A» del coordinador del 23-nov), salvo que ya se
 *    hayan cobrado en el negocio (entonces son venta, como todo lo cobrado); igual el de tarjeta que se prepara al llegar mientras el
 *    banco confirma (hz:be9ff982:D1; no el de salida, que comparte el estado);
 *  - el pedido en línea vencido, rechazado o cancelado que sigue `PENDING` sin dinero neto (R44: el folio vencido con su abono
 *    devuelto). Con dinero —también sólo propina— sí: vuelve a ser cobrable en «Cuentas abiertas» (Codex B3 r2 #3, r3 F4);
 *  - la orden testigo de un cobro con cripto que no se completó (`b4bit`: sin renglones) y no está cobrada. Sin renglones por otra
 *    razón sí es cuenta: la mesa que sólo debe un descorche (Codex B3 r2 #2) y la cabecera de SoftRestaurant (r1 #4).
 * La de un encargo, en cualquier estado, no es cuenta hasta quedar pagada (`cuentaDeEncargo.ts`): lo que debe no es «Sin cobrar».
 * El `CASE` corta antes de las subconsultas en toda cuenta que no es `PENDING` (casi todas).
 */
export function sqlEsCuenta(o: AliasDeOrden): string {
  const cobrada = sqlCuentaCobrada(o)
  // El estado de su pedido en línea, leído UNA vez: 0 = por aceptar, 1 = vencido/rechazado/cancelado, 2 = vivo o sin pedido en línea.
  const pedidoEnLinea = `COALESCE((SELECT CASE WHEN oo.status = 'PENDING_ACCEPTANCE' OR ${sqlFilaEsperaLlegada('oo')} THEN 0 WHEN oo.status IN ('EXPIRED', 'REJECTED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_STAFF') THEN 1 ELSE 2 END FROM "OnlineOrder" oo WHERE oo."orderId" = ${o}.id), 2)`
  // Dinero neto que entró (importe y propina, sin lo que una devolución de abono volvió a deber).
  const conDinero = `(SELECT COALESCE(SUM(CASE WHEN pn.type = 'REFUND' THEN -(ABS(COALESCE(pn."reopenedAmount", 0)) + ABS(COALESCE(pn."reopenedTipAmount", 0))) ELSE pn.amount + pn."tipAmount" END), 0) FROM "Payment" pn WHERE pn."orderId" = ${o}.id AND pn.status = 'COMPLETED') > 0`
  const testigoDeCripto = `NOT EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."orderId" = ${o}.id) AND EXISTS (SELECT 1 FROM "Payment" px WHERE px."orderId" = ${o}.id AND px.method = 'CRYPTOCURRENCY' AND px.status <> 'COMPLETED')`
  // Lo cobrado en el negocio siempre es cuenta (y venta): una sola vez, después de las razones por las que una PENDING no lo es.
  return `(CASE WHEN ${o}.status IN ('CANCELLED', 'DELETED') THEN FALSE WHEN NOT ${sqlYaEsVenta(o)} THEN FALSE WHEN ${o}.status <> 'PENDING' THEN TRUE WHEN ${o}."originSystem" = 'DELIVERY_PLATFORM' AND ${o}."providerAcceptedAt" IS NULL THEN FALSE ELSE (CASE WHEN ${o}.source = 'KIOSK' THEN FALSE ELSE (CASE ${pedidoEnLinea} WHEN 0 THEN FALSE WHEN 1 THEN ${conDinero} ELSE NOT (${testigoDeCripto}) END) END) OR ${cobrada} END)`
}

/**
 * B3: el `FROM` del enunciado de cuentas (resumen y periodos): dos `CROSS JOIN LATERAL` que dan, por fila, `cuenta.es_venta`,
 * `cuenta.abierta` (todavía debe: «Ventas diferidas» y «Sin cobrar») y `cuenta.falta` (lo que debe sin propina). Una fila que no es
 * cuenta (`sqlEsCuenta`) queda con las tres en falso/0.
 * 🔴 Rendimiento (medido con `EXPLAIN ANALYZE` a 1×, 10× y 100×, `docs/audit/2026-11-21-resumen-de-ventas/mesas/`): cada lateral
 * lleva `OFFSET 0` para que Postgres no lo aplane, y así `sqlEsCuenta` y `sqlCuentaCobrada` se calculan UNA vez por fila. Aplanados,
 * cada bandera se copiaba en cada `FILTER` que la usa; en el WHERE, el planificador cobraba sus subconsultas por cada fila del rango.
 * Las dos formas cruzaban el umbral de JIT: +1.6 s en la cabecera a 10× y hasta +6 s en los periodos desde 1×.
 */
export function sqlLateralDeLaCuenta(o: AliasDeOrden): string {
  const debe = `${o}."paymentStatus" IN ('PENDING', 'PARTIAL')`
  return `CROSS JOIN LATERAL (SELECT ${sqlEsCuenta(o)} AS es OFFSET 0) viva CROSS JOIN LATERAL (SELECT (CASE WHEN viva.es THEN ${sqlCuentaCobrada(o)} ELSE FALSE END) AS es_venta, (viva.es AND ${debe}) AS abierta, (CASE WHEN viva.es AND ${debe} THEN ${sqlLoQueFaltaCobrar(o)} ELSE 0 END) AS falta OFFSET 0) cuenta`
}

/**
 * Las cuentas que son venta en la cabecera: una cuenta (`sqlEsCuenta`), cobrada y que no es venta de tarjetas de regalo.
 * Exportada para el correo nocturno (desglose por categoría y por origen) y los canales, que tienen que sumar las mismas ventas netas.
 */
export function sqlCuentaQueEsVenta(o: AliasDeOrden): string {
  const columna = `${o}.id` as const
  return `${sqlEsCuenta(o)} AND ${sqlCuentaCobrada(o)} AND ${sqlOrdenSinTarjetasTexto(columna)}`
}

/**
 * ¿El cobro `p` es dinero adelantado de la cuenta `o`? Es de un encargo que todavía no es venta, o que lo fue en un día de negocio posterior.
 * Con `REFUNDED` nunca lo fue: se canceló en $0. Lo cobrado y lo devuelto se miden igual, cada uno en su día.
 *
 * Es la única definición: el Resumen de ventas lo enseña ese día como «Abonos de encargos» y lo resta el día de la venta, así que la suma de
 * los dos es lo que entró en cualquier rango de días de negocio completos (con las salvedades de `workOrderPayments`, en `SalesSummaryMetrics`).
 * Compara días y no horas porque la fecha de la venta la pone la base al liquidar, instantes después de su último cobro. `zona` es la de la
 * sucursal.
 */
export function sqlAdelantado(p: string, o: string, zona: string): string {
  const dia = (hora: string) => diaDeNegocioSqlRaw(zona, hora)
  return `(${o}."workOrderId" IS NOT NULL AND (${o}."paymentStatus" <> 'PAID' OR ${dia(sqlHoraReal(p))} < ${dia(`${o}."createdAt"`)}))`
}

/**
 * D1 · la comisión de terceros (Rappi, Uber, DiDi, tipos de pago propios) de UN cobro, congelada al cobrar y con signo. En la vista de
 * ventas sólo si su cuenta es venta (Codex r1 #5: el cobro tardío de una cuenta de Rappi ya cancelada no resta lo que la cabecera no
 * suma); en la vista de movimientos, la de todo cobro del filtro. `p` es el alias del cobro (vacío = sin calificar). La de un abono de
 * encargo se resta con su venta (`sqlLateralDelAbono`): aquí movería el mes en que se dejó, ya cerrado.
 */
export function sqlComisionDeTerceros(p: string, vistaDeMovimientos: boolean, zona: string): string {
  const a = p || '"Payment"'
  if (vistaDeMovimientos) return `COALESCE(${a}."tenderCommissionAmount", 0)`
  return `(CASE WHEN ${a}."tenderCommissionAmount" IS NULL THEN 0 WHEN EXISTS (SELECT 1 FROM "Order" o WHERE o.id = ${a}."orderId" AND ${sqlCuentaQueEsVenta('o')} AND NOT ${sqlAdelantado(a, 'o', zona)}) THEN ${a}."tenderCommissionAmount" ELSE 0 END)`
}

/**
 * D6 (Codex r4 #1): ¿este cobro es de una cuenta VIVA que todavía no es venta? En la vista de ventas no cuenta en nada de la cabecera
 * —ni su propina, ni la comisión de Avoqado, ni como transacción— hasta que su cuenta sea venta: si no, un abono de $40 con $2 de
 * comisión dejaba «Neto cobrado» en −$2. B3: también el abono de una mesa abierta de la TPV (`PENDING`), el cobro de un reparto que
 * nadie aceptó y el abono de un folio por pagar (Codex B3 r1 #1). Una cuenta cancelada, borrada o `REFUNDED` sigue como antes.
 * Una `PAID` siempre está cobrada: sólo queda fuera si sigue `PENDING` y no es cuenta (así la `PAID` cerrada, casi todas, no evalúa
 * nada más; medido a 100×). `p` es el alias del cobro (vacío = `"Payment"` sin alias).
 *
 * De un encargo no cuenta, nunca, lo adelantado: se queda en sus abonos aunque su cuenta ya sea venta, o el mes en que se dejó cambiaría al
 * liquidar. 🔴 Son dos condiciones aparte, y no un `CASE` ni un `OR` de las dos, por el plan de la consulta (medido a 100,000 ventas): el `CASE`
 * leía completa la tabla de cuentas y el `OR` cotizaba dos veces la segunda, que en los periodos cruzaba el umbral de JIT.
 */
export function sqlCobroDeCuentaSinCobrar(p: string, zona: string): string {
  const a = p || '"Payment"'
  const deEncargo = `o."workOrderId" IS NULL OR ${sqlAdelantado(a, 'o', zona)}`
  const deLasDemas = `o."workOrderId" IS NOT NULL OR (o.status NOT IN ('CANCELLED', 'DELETED') AND o."paymentStatus" IN ('PENDING', 'PARTIAL', 'PAID') AND NOT (CASE WHEN o."paymentStatus" = 'PAID' AND o.status <> 'PENDING' THEN TRUE ELSE ${sqlEsCuenta('o')} AND ${sqlCuentaCobrada('o')} END))`
  return `EXISTS (SELECT 1 FROM "Order" o WHERE o.id = ${a}."orderId" AND (${deEncargo}) AND (${deLasDemas}))`
}

/**
 * Lo adelantado de la cuenta `"Order"` si es de un encargo: su importe (sin propina, que las ventas tampoco traen) y las comisiones que
 * costó. Va en el mismo enunciado que sus ventas y se resta con la misma bandera `cuenta.es_venta`: el día de la venta y en su barra. Aparte
 * de `SQL_LATERAL_DEL_ANTICIPO`, que comparten dos detectores de dinero. Límite conocido: la comisión de los abonos de un encargo que se cancela
 * en $0 no sale en el Resumen, porque nunca hay venta de la cual restarla.
 */
export function sqlLateralDelAbono(zona: string): string {
  return `LEFT JOIN LATERAL (
        SELECT SUM(p.amount) FILTER (WHERE p.status = 'COMPLETED') AS aplicado,
               SUM(${SQL_COMISION_DEL_COBRO}) AS comision,
               SUM(p."tenderCommissionAmount") FILTER (WHERE p.status = 'COMPLETED') AS terceros
        FROM "Payment" p
        LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id
        WHERE "Order"."workOrderId" IS NOT NULL AND p."orderId" = "Order".id
          AND (tc.id IS NOT NULL OR p.status = 'COMPLETED')
          AND ${sqlAdelantado('p', '"Order"', zona)}
      ) abono ON TRUE`
}

/**
 * La comisión de UN cobro (alias `p` para Payment y `tc` para su TransactionCost, 1:1): su costo (cargo + cuota fija) si lo tiene; si no,
 * y sólo si es un cobro en línea de Avoqado, la que trae el propio `Payment` (Codex r4 H1): el de Stripe de pedidos en línea, las ligas,
 * Checkout y Mercado Pago no tienen costo y su comisión vive en `feeAmount`. «En línea de Avoqado» = `fundsFlow = AVOQADO_PROCESSED` (lo
 * nuevo, y la devolución que lo copia y trae la comisión devuelta en negativo) o un comercio en línea (`ecommerceMerchantId`: lo de antes
 * de `fundsFlow`, Codex r6). El resto sin costo publica 0 como siempre: el importador de SoftRestaurant y el efectivo de los demos guardan
 * un `feeAmount` que no se cobró (Codex r5). El de terminal sin costo todavía trae 0.
 *
 * Redondeada al centavo POR COBRO, como se descuenta en la liquidación (`proyectarComisionYNeto`): dos cobros de $25 al 3.5 % son $1.76, no
 * $1.75. Así cabecera, periodos, formas de pago, canales, comercios y Saldo Disponible suman lo mismo (hz:1764cda1:D2).
 */
export const SQL_COMISION_DEL_COBRO = `ROUND((CASE WHEN tc."id" IS NOT NULL THEN COALESCE(tc."venueChargeAmount", 0) + COALESCE(tc."venueFixedFee", 0) WHEN p."fundsFlow" = 'AVOQADO_PROCESSED' OR p."ecommerceMerchantId" IS NOT NULL THEN COALESCE(p."feeAmount", 0) ELSE 0 END)::numeric, 2)`
