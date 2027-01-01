import { LoyaltyTransactionType, PaymentType, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { PRESUPUESTO_DE_LA_LEALTAD_DE_LA_VENTA } from '@/services/dashboard/loyalty.dashboard.service'
import { EXCHANGE_REFUND_ROLE, WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT, origenEconomicoDeDevolucion } from '@/services/exchanges/exchangeMarks'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { cobradoDeMasEnCentavos } from './devolucionCompleta'
import { articulosDeLaDevolucion, devolucionQuitaLealtad, renglonesDePaqueteDeLaCuenta } from './devolucionQuitaLealtad'

/**
 * D6 (5-nov-2026): al reembolsar una venta, el cliente pierde los puntos que ganó con ella (la regla de Square, help 6130).
 *
 * Es un LIBRO: el EARN se queda y nace un ADJUST negativo por cada reembolso, con su `refundPaymentId` (índice único: una reversa por
 * reembolso, aunque el efecto se repita). Corre como efecto durable (`LOYALTY_POINTS_REVERSAL`, nace en la transacción del reembolso) y
 * toma el MISMO candado de la venta que `earnPoints`: o el otorgamiento ve el reembolso y no otorga, o esto ve los puntos y los quita.
 *
 * Un reembolso de antes de publicar esto no tiene fila ni efecto: no cuenta y no se le quitan puntos a nadie por él.
 */

const PAGINA_DE_DEVOLUCIONES_DEL_CAMBIO = 100

/**
 * Cuántos puntos de la venta se pierden con `devuelto` pesos (acumulado, sin propina) de los `cobrado` que dieron puntos.
 * Completo: todos, bono incluido. Parcial: el bono se queda y se conserva `floor(gasto × lo que queda / cobrado)`, así que varios
 * parciales suman lo mismo que uno solo y nunca más de lo ganado. Entera con `dividedToIntegerBy`: sin el error de los flotantes.
 */
export function puntosPerdidos(a: { ganados: number; bono: number; cobrado: Prisma.Decimal; devuelto: Prisma.Decimal }): number {
  if (a.cobrado.lte(0)) return 0
  if (a.devuelto.gte(a.cobrado)) return a.ganados
  const gasto = a.ganados - a.bono
  return gasto - new Prisma.Decimal(gasto).times(a.cobrado.minus(a.devuelto)).dividedToIntegerBy(a.cobrado).toNumber()
}

const pesos = (d: Prisma.Decimal) => `$${d.toFixed(2)}`

/** El importe que dio los puntos de un EARN de antes de D6: lo dice su motivo, que hasta dic-2026 iba en inglés; los de hoy traen `baseAmount`. */
function baseDelMotivo(reason: string | null): Prisma.Decimal | null {
  const importe = reason?.match(/for purchase of \$(\d+(?:\.\d+)?)$/)?.[1]
  return importe ? new Prisma.Decimal(importe) : null
}

type Devolucion = { id: string; amount: Prisma.Decimal; processedById: string | null }

/** Lo que `processorData` dice del cambio al que pertenece la devolución. */
const marcaDelCambio = (processorData: Prisma.JsonValue) =>
  (processorData as { exchange?: { role?: unknown; rootPaymentId?: unknown } } | null)?.exchange

/**
 * El dinero que sobró en la venta (`cobradoDeMasEnCentavos`) menos lo que ya regresó sin dejar reversa: la devolución se procesó antes de que
 * la venta diera puntos (a la clienta la ligaron después) o no quita lealtad. Una que sigue pendiente se cuenta cuando le toque; las del
 * cambio las pone al corriente `quitarDevolucionesDelCambioEnTx`.
 */
async function dineroQueSobro(tx: TxConReintento, venueId: string, orderId: string, devolucionId: string): Promise<Prisma.Decimal> {
  const centavos = await cobradoDeMasEnCentavos(tx, { venueId, orderId })
  if (centavos === 0) return new Prisma.Decimal(0)
  const [sinReversa] = await tx.$queryRaw<Array<{ devuelto: Prisma.Decimal | null }>>`
    SELECT SUM(ABS(d.amount)) AS devuelto FROM "Payment" d
    WHERE d."venueId" = ${venueId} AND d."orderId" = ${orderId} AND d.type = 'REFUND' AND d.status = 'COMPLETED' AND d.id <> ${devolucionId}
      AND d."processorData"->'exchange'->>'role' IS NULL
      AND NOT EXISTS (SELECT 1 FROM "LoyaltyTransaction" lt WHERE lt."refundPaymentId" = d.id)
      AND NOT EXISTS (SELECT 1 FROM "PaymentEffect" e WHERE e."paymentId" = d.id AND e.kind = 'LOYALTY_POINTS_REVERSAL' AND e.status <> 'DONE')`
  return Prisma.Decimal.max(0, new Prisma.Decimal(centavos).div(100).minus(sinReversa?.devuelto ?? 0))
}

/**
 * La reversa de UNA devolución. Quien llama ya tiene el candado de la venta. Sin puntos en esa venta, o con su reversa ya escrita, no
 * hace nada.
 */
async function reversaEnTx(tx: TxConReintento, venueId: string, orderId: string, devolucion: Devolucion) {
  const earn = await tx.loyaltyTransaction.findFirst({
    where: { orderId, type: LoyaltyTransactionType.EARN, customer: { venueId } },
    orderBy: { createdAt: 'asc' },
    select: {
      customerId: true,
      points: true,
      visitBonusPoints: true,
      baseAmount: true,
      reason: true,
      createdAt: true,
      order: { select: { orderNumber: true } },
    },
  })
  if (!earn) return null
  if (await tx.loyaltyTransaction.findUnique({ where: { refundPaymentId: devolucion.id }, select: { id: true } })) return null

  // Lo devolvible: lo cobrado en la venta, sin propina (`amount` no la trae) y sin el crédito de un cambio, que dio puntos en su raíz.
  const pagado = (
    await tx.payment.aggregate({
      where: {
        orderId,
        venueId,
        status: { in: ['COMPLETED', 'REFUNDED'] }, // `REFUNDED`: cobros viejos marcados al devolverse; ya nada lo escribe
        AND: [{ OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] }, WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT],
      },
      _sum: { amount: true },
    })
  )._sum.amount
  // 🔴 La base es la MENOR entre lo que dio puntos y lo devolvible. Casi siempre son iguales; un pago manual las separa (Codex r3 y r4):
  // con descuento el cobro guarda más de lo que dio puntos (devolver lo pagado de verdad tiene que ser «completo»), y con IVA guarda menos
  // (devolver todo lo devolvible también). Lo que dio puntos lo guarda el EARN desde D6; uno de antes lo dice en su motivo.
  const cobrado = [earn.baseAmount ?? baseDelMotivo(earn.reason), pagado]
    .filter((d): d is Prisma.Decimal => !!d?.gt(0))
    .reduce<Prisma.Decimal | null>((menor, d) => (menor === null || d.lt(menor) ? d : menor), null)
  // Lo ya procesado: lo devuelto por las reversas anteriores de esta venta. Se cuenta lo que TOCABA, no lo que se pudo quitar: lo que un
  // cliente ya había gastado se perdona, nunca se le cobra después de sus puntos nuevos.
  const [previo] = await tx.$queryRaw<Array<{ devuelto: Prisma.Decimal | null; quitados: number | null }>>`
    SELECT SUM(ABS(p."amount")) AS devuelto, -SUM(lt.points)::int AS quitados FROM "LoyaltyTransaction" lt
    JOIN "Payment" p ON p.id = lt."refundPaymentId" AND p."venueId" = ${venueId}
    WHERE lt."orderId" = ${orderId}`
  const devueltoAntes = new Prisma.Decimal(previo?.devuelto ?? 0)
  const devuelto = devueltoAntes.plus(devolucion.amount.abs())
  // hz:89d0c1e8:D1: en una venta cobrada dos veces lo primero que regresa es el dinero que sobró, y ése no quita puntos.
  const deMas = await dineroQueSobro(tx, venueId, orderId, devolucion.id)
  const deLaVenta = (d: Prisma.Decimal) => Prisma.Decimal.max(0, d.minus(deMas))
  const base = { ganados: earn.points, bono: earn.visitBonusPoints ?? 0, cobrado: cobrado ?? new Prisma.Decimal(0) }
  if (base.cobrado.lte(0))
    logger.error('[LEALTAD] venta con puntos y sin cobros legibles: no se quitan', { venueId, orderId, refundPaymentId: devolucion.id })
  // El tope: si el otro cobro se registró después de devolver el primero, esa devolución ya se llevó los puntos.
  const tocaba = Math.min(
    puntosPerdidos({ ...base, devuelto: deLaVenta(devuelto) }) - puntosPerdidos({ ...base, devuelto: deLaVenta(devueltoAntes) }),
    earn.points - (previo?.quitados ?? 0),
  )

  // 🔴 La venta ANTES que el cliente, como el reembolso y `earnPoints`. La fila de abajo liga la venta (su llave foránea pide `FOR KEY SHARE`):
  // si se pidiera con el cliente ya tomado, un reembolso que tiene la venta y le abre su primer saldo a favor (llave foránea al cliente)
  // se cruzaría con esto, y Postgres podría abortar el reembolso.
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} AND "venueId" = ${venueId} FOR KEY SHARE`
  // hz:95925cb6:D13 (dirección 1): con la fila de la clienta tomada se vuelve a leer quién es. Si una junta entró después de leer el
  // EARN, sus puntos ya están en la que quedó: se toma ESA fila (venta → clienta → la que quedó, el mismo sentido que la junta) y se
  // quita de ahí. Sin esto se registraba una reversa de 0 puntos que cuadraba y nadie corregía (Codex r4 #3).
  let beneficiario = earn.customerId
  let [cliente] = await tx.$queryRaw<Array<{ loyaltyPoints: number; juntadaConId: string | null }>>`
    SELECT "loyaltyPoints", "juntadaConId" FROM "Customer" WHERE id = ${beneficiario} AND "venueId" = ${venueId} FOR UPDATE`
  if (cliente?.juntadaConId) {
    beneficiario = cliente.juntadaConId
    ;[cliente] = await tx.$queryRaw<Array<{ loyaltyPoints: number; juntadaConId: string | null }>>`
      SELECT "loyaltyPoints", "juntadaConId" FROM "Customer" WHERE id = ${beneficiario} AND "venueId" = ${venueId} FOR UPDATE`
  }
  const saldo = Math.max(0, cliente?.loyaltyPoints ?? 0)
  // 🔴 D27 (25-nov): un vencimiento se lleva TODO el saldo (es por inactividad), así que los puntos de una venta anterior a él ya no
  // están: quitarlos otra vez se llevaría los de compras nuevas (Codex r1 #1). Se pregunta con la fila del cliente ya tomada, que es la
  // que el vencimiento toma para escribir: o éste ve el EXPIRE, o el vencimiento ve esta reversa. La fila se escribe igual (en 0): la
  // usan el recorrido de los cambios y la suma de lo ya devuelto.
  const yaVencieron =
    tocaba > 0 &&
    !!(await tx.loyaltyTransaction.findFirst({
      // Sólo los vencimientos de todo el saldo (los de antes eran parciales, Codex r3 #1), y estrictamente DESPUÉS del EARN: un cliente
      // sólo vence si no tuvo actividad desde el límite, así que todo EARN que se llevó es anterior al límite y el EXPIRE (escrito después
      // del límite) es estrictamente posterior. Un EARN que llega después del vencimiento tiene fecha igual o mayor y conserva sus puntos
      // para la reversa: un empate de milisegundo nunca perdona una compra nueva (Codex r3 #2, r5 #4).
      where: { customerId: beneficiario, type: LoyaltyTransactionType.EXPIRE, wholeBalance: true, createdAt: { gt: earn.createdAt } },
      select: { id: true },
    }))
  const quitados = yaVencieron ? 0 : Math.min(tocaba, saldo)

  const venta = `la venta ${earn.order?.orderNumber ?? orderId}`
  const completo = deLaVenta(devuelto).gte(base.cobrado) && base.cobrado.gt(0)
  const reason =
    (deLaVenta(devuelto).isZero()
      ? `Reembolso de lo que se cobró de más en ${venta}`
      : completo
        ? `Reembolso completo de ${venta}`
        : `Reembolso parcial de ${venta} (devuelto ${pesos(deLaVenta(devuelto))} de ${pesos(base.cobrado)})`) +
    (tocaba === 0
      ? ': los puntos no cambian'
      : yaVencieron
        ? `: tocaba quitar ${tocaba} puntos, pero los puntos de esa venta ya habían vencido`
        : quitados < tocaba
          ? `: tocaba quitar ${tocaba} puntos, pero el cliente sólo tenía ${saldo}: ya había usado el resto`
          : `: se quitan ${quitados} puntos`)
  const staffVenue = devolucion.processedById
    ? await tx.staffVenue.findFirst({ where: { staffId: devolucion.processedById, venueId }, select: { id: true } })
    : null
  await tx.loyaltyTransaction.create({
    data: {
      customerId: beneficiario,
      type: LoyaltyTransactionType.ADJUST,
      points: -quitados,
      orderId,
      reason,
      refundPaymentId: devolucion.id,
      createdById: staffVenue?.id,
    },
  })
  if (quitados > 0) await tx.customer.update({ where: { id: beneficiario }, data: { loyaltyPoints: { decrement: quitados } } })
  return { customerId: beneficiario, tocaba, quitados, saldoFinal: saldo - quitados }
}

/**
 * ¿De qué venta salen los puntos? De la que dio los puntos por ese dinero: la orden de la devolución, salvo en lo pagado con crédito de
 * un cambio, cuyo dinero (y sus puntos) son de la venta de la RAÍZ (`origenEconomicoDeDevolucion`, spec 2026-10-20 §6.7).
 */
async function ventaDeLosPuntos(venueId: string, refund: { orderId: string; processorData: Prisma.JsonValue }): Promise<string> {
  // La marca del cambio trae SIEMPRE la raíz; la llave suelta `rootPaymentId` no siempre (la diferencia devuelta por otro medio no la lleva).
  const raiz = marcaDelCambio(refund.processorData)?.rootPaymentId
  const origen = typeof raiz === 'string' ? raiz : origenEconomicoDeDevolucion(refund.processorData)
  if (!origen) return refund.orderId
  const cobro = await prisma.payment.findFirst({ where: { id: origen, venueId }, select: { orderId: true } })
  return cobro?.orderId ?? refund.orderId
}

/** Idempotente y sin lanzar por no encontrar nada: la mayoría de las ventas devueltas no dieron puntos. Un error real lo reintenta el efecto. */
export async function quitarPuntosPorReembolso(venueId: string, refundPaymentId: string): Promise<void> {
  const refund = await prisma.payment.findFirst({
    where: { id: refundPaymentId, venueId, type: PaymentType.REFUND, status: 'COMPLETED' },
    select: {
      id: true,
      amount: true,
      orderId: true,
      processorData: true,
      processedById: true,
      reopenedAmount: true,
      order: { select: { workOrderId: true } },
    },
  })
  // Devolver sólo la propina no toca los puntos: la propina nunca los dio.
  if (!refund?.orderId || refund.amount.isZero()) return
  // El abono de un encargo que se devolvió mientras debía nunca dio puntos: los dará al liquidar. Esto puede correr después de eso.
  if (refund.order?.workOrderId && refund.reopenedAmount?.greaterThan(0)) return
  // El gemelo del crédito no es dinero que salió (un cambio parejo conserva sus puntos). Normalmente ni siquiera encola; por si acaso.
  if (marcaDelCambio(refund.processorData)?.role === EXCHANGE_REFUND_ROLE.CREDIT) return
  // hz:433063d4:D18: en una cuenta con paquete, una por importe o que sólo nombra el paquete no quita puntos. Sale sin escribir su fila de
  // reversa, así que tampoco suma en lo ya devuelto que lee la siguiente (`reversaEnTx`).
  const renglonesDePaquete = await renglonesDePaqueteDeLaCuenta(prisma, refund.orderId)
  if (!devolucionQuitaLealtad({ refundedItems: articulosDeLaDevolucion(refund.processorData), renglonesDePaquete })) return

  const orderId = await ventaDeLosPuntos(venueId, { orderId: refund.orderId, processorData: refund.processorData })
  const movimiento = await withDeadlockRetry(
    async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${orderId}))`
      return reversaEnTx(tx, venueId, orderId, refund)
    },
    { etiqueta: 'quitarPuntosPorReembolso', ...PRESUPUESTO_DE_LA_LEALTAD_DE_LA_VENTA },
  )
  if (!movimiento) return

  void logAction({
    staffId: refund.processedById,
    venueId,
    action: 'LOYALTY_POINTS_REVERSED_BY_REFUND',
    entity: 'Customer',
    entityId: movimiento.customerId,
    data: { orderId, refundPaymentId, tocaba: movimiento.tocaba, quitados: movimiento.quitados, saldoFinal: movimiento.saldoFinal },
  })
}

/**
 * Los puntos llegaron DESPUÉS de un cambio (el otorgamiento falló y lo terminó el reconciliador, o el cliente se ligó tarde): la reversa
 * de la diferencia devuelta o de la cadena ya corrió sin encontrar nada, y `ventaTieneReembolso` no frena el otorgamiento porque un cambio
 * no le quita la lealtad a la venta original. Esto las pone al corriente, en la MISMA transacción del EARN y bajo su candado, para que la
 * venta siga dando puntos sólo sobre lo que no regresó. Quien llama sólo entra si la venta tuvo un cambio: no es el camino de cada cobro.
 *
 * hz:433063d4:D18: en una cuenta con paquete también cuentan todas, sin preguntar: la diferencia de un cambio nombra siempre lo que
 * regresó, que nunca es el paquete, y la cadena devuelve la venta nueva, que nunca trae uno.
 */
export async function quitarDevolucionesDelCambioEnTx(tx: TxConReintento, venueId: string, orderId: string): Promise<void> {
  // Por páginas y hasta que no quede ninguna: cada reversa escrita sale sola de la consulta (`NOT EXISTS`). Sin el gemelo del crédito ni
  // lo que sólo devolvió propina. La raíz, en SQL: lo devuelto en la venta nueva de un cambio también viene de los cobros de ésta.
  for (;;) {
    const pendientes = await tx.$queryRaw<Devolucion[]>`
      SELECT d.id, d.amount, d."processedById" FROM "Payment" d
      WHERE d."venueId" = ${venueId} AND d.type = 'REFUND' AND d.status = 'COMPLETED' AND d.amount <> 0
        AND d."processorData"->'exchange'->>'role' <> ${EXCHANGE_REFUND_ROLE.CREDIT}
        AND d."processorData"->'exchange'->>'rootPaymentId' IN (SELECT c.id FROM "Payment" c WHERE c."venueId" = ${venueId} AND c."orderId" = ${orderId})
        AND NOT EXISTS (SELECT 1 FROM "LoyaltyTransaction" lt WHERE lt."refundPaymentId" = d.id)
      ORDER BY d.id LIMIT ${PAGINA_DE_DEVOLUCIONES_DEL_CAMBIO}`
    if (pendientes.length === 0) return
    for (const d of pendientes) {
      // Sin EARN, nada que poner al corriente (y estas filas seguirían saliendo).
      if (!(await reversaEnTx(tx, venueId, orderId, d))) return
    }
  }
}
