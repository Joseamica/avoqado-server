/**
 * Etapa 3 del KDS — el SERVIDOR arma las comandas de pantalla (spec 2026-09-27 §1-§3).
 *
 * Una comanda se identifica por su FOLIO (`KdsOrder.sourceKey`): quien llega primero crea la fila —el servidor al
 * armarla, la caja al marcar «salió en papel», la pantalla al marcar LISTO sin red— y los demás se juntan. El armado
 * de una orden corre bajo un candado de Postgres por orden: dos armados a la vez (el gancho del cobro y el POST de
 * una app vieja) no duplican platillos.
 */
import { createHash, randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { getContext } from '../../observability/executionContext'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { toKdsModifierLabels } from './kdsModifierLabels'
import { cocinaEnPantalla, estacionesDelNegocio } from './kitchenDisplayStations'
import { nombreEnCocina } from './nombreEnCocina'
import { origenDeLaDiferencia, planKitchenTickets, type KitchenLine } from './kitchenTicketPlanning'
import { horaPorPieza, initialPreparation, parsePreparation, PREPARATION_VERSION, recalculoDeComanda } from './kitchenPreparation'
import { ConflictError } from '../../errors/AppError'
import { parseServiceCourseSnapshot } from '../service-courses/serviceCourseContract'
import { marcaCreible } from '../shared/horaRealDelAparato'
import { esCuentaDeUnaLlegada } from '../reservation/reservationPrepaymentPredicates'
import { esRenglonDeVale } from '../shared/renglonDeVale'
import { seCocinaConElPrimerPago } from '../shared/porCobrar'
import { FOLIO_CERRADO, cobradoATiempoEnTx } from '../shared/cuentaCancelada'
import { retenidaHastaLlegada } from '../online-ordering/alLlegar/visibilidad'
import { esperasDeSalida, notaDeSalida } from '../online-ordering/salida/tocaPreparar'

export type KitchenTrigger = 'PAID' | 'ROUND' | 'LEGACY_POST' | 'SWEEP'
export type KitchenMarkAction = 'BUMP' | 'FALLBACK_PRINTED'

/** Renglones por página: recorrer la cuenta completa sin una lectura sin tope. */
const MAX_RENGLONES = 500
/**
 * S9 v5 (B4): holgura del reloj al comparar «tocado desde T» en un folio sellado. Sólo empuja hacia MANDAR (lo de BASE), nunca hacia
 * perder una unidad nueva: un empate, un renglón escrito en la misma transacción o un reloj que retrocede cuentan como «tocado».
 */
const HOLGURA_DE_RELOJ_MS = 5_000
/** Los `OrderSource` que pone la ingesta de reparto (`deliveryOrderIngestion.service.ts`). */
const ORIGENES_DE_AGREGADOR = new Set<string>(['UBER_EATS', 'RAPPI', 'DIDI_FOOD', 'DELIVERY_PLATFORM'])

export async function authorKitchenTickets(params: {
  venueId: string
  orderId: string
  trigger: KitchenTrigger
}): Promise<{ ticketIds: string[] }> {
  const { venueId, orderId, trigger } = params
  const startedAt = new Date()
  // Antes de cualquier `await`: a veces nadie espera este armado y el siguiente intento de la cola estrena el suyo. Sólo el de un cobro:
  // lo de una ronda ya trae su hora en cada renglón, y lo que aquí no la traiga es de otro aparato.
  const cobradoEn = trigger === 'PAID' ? getContext()?.toque?.hora : null

  const { routing, screens, sinComanda } = await estacionesDelNegocio(venueId)
  const preparationLine = await prisma.orderItem.findFirst({
    where: { order: { id: orderId, venueId }, serviceCourse: { path: ['preparationVersion'], equals: PREPARATION_VERSION } },
    select: { id: true },
  })
  // New POS work persists its progress even when a station uses paper, without backfilling legacy sales.
  // «No lleva comanda» nunca es pantalla, tampoco en la preparación por producto.
  const preparationScreens = preparationLine
    ? [...routing.activeStationIds].filter(id => !sinComanda.has(id)).map(id => ({ id, since: new Date(0) }))
    : screens
  if (preparationScreens.length === 0 && !preparationLine) {
    await limpiarMarca(venueId, orderId, startedAt)
    return { ticketIds: [] }
  }

  const order = await prisma.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      externalId: true,
      tableId: true,
      type: true,
      source: true,
      status: true,
      originSystem: true,
      deliveryChannelLinkId: true,
      reservationId: true,
      payLater: true,
      // Los mismos que cuentan en `PAGO_DE_LA_VENTA` (`stockCountBase.ts`).
      payments: {
        where: { status: { in: ['COMPLETED', 'REFUNDED'] }, amount: { gt: 0 } },
        select: { clientCreatedAt: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 2,
      },
    },
  })
  if (!order) return { ticketIds: [] }
  // El reparto de AGREGADOR arma su propia comanda al ingerir (una «Entrega» del propio POS sí se arma aquí); y
  // SoftRestaurant tiene su propio flujo; una venta cancelada no se cocina (el barrido llega hasta 15 min tarde).
  // 🔴 Los vales por área NO saltan la orden entera: una cuenta puede mezclar renglones de vale con productos
  // sueltos (2 cervezas fuera del vale), y esos sueltos sí deben llegar a la pantalla — se filtran por RENGLÓN
  // dentro de la transacción (`areaTicketLineId`), no por `order.areaTicketCode` (I1, revisión final fase 3.3).
  const integrada = order.source === 'POS' && Boolean(order.externalId?.trim())
  const deAgregador =
    Boolean(order.deliveryChannelLinkId) || order.originSystem === 'DELIVERY_PLATFORM' || ORIGENES_DE_AGREGADOR.has(order.source)
  const cancelada = order.status === 'CANCELLED' || order.status === 'DELETED'
  if (deAgregador || cancelada || integrada) {
    await limpiarMarca(venueId, orderId, startedAt)
    return { ticketIds: [] }
  }
  const hadDisplay = await cocinaEnPantalla(venueId)
  // Si su armado falló y la arma otro pago, su hora sigue siendo la del primero. Con un solo pago no se mira: trae la hora del toque o, si la
  // rescata el barrido, la de su marca (cuándo llegó al servidor); la que guarda el pago es la del reloj del aparato, que puede ir corrido.
  const enPartes = seCocinaConElPrimerPago(order) && order.payments.length === 2
  const primerPago = enPartes ? (order.payments[0].clientCreatedAt ?? order.payments[0].createdAt) : null

  const ticketIds = await prisma.$transaction(async tx => {
    const venue = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Venue" WHERE id=${venueId} FOR KEY SHARE`
    if (!venue.length) return [] as string[]
    // Mismo candado que `withDeliveryOrderLock`, con otro prefijo: Postgres lo suelta al terminar la tx.
    await tomarCandadoDeComandas(tx, orderId)
    // Y el de la orden ANTES de tocar renglones: comandas → orden → renglones, el orden de todos los escritores. Sin él el
    // armado bloqueaba renglones y luego esperaba la orden, al revés de quien ya la tiene y espera esos renglones.
    if (!(await lockExistingOrderForPayment(tx, { venueId, orderId }))) return [] as string[]
    // Se relee DENTRO del candado: una anulación que ganó la carrera ya retiró sus comandas y no hay que revivirlas.
    const vigente = await tx.order.findFirst({
      where: { id: orderId, venueId },
      select: {
        table: { select: { number: true } },
        kitchenPendingAt: true,
        status: true,
        loyaltySaleAt: true,
        onlineOrder: {
          select: {
            id: true,
            status: true,
            salidaDeReservaId: true,
            arrivedAt: true,
            pickupDeadlineAt: true,
            requiresAcceptance: true,
            createdAt: true,
            expiredAt: true,
            cancelledAt: true,
            cancelledBy: true,
            rejectedAt: true,
            refundRequestedAt: true,
            refundedAt: true,
          },
        },
      },
    })
    if (!vigente || vigente.status === 'CANCELLED' || vigente.status === 'DELETED') return [] as string[]
    // D661 (Task 5): con la devolución reservada («Devolviendo…») o hecha («Devuelto») no se arma comanda NUEVA; la marca se limpia con
    // la guarda de siempre. Si la devolución falla, la transacción que retira la reserva vuelve a dejar la marca y la cocina retoma.
    // Shake al salir (hz:a5bfc2b4:D1): uno de salida todavía sin soltar tampoco, aunque ya se haya pagado y ya toque: lo suelta «aceptar».
    // Ni el que se cerró sin soltarse: si un cobro tardío lo salda, también lo suelta «aceptar».
    // hz:be9ff982:D1: ni NINGÚN `AWAITING_ARRIVAL`, sea de salida o pagado con tarjeta al llegar, aunque alguien haya puesto la marca. Ni el
    // pagado que nunca llegó y el dueño cerró con «Ya se entregó» (`retenidaHastaLlegada`).
    const oo = vigente.onlineOrder
    const sinSoltar =
      oo?.status === 'AWAITING_ARRIVAL' ||
      (!!oo?.salidaDeReservaId && !oo.arrivedAt && (oo.status === 'PENDING_ACCEPTANCE' || FOLIO_CERRADO.includes(oo.status)))
    if (oo?.refundRequestedAt || oo?.refundedAt || sinSoltar || retenidaHastaLlegada(oo)) {
      await tx.order.updateMany({
        where: { id: orderId, venueId, kitchenPendingAt: { lte: startedAt } },
        data: { kitchenPendingAt: null },
      })
      return [] as string[]
    }
    // 🔴 S9 v5 (B4, D3 «en duda, manda»): un folio «Nadie» que se anuló alguna vez (el sello de A0) sólo NO se arma si ningún renglón se
    // creó ni se modificó desde T − 5 s (T = la menor de sus fechas de cierre): es dinero tardío sobre lo que ya existía al anular. Si la
    // cajera tocó algo (agregó, subió una cantidad, una cortesía), se arma exactamente como hoy, aunque repita lo viejo (deuda E, BASE).
    // Una edición después de T espera el candado de la orden que soltó la anulación; `@updatedAt` y T leen el mismo reloj (una instancia).
    // Regla C (founder, 10-nov): si la caja lo cobró ANTES de la fecha exacta de su cierre (`cobradoATiempoEnTx`), no es dinero tardío:
    // se arma como un folio pagado a tiempo, sin preguntar por renglones. Al que esperó y ya se soltó (a la salida de su clase, o
    // porque la clienta llegó) no le cuenta un cierre de antes.
    const soltadoEn = oo?.arrivedAt ?? null
    const fechas =
      oo?.requiresAcceptance === false
        ? [oo.expiredAt, oo.cancelledAt, oo.rejectedAt].filter((d): d is Date => d != null && !(soltadoEn && d <= soltadoEn))
        : []
    const aTiempo =
      oo != null &&
      fechas.length > 0 &&
      (await cobradoATiempoEnTx(tx, { venueId, orderId, folio: oo, horaDelCobro: vigente.loyaltySaleAt }))
    if (fechas.length > 0 && !aTiempo) {
      const desde = new Date(Math.min(...fechas.map(d => d.getTime())) - HOLGURA_DE_RELOJ_MS)
      const tocado = await tx.orderItem.findFirst({
        where: { orderId, OR: [{ createdAt: { gte: desde } }, { updatedAt: { gte: desde } }] }, // índice [orderId]
        select: { id: true },
      })
      if (!tocado) {
        // Nada que cocinar: la marca se limpia con la guarda de siempre (una ronda que entró en medio la conserva).
        await tx.order.updateMany({
          where: { id: orderId, venueId, kitchenPendingAt: { lte: startedAt } },
          data: { kitchenPendingAt: null },
        })
        return [] as string[]
      }
    }

    // Uno de salida ya suelto dice, en el primer renglón de cada comanda, qué hay que revisar y para qué salida es. Los demás no leen nada.
    const espera = oo ? (await esperasDeSalida(tx, [{ ...oo, venueId, orderId }])).get(oo.id) : undefined
    let cursor: string | undefined
    let rondaSinComanda = false
    const ids = new Set<string>()
    /** Comandas que nacieron en ESTE armado: las únicas que reciben platillos (hz:dcc49fe5:D1 · Codex r4 B10/B13, r5). */
    const creadas = new Set<string>()
    while (true) {
      const renglones = await tx.orderItem.findMany({
        where: { orderId },
        select: {
          id: true,
          productId: true,
          productName: true,
          quantity: true,
          notes: true,
          externalId: true,
          sentToKitchenAt: true,
          sentAt: true,
          createdAt: true,
          serviceCourse: true,
          orderPromotionId: true,
          areaTicketLineId: true,
          releasedAreaTicketLineId: true,
          giftCardId: true,
          creditPackId: true,
          weightQuantity: true,
          weightUnit: true,
          product: { select: { name: true, categoryId: true, printStationId: true, category: { select: { printStationId: true } } } },
          modifiers: { select: { name: true, quantity: true, notes: true, modifier: { select: { name: true } } } },
        },
        orderBy: [{ sequence: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        take: MAX_RENGLONES,
      })
      if (renglones.length === 0) break
      cursor = renglones[renglones.length - 1].id
      // Vale por área (V7): sus renglones traen `areaTicketLineId` y tienen su propio flujo de entrega — se
      // excluyen UNO POR UNO, no toda la orden, porque una cuenta puede mezclar el vale con productos sueltos
      // (I1, revisión final fase 3.3). Si TODOS los renglones son de vale no queda nada que cocinar aquí: se
      // limpia la marca igual que antes, o el barrido dispara un 🚨 falso a los 15 min.
      // Tarjetas de regalo (spec § 4.4): una línea de tarjeta no se cocina. Si no queda nada, la marca se limpia igual.
      // D1: el renglón de un vale que se volvió a cobrar en otra cuenta tampoco se cocina aquí (`esRenglonDeVale`).
      // hz:433063d4:D18: cualquier renglón de un paquete de clases (`creditPackId`: el del folio de la tienda y también el que vende el
      // POS) no se cocina, igual que una tarjeta de regalo; si es lo único de la cuenta, la marca se limpia igual. Un renglón sin
      // producto ya quedaba fuera del plan de comandas: este filtro lo dice explícito, y la prueba de cocina fija el comportamiento.
      const normales = renglones.filter(r => !esRenglonDeVale(r) && !r.giftCardId && !r.creditPackId)
      if (normales.length === 0) continue

      // Cuántas unidades de cada renglón ya están en comandas (hz:dcc49fe5:D1): la caja puede subir la cantidad de un renglón ya
      // mandado y sólo debe salir la diferencia. Un grupo por renglón: a lo más MAX_RENGLONES, sin truncar filas.
      const enComandas = await tx.kdsOrderItem.groupBy({
        by: ['orderItemId'],
        where: { orderItemId: { in: normales.map(r => r.id) }, kdsOrder: { venueId } },
        _sum: { quantity: true },
      })
      const sentUnits = new Map<string, number>()
      for (const g of enComandas) if (g.orderItemId && g._sum.quantity) sentUnits.set(g.orderItemId, g._sum.quantity)
      // Una comanda con preparación por producto la lleva para TODOS sus renglones, aunque el renglón no la pida (Codex r2 #2).
      const conPreparacion = sentUnits.size
        ? await tx.kdsOrderItem.groupBy({
            by: ['orderItemId'],
            where: { orderItemId: { in: [...sentUnits.keys()] }, kdsOrder: { venueId, preparationVersion: PREPARATION_VERSION } },
            _count: { _all: true },
          })
        : []
      const preparationLineIds = new Set(conPreparacion.map(g => g.orderItemId).filter((id): id is string => Boolean(id)))

      const lines: KitchenLine[] = normales.map(r => ({
        id: r.id,
        productId: r.productId,
        categoryId: r.product?.categoryId ?? null,
        productStationId: r.product?.printStationId ?? null,
        categoryStationId: r.product?.category?.printStationId ?? null,
        // Codex 3.6 (S6): la venta por peso lleva `quantity = 1`; sin el peso la cocina no sabe cuánto servir.
        productName: nombreEnCocina(r.productName ?? r.product?.name ?? 'Producto', r.weightQuantity, r.weightUnit),
        quantity: r.quantity,
        // D40: con la nota de cada parte, debajo de su parte en la cocina.
        modifiers: toKdsModifierLabels(
          r.modifiers.map(m => ({ name: m.name ?? m.modifier?.name ?? null, quantity: m.quantity, notes: m.notes })),
        ),
        notes: r.notes,
        externalId: r.externalId,
        sentToKitchenAt: r.sentToKitchenAt,
        sentAt: r.sentAt,
        createdAt: r.createdAt,
        serviceCourse: r.serviceCourse,
        orderPromotionId: r.orderPromotionId,
      }))

      // hz:nube0000:na59c6c6: en la cuenta de una cita el sello dice «va en papel» (`esperaAlCobroEnLaCita`): ni el barrido lo repite.
      const deCita = esCuentaDeUnaLlegada(order)
      const soloSinEnviar = deCita || trigger === 'PAID' || trigger === 'LEGACY_POST'
      const entrada = {
        order: { id: order.id, externalId: order.externalId, tableId: order.tableId },
        lines,
        sentUnits,
        preparationLineIds,
        routing,
        screens: preparationScreens.length ? preparationScreens : [{ id: 'none', since: new Date(0) }],
        stampedAt: startedAt,
        liberadoEn: oo?.arrivedAt ?? undefined,
        sinComanda,
      }
      const plans = planKitchenTickets({ ...entrada, soloSinEnviar })
      // El pago no arma rondas ya enviadas, pero si una se quedó sin comanda (su gancho falló) la marca se queda:
      // sin ella el barrido ya no la ve nunca (Codex 3.6).
      rondaSinComanda ||=
        !deCita &&
        soloSinEnviar &&
        planKitchenTickets({ ...entrada, soloSinEnviar: false }).some(p => p.lines.some(l => l.sentToKitchenAt && !sentUnits.has(l.id)))

      for (const plan of plans) {
        const preparationVersion = plan.lines.some(
          l => parseServiceCourseSnapshot(l.serviceCourse)?.preparationVersion === PREPARATION_VERSION,
        )
          ? PREPARATION_VERSION
          : 0
        // La hora de su renglón, lo arme quien lo arme; si no la trae (venta de mostrador), la del cobro: el primero, si se pagó en partes y
        // nada había salido (lo que sale después de la primera comanda se agregó después). A lo sumado a un renglón que ya tenía comanda no le
        // toca ninguna de las dos: las cantidades sólo se suben en línea.
        const [l] = plan.lines
        const alLlegar = vigente.kitchenPendingAt ?? startedAt
        const alCobrar = cobradoEn ?? alLlegar
        const sentAt = sentUnits.has(l.id)
          ? alLlegar
          : (l.sentAt ?? l.sentToKitchenAt ?? (primerPago && !sentUnits.size && primerPago < alCobrar ? primerPago : alCobrar))
        const cabecera = {
          venueId,
          stationId: plan.stationId,
          orderId,
          orderNumber: order.orderNumber,
          orderType: order.type,
          preparationVersion,
          sentAt,
          tableNumber: vigente.table?.number ?? null,
          hadDisplay,
        }
        // 🔴 hz:dcc49fe5:D1 · Codex r4 B10/B13 y r5: una comanda que YA existía (de un armado anterior o de una marca que llegó antes)
        // nunca recibe platillos nuevos. Pudo terminarse o salir en papel, y una marca (LISTO sin red, «salió en papel») la cierra sin
        // este candado y sin decir qué cubría: lo agregado quedaría escondido. Lo de este armado sale en una comanda nueva y visible
        // (el folio de su diferencia), aunque repita algo que la marca ya cubría («en duda, manda»). Así es cada envío en Square.
        let kdsOrderId = await cabeceraPorFolio(tx, { ...cabecera, sourceKey: plan.sourceKey }, creadas)
        let lista: Date | null = null
        if (!creadas.has(kdsOrderId)) {
          // La que no tiene platillos la dejó una marca que subió antes que esta venta (hz:nube0000:na45839e): el historial ya sabe a qué hora
          // quedó lista o salió en papel; se lee antes de quitarla. Con platillos no se sabe si cubría lo nuevo. En mostrador todo comparte
          // folio: lo que se agrega después no hereda una hora anterior a la suya (`marcaCreible`).
          const marca = await tx.kdsOrder.findFirst({
            where: { id: kdsOrderId, venueId, items: { none: {} } },
            select: { completedAt: true, paperAt: true },
          })
          if (!preparationVersion) lista = marcaCreible(marca?.completedAt, sentAt)
          const paperAt = marcaCreible(marca?.paperAt, sentAt)
          // hz:74e85c6b:D2: salvo la cabecera VACÍA que dejó un «salió en papel» que llegó antes que su venta, si ésta se prepara por
          // producto: ahí la marca ya no esconde nada (sólo toca `preparationVersion: 0`) y la pantalla ya tiene la comanda por el WiFi
          // del local. Se quita y la comanda nace con SU folio; con otro, la cocina la veía dos veces y perdía lo que ya había marcado.
          const { count: vacia } = preparationVersion
            ? await tx.kdsOrder.deleteMany({ where: { id: kdsOrderId, venueId, status: 'NEW', items: { none: {} } } })
            : { count: 0 }
          const sourceKey = vacia ? plan.sourceKey : `${origenDeLaDiferencia(order, startedAt)}:${plan.stationId ?? 'none'}`
          kdsOrderId = await cabeceraPorFolio(tx, { ...cabecera, sourceKey, paperAt }, creadas)
          // Sólo si ese folio ya existía de otro armado en el mismo milisegundo: se revierte todo y el barrido reintenta con otro sello.
          if (!creadas.has(kdsOrderId)) throw new ConflictError('La comanda nueva ya existía.', 'KDS_FOLIO_CONFLICT')
        }
        const alNacer = (l: KitchenLine) => initialPreparation(l.quantity, parseServiceCourseSnapshot(l.serviceCourse)?.kind ?? 'IMMEDIATE')
        await tx.kdsOrderItem.createMany({
          data: plan.lines.map((l, i) => ({
            kdsOrderId,
            productName: l.productName,
            quantity: l.quantity,
            modifiers: l.modifiers.length ? JSON.stringify(l.modifiers) : null,
            notes: i === 0 ? notaDeSalida(espera, oo?.arrivedAt ?? null, l.notes) : l.notes,
            orderItemId: l.id,
            productId: l.productId,
            categoryId: l.categoryId,
            externalLineId: l.externalId,
            serviceCourse: l.serviceCourse == null ? Prisma.DbNull : (l.serviceCourse as Prisma.InputJsonValue),
            orderPromotionId: l.orderPromotionId ?? null,
            preparation: preparationVersion ? (alNacer(l) as Prisma.InputJsonValue) : Prisma.DbNull,
            // Lo que no nace retenido está suelto desde que entró.
            releasedTimes: preparationVersion ? horaPorPieza(sentAt, l.quantity - alNacer(l).HELD) : [],
            readyTimes: lista ? horaPorPieza(lista, l.quantity) : [],
          })),
        })
        ids.add(kdsOrderId)
        if (plan.toStamp.length > 0) {
          await tx.orderItem.updateMany({
            where: { id: { in: plan.toStamp }, sentToKitchenAt: null },
            data: { sentToKitchenAt: startedAt },
          })
        }
      }
    }

    // Sólo si nadie la volvió a poner mientras se armaba (una ronda que entró en medio).
    if (!rondaSinComanda) {
      await tx.order.updateMany({
        where: { id: orderId, venueId, kitchenPendingAt: { lte: startedAt } },
        data: { kitchenPendingAt: null },
      })
    }
    return [...ids]
  }, ORDER_LOCK_WAIT_BUDGET)

  if (ticketIds.length > 0) {
    logger.info('[KDS] comandas de pantalla armadas', { venueId, orderId, trigger, comandas: ticketIds.length })
  }
  return { ticketIds }
}

/**
 * Después del commit del cobro o de la ronda. NUNCA lanza: si falla, la marca `kitchenPendingAt` queda puesta y el
 * barrido la arma en el siguiente minuto.
 */
export async function armarComandasTrasCommit(venueId: string, orderId: string, trigger: KitchenTrigger): Promise<void> {
  try {
    await authorKitchenTickets({ venueId, orderId, trigger })
  } catch (error) {
    logger.error('[KDS] la comanda de pantalla no se armó tras el commit; el barrido la reintenta', {
      venueId,
      orderId,
      trigger,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Una marca que llega sin red: la pantalla marcó LISTO, o la caja imprimió la comanda en papel de respaldo.
 * Funciona ANTES o DESPUÉS de que el servidor arme la comanda: si no existe, deja la cabecera con el folio y la
 * marca. Esa cabecera nunca recibe platillos: el armado los manda en otra comanda, que hereda la hora.
 */
export async function markKitchenTicket(a: {
  venueId: string
  sourceKey: string
  stationId: string | null
  action: KitchenMarkAction
  label: string | null
  at: Date
  /** hz:2eb4740a:D9: «salió en papel» de quien sólo ve cuentas: queda en el historial y la cocina la sigue viendo. */
  soloNota?: boolean
}): Promise<void> {
  if (a.soloNota) return anotarPapel(a)
  const stationId = a.stationId
    ? ((await prisma.printStation.findFirst({ where: { id: a.stationId, venueId: a.venueId }, select: { id: true } }))?.id ?? null)
    : null
  await prisma.kdsOrder.createMany({
    data: [
      {
        venueId: a.venueId,
        sourceKey: a.sourceKey,
        printStationId: stationId,
        orderNumber: a.label?.trim().slice(0, 40) || '—',
        orderType: 'DINE_IN',
        status: 'NEW',
        // Con su hora desde que nace: la venta se puede armar antes de las sentencias de abajo.
        completedAt: a.action === 'BUMP' ? a.at : undefined,
        paperAt: a.action === 'FALLBACK_PRINTED' ? a.at : undefined,
      },
    ],
    skipDuplicates: true,
  })
  if (a.action === 'BUMP') {
    await prisma.kdsOrder.updateMany({
      where: { venueId: a.venueId, sourceKey: a.sourceKey, preparationVersion: 0, status: { not: 'COMPLETED' } },
      // A legacy whole-ticket BUMP cannot complete or deliver new product-level work.
      data: { status: 'COMPLETED', completedAt: a.at },
    })
    return
  }
  // «Salió en papel»: sólo si nadie la empezó en una pantalla. Lo que la cocina ya tomó no se esconde.
  await prisma.kdsOrder.updateMany({
    where: { venueId: a.venueId, sourceKey: a.sourceKey, preparationVersion: 0, status: 'NEW', fallbackPrintedAt: null },
    data: { fallbackPrintedAt: a.at },
  })
  // Y siempre, también con tiempos, para el historial (hz:nube0000:na45839e).
  await anotarPapel(a)
}

/** SQL crudo: no mueve `updatedAt`, el último cambio para el archivo de la madrugada; una marca que sube tarde dejaría la comanda otro día
 * en la pantalla. */
async function anotarPapel(a: { venueId: string; sourceKey: string; at: Date }): Promise<void> {
  await prisma.$executeRaw`UPDATE "KdsOrder" SET "paperAt" = ${utcTs(a.at)}
    WHERE "venueId" = ${a.venueId} AND "sourceKey" = ${a.sourceKey} AND "paperAt" IS NULL`
}

async function cabeceraPorFolio(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    sourceKey: string
    stationId: string | null
    orderId: string
    orderNumber: string
    orderType: string
    preparationVersion: number
    sentAt: Date
    tableNumber: string | null
    hadDisplay: boolean
    paperAt?: Date | null
  },
  creadas: Set<string>,
): Promise<string> {
  const [creada] = await tx.kdsOrder.createManyAndReturn({
    data: [
      {
        venueId: a.venueId,
        sourceKey: a.sourceKey,
        printStationId: a.stationId,
        orderId: a.orderId,
        orderNumber: a.orderNumber,
        orderType: a.orderType,
        status: 'NEW',
        preparationVersion: a.preparationVersion,
        sentAt: a.sentAt,
        tableNumber: a.tableNumber,
        hadDisplay: a.hadDisplay,
        paperAt: a.paperAt,
      },
    ],
    skipDuplicates: true,
    select: { id: true },
  })
  if (creada) {
    creadas.add(creada.id)
    return creada.id
  }
  const existente = await tx.kdsOrder.findUniqueOrThrow({
    where: { venueId_sourceKey: { venueId: a.venueId, sourceKey: a.sourceKey } },
    select: { id: true, orderId: true },
  })
  // 🔴 Codex r3 #1: nunca se le suman platillos a la comanda de OTRA cuenta (si ya se terminó, saldrían escondidos). Pasa si un
  // renglón movido de cuenta trae el folio de su ronda, o con una marca rara. Se arma en un folio propio de esta cuenta, fijo para
  // que un reintento se junte con él y de largo fijo para que su LISTO sin red se acepte.
  if (existente.orderId && existente.orderId !== a.orderId) {
    const propio = `order:${a.orderId}:otra:${createHash('sha256').update(a.sourceKey).digest('hex').slice(0, 16)}`
    if (a.sourceKey === propio) throw new ConflictError('La comanda choca con la de otra cuenta.', 'KDS_FOLIO_CONFLICT')
    logger.warn('[KDS] el folio ya es de otra cuenta; la comanda sale en uno propio', {
      venueId: a.venueId,
      orderId: a.orderId,
      otraCuenta: existente.orderId,
    })
    return cabeceraPorFolio(tx, { ...a, sourceKey: propio }, creadas)
  }
  // Una MARCA llegó antes: se le pone la venta. Su estado y su «en papel» son pegajosos y no se tocan.
  if (!existente.orderId) {
    await tx.kdsOrder.update({
      where: { id: existente.id },
      data: { orderId: a.orderId, orderNumber: a.orderNumber, orderType: a.orderType, printStationId: a.stationId },
    })
  }
  // Ya no recibe platillos (ni se reabre por una ronda con tiempos): el armado los manda en una comanda nueva.
  return existente.id
}

async function limpiarMarca(venueId: string, orderId: string, startedAt: Date): Promise<void> {
  // `orderId` puede venir de un request del cliente (el POST legado, Tarea 8): siempre acotado al venue.
  await prisma.order.updateMany({ where: { id: orderId, venueId, kitchenPendingAt: { lte: startedAt } }, data: { kitchenPendingAt: null } })
}

/**
 * El candado del armado de comandas de UNA orden (Postgres lo suelta al terminar la tx). Quien lo tome junto con el de la
 * orden lo toma PRIMERO: comandas → orden, el orden del armado.
 */
export async function tomarCandadoDeComandas(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kds-order:${orderId}`}, 0))::text`
}

/**
 * hz:e82938e1:D40 (Codex d40-r4 #1 y r5): el actor de una anulación se aparta (`FOR KEY SHARE`) al INICIO de la transacción, antes
 * que los candados de cocina y que la cuenta. El retiro escribe la bitácora con su `staffId`, y esa llave foránea esperaba a un
 * borrado físico del mismo empleado, que a su vez esperaba la cuenta o la sesión que la anulación ya tenía: bloqueo mutuo. Primero
 * la SUCURSAL y luego el empleado (r5): es el orden de la limpieza de demos (sucursal → empleado), y el borrado de personal
 * (empleado → cuentas) no toca la sucursal; con el empleado primero, la anulación y la limpieza de un demo se esperaban al revés.
 * `FOR KEY SHARE` sólo choca con borrar, no con editar. Si el empleado ya no existe, devuelve `undefined` y la anulación sigue sin
 * actor en la bitácora: nunca se revierte por eso.
 */
export async function apartarActorDeLaAnulacion(
  tx: Prisma.TransactionClient,
  venueId: string,
  staffId?: string | null,
): Promise<string | undefined> {
  if (!staffId) return undefined
  await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${venueId} FOR KEY SHARE`
  const filas = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Staff" WHERE id = ${staffId} FOR KEY SHARE`
  return filas.length > 0 ? staffId : undefined
}

/**
 * Saca de la cocina las comandas de una venta cancelada y las deja en `KdsCancelledOrder`, que sólo lee el historial (hz:nube0000:na45839e).
 * Es una sola sentencia para que, si la cocina la marca en ese momento, cancelar y marcar se esperen y la comanda quede en un solo lugar,
 * con sus productos como estaban. Del cliente no se guarda nada. `soloPendientes`: sin tiempos y sin terminar. Devuelve lo que sacó.
 */
export async function archivarComandasCanceladas(
  tx: Prisma.TransactionClient,
  { venueId, orderId, soloPendientes }: { venueId: string; orderId: string; soloPendientes: boolean },
): Promise<{ kdsOrderIds: string[]; kdsOrderItemIds: string[] }> {
  const canceladas = await tx.$queryRaw<Array<{ id: string; items: Array<{ id: string }> }>>`
    WITH borradas AS (
      DELETE FROM "KdsOrder"
       WHERE "venueId" = ${venueId} AND "orderId" = ${orderId}
         AND (NOT ${soloPendientes} OR (status <> 'COMPLETED' AND "preparationVersion" = 0))
      RETURNING *
    )
    INSERT INTO "KdsCancelledOrder" (id, "venueId", "orderId", "orderNumber", "orderType", "sourceKey", "sentAt", "completedAt", "cancelledAt",
                                     "printStationId", "stationName", "tableNumber", "hadDisplay", items)
    SELECT b.id, b."venueId", b."orderId", b."orderNumber", b."orderType", b."sourceKey", b."sentAt",
           -- La ruta de siempre la regresa de «Listo» sin borrarle la hora.
           CASE WHEN b.status = 'COMPLETED' THEN b."completedAt" END, NOW() AT TIME ZONE 'UTC',
           b."printStationId", b."stationName", b."tableNumber", b."hadDisplay",
           COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM "KdsOrderItem" i WHERE i."kdsOrderId" = b.id), '[]')
      FROM borradas b
    RETURNING id, items`
  return {
    kdsOrderIds: canceladas.map(k => k.id).sort(),
    kdsOrderItemIds: canceladas.flatMap(k => k.items.map(i => i.id)).sort(),
  }
}

/**
 * Anular la cuenta retira de la pantalla de cocina sus comandas NO terminadas: antes la cocina seguía viendo como
 * pendiente una cuenta que ya no existe (Codex 3.6). Toma el candado del armado, así que va AL INICIO de la transacción
 * de la anulación (mismo orden que el armado: candado de comandas → orden). NO va en la fusión de cuentas: ahí los
 * renglones se MUEVEN a la otra cuenta y la comida sigue pedida.
 */
export async function retirarComandasDeVentaAnulada(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  actor: { staffId?: string; reason?: string } = {},
): Promise<{ kdsOrderIds: string[]; kdsOrderItemIds: string[] }> {
  // D3 (hz:381780f0, Codex r1 #1): con los de sus cuentas ligadas, en orden y de entrada. El borrado del panel llega aquí sin ningún
  // candado; tomar el suyo y después el de la original cerraba un ciclo con unir, que ya los toma en orden. Quien ya los tiene
  // (anular, «Anular todo») los vuelve a pedir sin esperar.
  for (const id of (await cuentasDeSusComandas(tx, venueId, orderId)).sort()) await tomarCandadoDeComandas(tx, id)
  // D25: antes de retirar, cada platillo pendiente queda con la cuenta donde vive hoy su renglón (dividir y unir no lo mueven).
  const kdsOrderIds = await ponerComandasConSuCuenta(tx, venueId, orderId)
  const { kdsOrderIds: canceladas, kdsOrderItemIds } = await archivarComandasCanceladas(tx, { venueId, orderId, soloPendientes: true })
  kdsOrderIds.push(...canceladas)
  // New tickets remain a durable history. Cancelling the sale only cancels work still outstanding.
  const tracked = { venueId, orderId, preparationVersion: PREPARATION_VERSION, status: { not: 'COMPLETED' as const } }
  let cursor: string | undefined
  for (;;) {
    const page: Pick<Prisma.KdsOrderItemGetPayload<{}>, 'id' | 'kdsOrderId' | 'quantity' | 'preparation' | 'preparationRevision'>[] =
      await tx.kdsOrderItem.findMany({
        where: { kdsOrder: tracked },
        select: { id: true, kdsOrderId: true, quantity: true, preparation: true, preparationRevision: true },
        orderBy: { id: 'asc' },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      })
    for (const row of page) {
      const before = parsePreparation(row.preparation, row.quantity)
      const after = {
        ...before,
        HELD: 0,
        PENDING: 0,
        PREPARING: 0,
        READY: 0,
        CANCELLED: before.CANCELLED + before.HELD + before.PENDING + before.PREPARING + before.READY,
      }
      const changed = await tx.kdsOrderItem.updateMany({
        where: { id: row.id, preparationRevision: row.preparationRevision, kdsOrder: tracked },
        data: { preparation: after, preparationRevision: { increment: 1 } },
      })
      if (changed.count !== 1) throw new ConflictError('La preparación cambió. Vuelve a revisar la cuenta.', 'PREPARATION_CONFLICT')
      await tx.activityLog.create({
        data: {
          venueId,
          staffId: actor.staffId,
          action: 'KITCHEN_ORDER_CANCEL',
          entity: 'KdsOrderItem',
          entityId: row.id,
          data: { orderId, reason: actor.reason ?? 'Cuenta cancelada', before, after, revision: row.preparationRevision + 1 },
        },
      })
      kdsOrderItemIds.push(row.id)
      if (!kdsOrderIds.includes(row.kdsOrderId)) kdsOrderIds.push(row.kdsOrderId)
    }
    if (page.length < 100) break
    cursor = page[page.length - 1].id
  }
  const anuladaEn = new Date()
  // D17 (Codex r8 #3): la comanda de una cuenta anulada entra a «Recientes» su hora, como entraba por `completedAt`; la que la
  // cocina ya había terminado conserva SU hora (Codex r9 #2).
  // hz:0555ee15:D28: ésas se quedan tachadas en la pantalla hasta «Enterado»; lo que la cocina ya había terminado no se avisa.
  await tx.kdsOrder.updateMany({
    where: { ...tracked, kitchenDoneAt: null },
    data: { kitchenDoneAt: anuladaEn, cancelNoticeAt: anuladaEn },
  })
  await tx.kdsOrder.updateMany({ where: tracked, data: { status: 'COMPLETED', completedAt: anuladaEn } })
  return { kdsOrderIds, kdsOrderItemIds }
}

/**
 * D15: las cuentas dueñas de las comandas (de cualquier estado) que tienen filas de estos renglones, leídas SIN candado, para que
 * quien anula las tome de entrada y en orden (comandas → orden), antes del candado de la orden. ponytail: 1,000 filas; las demás se
 * toman a media transacción en `marcarRenglonesAnuladosEnComandas` (reentrante; un interbloqueo raro lo repite `withDeadlockRetry`).
 */
export async function cuentasDeComandasDeRenglones(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderItemIds: string[],
): Promise<string[]> {
  if (orderItemIds.length === 0) return []
  const filas =
    (await tx.kdsOrderItem.findMany({
      where: { orderItemId: { in: orderItemIds }, removedAt: null, kdsOrder: { venueId } },
      select: { kdsOrder: { select: { orderId: true } } },
      take: 1000,
    })) ?? []
  return [...new Set(filas.map(f => f.kdsOrder.orderId))].filter((id): id is string => Boolean(id))
}

/** Lo que ve la pantalla de cocina delante de un renglón anulado en la caja (las pantallas viejas lo leen en el nombre). */
export const PREFIJO_ANULADO = 'ANULADO · '

/**
 * D15 (Flautas, 20-nov-2026): anular UNO o varios renglones ya enviados (no todos: eso es `retirarComandasDeVentaAnulada`) los
 * deja en la pantalla de cocina MARCADOS, no pendientes ni borrados (Toast los tacha con «VOIDED», Loyverse en rojo, Simphony los
 * pone «Done»). Cada fila de comanda de esos renglones, de la cuenta que sea (dividir y unir no mueven sus filas), recibe
 * `removedAt` y «ANULADO · » delante del nombre, como el «RETIRADO · » de Uber; una fila que ya traía marca no se toca. Con tiempos
 * (v1), lo que faltaba (retenido, pendiente, preparando o listo) pasa a «Cancelado» con su bitácora y lo entregado se queda; la
 * comanda se recalcula con `recalculoDeComanda` (el anulado cuenta como terminado); si se quedó sin nada, espera su «Enterado»
 * (`cancelNoticeAt`, hz:0555ee15:D28). Sin tiempos (v0) la comanda NO se termina sola
 * (Codex r1 #3–#5): se queda en el tablero con lo anulado tachado hasta que la cocina toque «Listo», como Loyverse («Tap on the
 * ticket header to mark it complete»). La cabecera estrena `updatedAt`: el archivo del día cuenta desde aquí (Codex r1 #7).
 * CALLER_LOCKED: dentro de la transacción de la anulación, que ya tomó de entrada los candados de `cuentasDeSusComandas(orderId)` y
 * de `cuentasDeComandasDeRenglones` antes que el de la orden (Codex r1 #6 y r2 #1: también los de comandas terminadas, porque
 * «Reabrir» las revive); aquí se piden otra vez (reentrantes) por si alguna cambió de dueño entre esa lectura y el candado.
 */
export async function marcarRenglonesAnuladosEnComandas(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderItemIds: string[],
  actor: { staffId?: string; reason?: string } = {},
): Promise<void> {
  if (orderItemIds.length === 0) return
  const pagina = async (cursor?: string) =>
    (await tx.kdsOrderItem.findMany({
      where: { orderItemId: { in: orderItemIds }, removedAt: null, kdsOrder: { venueId } },
      select: {
        id: true,
        kdsOrderId: true,
        productName: true,
        quantity: true,
        preparation: true,
        preparationRevision: true,
        kdsOrder: { select: { orderId: true, status: true, preparationVersion: true } },
      },
      orderBy: { id: 'asc' },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })) ?? [] // ?? []: como `cuentasDeSusComandas`, los dobles de prueba de la transacción devuelven undefined
  // Todas las filas, por páginas (Codex r2 #3: la TPV anula más de 500 renglones de una vez).
  const leer = async () => {
    const todas: Awaited<ReturnType<typeof pagina>> = []
    for (let cursor: string | undefined; ; ) {
      const filas = await pagina(cursor)
      todas.push(...filas)
      if (filas.length < 500) return todas
      cursor = filas[filas.length - 1].id
    }
  }
  // El candado de la cuenta dueña de CADA comanda tocada, también terminada (Codex r2 #1). Quien llama ya los tomó de entrada; si
  // alguna cambió de dueño mientras, se toma aquí y se vuelve a leer ya bajo candado.
  const conCandado = new Set<string>()
  let filas = await leer()
  for (let vueltas = 0; ; vueltas++) {
    const faltan = [...new Set(filas.map(f => f.kdsOrder.orderId))]
      .filter((id): id is string => Boolean(id) && !conCandado.has(id as string))
      .sort()
    if (faltan.length === 0) break
    if (vueltas >= 10)
      throw new ConflictError('La comanda de cocina cambió mientras se cancelaba. Vuelve a intentar.', 'KDS_ORDER_OWNER_CHANGED')
    for (const id of faltan) {
      await tomarCandadoDeComandas(tx, id)
      conCandado.add(id)
    }
    filas = await leer()
  }
  if (filas.length === 0) return

  const ahora = new Date()
  const conTiempos = new Set<string>()
  for (const f of filas) {
    const marca = { removedAt: ahora, productName: `${PREFIJO_ANULADO}${f.productName}` }
    const viva = f.kdsOrder.status !== 'COMPLETED'
    // Un progreso ilegible no frena la anulación (es dinero): la fila se marca y su comanda se revisa como hoy.
    const before =
      f.kdsOrder.preparationVersion === PREPARATION_VERSION && viva && f.preparation != null
        ? (() => {
            try {
              return parsePreparation(f.preparation, f.quantity)
            } catch {
              logger.warn('[KDS] progreso ilegible en un renglón anulado; sólo se marca', { venueId, kdsOrderItemId: f.id })
              return null
            }
          })()
        : null
    if (before) {
      const falta = before.HELD + before.PENDING + before.PREPARING + before.READY
      if (falta > 0) {
        const after = { ...before, HELD: 0, PENDING: 0, PREPARING: 0, READY: 0, CANCELLED: before.CANCELLED + falta }
        const cas = await tx.kdsOrderItem.updateMany({
          where: { id: f.id, removedAt: null, preparationRevision: f.preparationRevision },
          data: { ...marca, preparation: after, preparationRevision: { increment: 1 } },
        })
        if (cas.count !== 1) throw new ConflictError('La preparación cambió. Vuelve a revisar la cuenta.', 'PREPARATION_CONFLICT')
        await tx.activityLog.create({
          data: {
            venueId,
            staffId: actor.staffId,
            action: 'KITCHEN_ORDER_CANCEL',
            entity: 'KdsOrderItem',
            entityId: f.id,
            data: {
              orderId: f.kdsOrder.orderId,
              reason: actor.reason ?? 'Producto cancelado',
              before,
              after,
              revision: f.preparationRevision + 1,
            },
          },
        })
        conTiempos.add(f.kdsOrderId)
        continue
      }
    }
    await tx.kdsOrderItem.updateMany({ where: { id: f.id, removedAt: null }, data: marca })
  }
  // Lo archivado no se toca (una comanda con un platillo de cuenta abierta nunca se archiva).
  const tocadas = [...new Set(filas.map(f => f.kdsOrderId))]
  await tx.kdsOrder.updateMany({ where: { id: { in: tocadas }, venueId, archivedAt: null }, data: { updatedAt: ahora } })

  for (const id of conTiempos) {
    const items = await tx.kdsOrderItem.findMany({ where: { kdsOrderId: id }, select: { quantity: true, preparation: true }, take: 5000 })
    const previa = await tx.kdsOrder.findFirst({ where: { id, venueId }, select: { kitchenDoneAt: true } })
    let counts: ReturnType<typeof parsePreparation>[]
    try {
      counts = items.map(i => parsePreparation(i.preparation, i.quantity))
    } catch {
      continue // otra fila ilegible: la comanda se queda como está (se revisa como hoy), la anulación sigue
    }
    const recalculo = recalculoDeComanda(counts, { kitchenDoneAt: previa?.kitchenDoneAt ?? null }, ahora)
    // hz:0555ee15:D28: si con esto la cocina se quedó sin nada, la comanda no se va sola: espera su «Enterado».
    const seQuedoSinNada = recalculo.kitchenDoneAt != null && previa?.kitchenDoneAt == null
    await tx.kdsOrder.updateMany({
      where: { id, venueId, preparationVersion: PREPARATION_VERSION, status: { not: 'COMPLETED' } },
      data: { ...recalculo, ...(seQuedoSinNada ? { cancelNoticeAt: ahora } : {}) },
    })
  }
}

/** Una página de las filas pendientes de comanda que tocan a `orderId` y no están con su cuenta: lo que mueve `ponerComandasConSuCuenta`. */
function filasFueraDeSuCuenta(tx: Prisma.TransactionClient, venueId: string, orderId: string) {
  return tx.$queryRaw<Array<{ id: string; kdsOrderId: string; cabecera: string | null; dueno: string }>>`
      SELECT ki.id, ki."kdsOrderId", k."orderId" AS cabecera, oi."orderId" AS dueno
        FROM "KdsOrder" k
        JOIN "KdsOrderItem" ki ON ki."kdsOrderId" = k.id
        JOIN "OrderItem" oi ON oi.id = ki."orderItemId"
        JOIN "Order" o ON o.id = oi."orderId"
       WHERE k."venueId" = ${venueId} AND k."orderId" = ${orderId} AND k.status <> 'COMPLETED'
         AND oi."orderId" <> ${orderId} AND o."venueId" = ${venueId} AND o.status NOT IN ('CANCELLED', 'DELETED')
      UNION
      SELECT ki.id, ki."kdsOrderId", k."orderId" AS cabecera, oi."orderId" AS dueno
        FROM "OrderItem" oi
        JOIN "KdsOrderItem" ki ON ki."orderItemId" = oi.id
        JOIN "KdsOrder" k ON k.id = ki."kdsOrderId"
       WHERE oi."orderId" = ${orderId} AND k."venueId" = ${venueId} AND k.status <> 'COMPLETED'
         AND k."orderId" IS DISTINCT FROM ${orderId}
      ORDER BY 2, 4, 1
      LIMIT 1000`
}

/**
 * 🔴 hz:381780f0:D3: `orderId` y las cuentas cuyo candado de comandas pedirá `ponerComandasConSuCuenta(orderId)`, leídas SIN candado.
 * Quien une o anula los toma TODOS, en orden y antes que las filas de las cuentas (`lockTableOrderScope` con `kdsOrderIds`): pedirlos a
 * media transacción, ya con las filas tomadas, cerraba un ciclo con otra caja que tenía ese candado y esperaba su fila (Postgres
 * cortaba una con 40P01). Lo que cambie entre esta lectura y el candado lo relee ella bajo candado y lo toma (raro; se reintenta).
 * ponytail: sólo la primera página (1,000 filas); las cuentas de las siguientes se toman a media transacción, como antes.
 */
export async function cuentasDeSusComandas(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<string[]> {
  const filas = (await filasFueraDeSuCuenta(tx, venueId, orderId)) ?? []
  return [...new Set([orderId, ...filas.flatMap(f => [f.cabecera, f.dueno])])].filter((id): id is string => Boolean(id))
}

/**
 * 🔴 D25 (Codex r4 del D1 de cocina, B4 y B5): un platillo pendiente de la pantalla de cocina es de la cuenta donde vive HOY su
 * renglón, no de la cuenta que armó la comanda. Dividir y unir mueven renglones sin tocar sus comandas; por eso anular A borraba (o,
 * con preparación por producto, cancelaba) lo que ya vivía en B, y lo de A que estaba en la comanda de otra cuenta se quedaba.
 *
 * Pone bajo su cuenta cada fila pendiente que toca a `orderId`: la de una comanda de `orderId` cuyo renglón vive en OTRA cuenta viva
 * pasa a esa cuenta, y la de un renglón de `orderId` que está en la comanda de otra pasa a `orderId`. Lo último que queda de una
 * comanda se la lleva entera (mismo folio, mismo lugar en la pantalla); lo demás sale en un folio nuevo (`order:<cuenta>:de:<primera>:<n>`)
 * con la estación, el estado, la mesa y las horas de la original. Una fila sin renglón, o de un renglón de una cuenta anulada, se queda. Lo
 * terminado no se toca. Una «LISTO» sin red sobre el folio original no alcanza a lo que salió en uno nuevo: vuelve a verse pendiente
 * (en duda, manda).
 *
 * 🔴 Candados (Codex r1 #1, r2 #1, r3): la comanda de una cuenta sólo se toca con SU candado de comandas, el mismo que toman su armado,
 * su preparación y su anulación; y la cuenta que recibe la pieza, con el suyo. Quien une o anula ya los tomó antes que las filas
 * (`cuentasDeSusComandas`, D3); si aun así falta alguno (otra caja cambió las ligas mientras), se toma (en orden) y se vuelve a leer ya
 * bajo candado. Dos cajas que los toman al revés se interbloquean: Postgres corta una y `withDeadlockRetry` (o el RETRY de la cola sin
 * red) la repite. Las escrituras además exigen lo leído. CALLER_LOCKED: dentro de la transacción y con el candado de comandas de
 * `orderId`. Devuelve las comandas que cambiaron.
 */
export async function ponerComandasConSuCuenta(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<string[]> {
  const tocadas = new Set<string>()
  const conPreparacion = new Set<string>()
  const conCandado = new Set<string>([orderId]) // el de `orderId` lo tomó quien llama
  // Por páginas y sin tope (Codex r2 #2): cada fila que se mueve queda con su cuenta y ya no vuelve a salir.
  for (let sinAvanzar = 0; ; ) {
    const filas = await filasFueraDeSuCuenta(tx, venueId, orderId)
    if (!filas?.length) break
    const faltan = [...new Set(filas.flatMap(f => [f.cabecera, f.dueno]))]
      .filter((id): id is string => Boolean(id) && !conCandado.has(id!))
      .sort()
    if (faltan.length > 0) {
      for (const id of faltan) {
        await tomarCandadoDeComandas(tx, id)
        conCandado.add(id)
      }
      continue // se vuelve a leer ya bajo candado: lo leído antes pudo cambiar mientras se esperaba
    }

    const porComanda = new Map<string, Map<string, string[]>>()
    for (const f of filas) {
      const porDueno = porComanda.get(f.kdsOrderId) ?? new Map<string, string[]>()
      porDueno.set(f.dueno, [...(porDueno.get(f.dueno) ?? []), f.id])
      porComanda.set(f.kdsOrderId, porDueno)
    }
    const duenos = [...new Set(filas.map(f => f.dueno))]
    const numeros = new Map(
      (
        await tx.order.findMany({ where: { id: { in: duenos }, venueId }, select: { id: true, orderNumber: true }, take: duenos.length })
      ).map(o => [o.id, o.orderNumber]),
    )
    const comandas = await tx.kdsOrder.findMany({
      where: { id: { in: [...porComanda.keys()] }, venueId },
      select: {
        id: true,
        orderId: true,
        orderType: true,
        status: true,
        startedAt: true,
        preparationVersion: true,
        printStationId: true,
        fallbackPrintedAt: true,
        printedAt: true,
        customerName: true,
        customerContact: true,
        createdAt: true,
        // D17 (Codex r4 C2): la parte que se muda a un folio nuevo conserva cuándo la cocina la terminó (no estrena «Recientes»).
        kitchenDoneAt: true,
        // Y lo que guarda el historial (hz:nube0000:na45839e).
        sentAt: true,
        tableNumber: true,
        hadDisplay: true,
        stationName: true,
        paperAt: true,
        sourceKey: true,
        _count: { select: { items: true } },
      },
      take: porComanda.size,
    })

    let movidas = 0
    for (const c of comandas) {
      let quedan = c._count.items
      for (const [dueno, ids] of porComanda.get(c.id) ?? []) {
        const orderNumber = numeros.get(dueno) ?? '—'
        let destino = c.id
        let movidasAqui: number
        if (ids.length === quedan) {
          // La comanda entera cambia de dueño sólo si sigue siendo de quien se leyó (CAS).
          const cambio = await tx.kdsOrder.updateMany({
            where: { id: c.id, venueId, orderId: c.orderId, status: { not: 'COMPLETED' } },
            data: { orderId: dueno, orderNumber },
          })
          movidasAqui = cambio.count ? ids.length : 0
        } else {
          // Folio nuevo en cada movimiento (Codex r1 #2): reusar uno viejo podía caer en la comanda de otra cuenta anulada. Nombra a la
          // primera comanda aunque ésta ya sea una parte: para el historial son un solo envío.
          const { _count, id, sourceKey: folio, ...igual } = c
          const primera = folio?.split(':de:')[1]?.split(':')[0] || id
          const sourceKey = `order:${dueno}:de:${primera}:${randomUUID().slice(0, 8)}`
          destino = (
            await tx.kdsOrder.create({ data: { ...igual, venueId, sourceKey, orderId: dueno, orderNumber }, select: { id: true } })
          ).id
          // Sólo las filas que siguen en la comanda leída (CAS); si otra cuenta ya se las llevó, el folio nuevo sobra.
          movidasAqui = (await tx.kdsOrderItem.updateMany({ where: { id: { in: ids }, kdsOrderId: c.id }, data: { kdsOrderId: destino } }))
            .count
          if (movidasAqui === 0) await tx.kdsOrder.delete({ where: { id: destino } })
          quedan -= movidasAqui
        }
        if (movidasAqui === 0) continue
        movidas += movidasAqui
        tocadas.add(c.id).add(destino)
        if (c.preparationVersion === PREPARATION_VERSION) conPreparacion.add(c.id).add(destino)
      }
      // Dos movimientos a la vez pueden vaciarla sin que ninguno se la lleve entera: una comanda vacía no se queda en la pantalla.
      await tx.kdsOrder.deleteMany({ where: { id: c.id, venueId, status: { not: 'COMPLETED' }, items: { none: {} } } })
    }
    if (movidas > 0) sinAvanzar = 0
    else if (++sinAvanzar >= 10) {
      // Otra cuenta movía lo mismo una y otra vez: mejor que la operación se reintente a que la anulación borre algo ajeno.
      throw new ConflictError('La comanda de cocina cambió mientras se movía. Vuelve a intentar.', 'KDS_ORDER_OWNER_CHANGED')
    }
  }
  // Con preparación por producto el estado de una comanda sale de sus productos (`applyKitchenPreparation`): se recalcula en la de
  // origen y en la nueva, las dos bajo el candado de su cuenta.
  for (const id of conPreparacion) {
    const items = await tx.kdsOrderItem.findMany({ where: { kdsOrderId: id }, select: { quantity: true, preparation: true }, take: 5000 })
    const previa = await tx.kdsOrder.findFirst({ where: { id, venueId }, select: { kitchenDoneAt: true } })
    await tx.kdsOrder.updateMany({
      where: { id, venueId, preparationVersion: PREPARATION_VERSION },
      data: recalculoDeComanda(
        items.map(i => parsePreparation(i.preparation, i.quantity)),
        { kitchenDoneAt: previa?.kitchenDoneAt ?? null },
      ),
    })
  }
  return [...tocadas]
}
