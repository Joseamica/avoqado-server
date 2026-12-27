/**
 * La devolución del depósito de una reserva, con UN solo dueño (hz:ea4f509b:D2, dirección A, 7-dic).
 *
 * Quien cancela (el panel, la clase entera, la liga de la clienta, el MCP, o un cobro que llegó sobre una reserva ya cancelada)
 * decide DENTRO de su transacción si el depósito se retiene (FORFEITED) o se devuelve (`refundStatus = PENDING`). Aquí sólo se
 * ejecuta lo pedido, y es lo único que habla con Stripe para estas devoluciones: el intento justo después de guardar y el
 * reintento de la conciliación de cada hora.
 *
 *  - Cada intento APARTA la fila con condición (`refundStatus = PENDING` y su contador de intentos) y escribe el resultado sólo
 *    sobre lo que apartó: dos intentos nunca llaman a Stripe a la vez y nada escribe encima de una devolución terminada.
 *  - La llave de idempotencia de Stripe dura 24 h. Cada intento primero consulta las devoluciones del cobro (las nuestras llevan
 *    `reservationId` en su metadata); sólo si no hay una viva pide otra, con una llave de ESE intento. «charge_already_refunded»
 *    quiere decir que el dinero ya regresó.
 *  - FAILED sólo con un «no» definitivo (el comercio sin Stripe, Stripe rechaza la solicitud o la devolución): queda a la vista del
 *    dueño en el panel. Lo que choca con un reclamo del cliente a su banco (Stripe contesta «charge_disputed», o detuvo la que iba en
 *    camino) no es definitivo, porque el negocio lo puede ganar (hz:0e9fdf20:D5). Tampoco un error pasajero (red, 5xx, sin respuesta),
 *    porque la respuesta perdida pudo traer la devolución hecha (Codex r9 #1). Los dos siguen «en proceso» y se reintentan para siempre,
 *    con espera creciente hasta 6 h. Si tarda demasiado, se avisa una vez al dueño y a los administradores.
 */
import { NotificationPriority, NotificationType } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { BadRequestError } from '@/errors/AppError'
import { getProvider } from '@/services/payments/provider-registry'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { EL_CLIENTE_RECLAMO } from '@/services/payments/errorPermanenteDeStripe'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'

const MIN = 60_000
/** Intentos «en proceso» tras los que se avisa al negocio (con la espera de abajo, ~16 h); se sigue intentando. */
export const INTENTOS_ANTES_DE_AVISAR = 8
/** La alerta de dinero «la devolución tarda»: una por reserva; se resuelve sola al quedar «Reembolsado». */
export const CATEGORIA_DEVOLUCION_TARDA = 'DEPOSIT_REFUND_TAKING_LONG'
/** Espera antes del intento n+1: 10 min, 20, 40… hasta 6 h. */
export const esperaTrasIntentos = (n: number) => Math.min(10 * MIN * 2 ** Math.max(n - 1, 0), 6 * 60 * MIN)

type Desenlace =
  | { estado: 'SUCCEEDED'; ref: string | null }
  | { estado: 'PENDING'; ref: string | null; motivo: string | null }
  | { estado: 'FAILED'; ref: string | null; motivo: string }

const llaveDelIntento = (reservationId: string, intento: number) =>
  intento === 1 ? `reservation-deposit-refund:${reservationId}:v1` : `reservation-deposit-refund:${reservationId}:v1:intento-${intento}`

/** Stripe no va a cambiar de opinión: reintentar no sirve. */
function esPermanente(e: any): boolean {
  if (e instanceof BadRequestError) return true // el comercio sin cuenta de Stripe conectada (o sin la capacidad)
  if (e?.type === 'StripePermissionError') return true
  return e?.type === 'StripeInvalidRequestError' && (e?.statusCode === 400 || e?.statusCode === 404)
}

/** El comercio que cobró el depósito: el fijado al crear el cobro; en filas viejas sin él, el Stripe activo más nuevo. */
async function comercioDelDeposito(reserva: { venueId: string; ecommerceMerchantId: string | null; confirmationCode: string }) {
  const fijado = reserva.ecommerceMerchantId
    ? await prisma.ecommerceMerchant.findFirst({
        where: { id: reserva.ecommerceMerchantId, provider: { code: 'STRIPE_CONNECT' } },
        include: { provider: true },
      })
    : null
  if (fijado) return fijado
  logger.warn(`⚠️ [RESERVATION DEPOSIT] ${reserva.confirmationCode} sin comercio fijado; se usa el Stripe activo más nuevo`)
  return prisma.ecommerceMerchant.findFirst({
    where: { venueId: reserva.venueId, active: true, provider: { code: 'STRIPE_CONNECT', active: true } },
    include: { provider: true },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Un intento de la devolución pedida. Nunca lanza por Stripe; un error de la base sí sale (quien llama lo registra).
 * `ahora` es parámetro para las pruebas.
 */
export async function devolverDepositoPedido(reservationId: string, venueId: string, ahora: Date = new Date()): Promise<void> {
  const r = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      id: true,
      venueId: true,
      confirmationCode: true,
      depositStatus: true,
      depositProcessorRef: true,
      refundStatus: true,
      refundProcessorRef: true,
      refundRetryCount: true,
      refundRequestedAt: true,
      ecommerceMerchantId: true,
    },
  })
  if (!r || r.refundStatus !== 'PENDING' || r.depositStatus !== 'PAID' || !r.depositProcessorRef) return
  const n = r.refundRetryCount
  if (n > 0 && r.refundRequestedAt && ahora.getTime() - r.refundRequestedAt.getTime() < esperaTrasIntentos(n)) return

  const apartado = await prisma.reservation.updateMany({
    where: { id: r.id, venueId, refundStatus: 'PENDING', depositStatus: 'PAID', refundRetryCount: n },
    data: { refundRetryCount: n + 1, refundRequestedAt: ahora },
  })
  if (apartado.count !== 1) return
  const intento = n + 1

  const desenlace = await intentar(r, intento)
  // hz:fa9494ad:D7: la hora de lo que contestó Stripe, no la del inicio del intento (ésa es `refundRequestedAt`).
  const contestada = new Date()
  const estado = desenlace.estado
  const motivo = desenlace.estado === 'SUCCEEDED' ? null : desenlace.motivo

  // «Reembolsado» y el cierre de su alerta de dinero (si el depósito se cobró sobre una reserva ya cancelada) van juntos: si uno
  // falla, ninguno queda y el siguiente intento encuentra la devolución en Stripe y escribe los dos (Codex r8 A#6).
  const escrito = await prisma.$transaction(async tx => {
    const fila = await tx.reservation.updateMany({
      where: { id: r.id, venueId, refundStatus: 'PENDING', refundRetryCount: intento },
      data: {
        refundStatus: estado,
        refundFailedReason: motivo,
        ...(desenlace.ref ? { refundProcessorRef: desenlace.ref } : {}),
        ...(estado === 'SUCCEEDED' ? { depositStatus: 'REFUNDED', depositRefundedAt: contestada } : {}),
      },
    })
    if (fila.count === 1 && estado === 'SUCCEEDED') {
      await tx.moneyAnomaly.updateMany({
        where: { reservationId: r.id, category: { in: [CATEGORIA_COBRO_EN_CANCELADA, CATEGORIA_DEVOLUCION_TARDA] }, resolvedAt: null },
        data: { resolvedAt: contestada, resolvedBy: 'SYSTEM', resolution: 'Depósito devuelto solo', resolutionKind: 'DEVUELTO' },
      })
    }
    // Un rechazo definitivo ya no se sigue intentando, pero el dinero sigue sin devolverse: el «está tardando» NO se cierra
    // (hz:38974bf4:D2, Codex r3 #1; antes se cerraba y el caso salía de «Abiertos»). Guarda lo que pasó y sigue abierto hasta que
    // una persona lo cierra «Devuelto» (o una devolución confirmada después lo cierra sola, arriba). La ficha y el dueño ven
    // «No se pudo devolver» por la reserva (`refundStatus`/`refundFailedReason`), no por esta fila.
    if (fila.count === 1 && estado === 'FAILED') {
      await tx.moneyAnomaly.updateMany({
        where: { reservationId: r.id, category: CATEGORIA_DEVOLUCION_TARDA, resolvedAt: null },
        data: { observedState: { refundStatus: 'FAILED', motivo } },
      })
    }
    return fila
  })
  if (escrito.count !== 1) {
    logger.warn(`⚠️ [RESERVATION DEPOSIT] ${r.confirmationCode}: la fila cambió durante el intento ${intento}; no se escribe encima`)
    return
  }
  // hz:fa9494ad:D7: la devolución automática queda en la bitácora del negocio (la hace el sistema: sin persona).
  if (estado === 'SUCCEEDED' || estado === 'FAILED') {
    void logAction({
      venueId: r.venueId,
      action: estado === 'SUCCEEDED' ? 'RESERVATION_DEPOSIT_REFUNDED' : 'RESERVATION_DEPOSIT_REFUND_FAILED',
      entity: 'Reservation',
      entityId: r.id,
      data: {
        confirmationCode: r.confirmationCode,
        refundProcessorRef: desenlace.ref ?? r.refundProcessorRef,
        intento,
        ...(motivo ? { motivo } : {}),
        source: 'SYSTEM',
      },
    })
  }
  if (estado === 'SUCCEEDED') {
    logger.info(`💰 [RESERVATION DEPOSIT] Depósito devuelto de ${r.confirmationCode}`)
  } else if (estado === 'FAILED') {
    logger.error(`❌ [RESERVATION DEPOSIT] No se pudo devolver el depósito de ${r.confirmationCode}: ${motivo}`)
  } else if (intento >= INTENTOS_ANTES_DE_AVISAR) {
    await avisarQueTarda(r).catch(err =>
      logger.warn(`⚠️ [RESERVATION DEPOSIT] No se pudo avisar que la devolución de ${r.confirmationCode} tarda`, { err }),
    )
  }
}

/**
 * Una sola vez por reserva (Codex r10 #4 y #5). La marca es una alerta de dinero durable (`MoneyAnomaly`, una por reserva) y se
 * escribe en la MISMA transacción que la notificación de cada persona: o quedan las dos o ninguna, y el siguiente intento lo vuelve
 * a probar. Sin destinatarios no se escribe (Codex r11 #7). Las notificaciones van directo al buzón (como el aviso del cobro aprobado tarde): unas horas de silencio no se lo comen.
 * Destinatarios: los del aviso de dinero del cobro aprobado tarde (dueños, administradores y gerentes de la sucursal y los dueños
 * de la organización).
 */
async function avisarQueTarda(r: { id: string; venueId: string; confirmationCode: string }) {
  const { duenosYGerentes } = await import('@/services/tpv/avisoDeCobroTardio')
  const destinatarios = await duenosYGerentes(r.venueId)
  // Codex r11 #7: sin nadie a quién avisar no hay «ya se avisó»; el siguiente intento lo vuelve a probar.
  if (destinatarios.length === 0) return
  const title = `El reembolso del depósito de ${r.confirmationCode} está tardando`
  const message =
    'Stripe no ha confirmado el reembolso. Avoqado lo sigue intentando solo y la reserva dirá «Reembolsado» en cuanto quede; ' +
    'no lo devuelvas por otro lado. Si en un par de días sigue igual, avísale a soporte.'
  const creadas = await prisma.$transaction(async tx => {
    // hz:cf0cb7d8:D5 (Codex r1 #2 y r2 #2 de la bandeja): sólo si la reserva SIGUE «en proceso», leída con la misma fila que toma el
    // «reembolsado»: si otra escritura ya confirmó la devolución, aquí no se abre un caso por un dinero ya devuelto ni se avisa.
    const sigue = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Reservation" WHERE id = ${r.id} AND "refundStatus" = 'PENDING' AND "depositStatus" = 'PAID' FOR UPDATE`
    if (sigue.length === 0) return []
    const marca = await tx.moneyAnomaly.createMany({
      data: [
        {
          category: CATEGORIA_DEVOLUCION_TARDA,
          reservationId: r.id,
          stripeEventId: `deposito-devolucion-tarda:${r.id}`,
          expectedState: { venueId: r.venueId, refundStatus: 'SUCCEEDED' },
          observedState: { refundStatus: 'PENDING', intentos: INTENTOS_ANTES_DE_AVISAR },
        },
      ],
      skipDuplicates: true,
    })
    if (marca.count === 0) return []
    const filas = []
    for (const d of destinatarios) {
      filas.push(
        await tx.notification.create({
          data: {
            recipientId: d.staffId,
            venueId: r.venueId,
            type: NotificationType.RESERVATION_NEEDS_REVIEW,
            priority: NotificationPriority.HIGH,
            title,
            message,
            entityType: 'ReservationDepositRefund',
            entityId: r.id,
            actionUrl: `reservations/${r.id}`,
            actionLabel: 'Ver reserva',
          },
        }),
      )
    }
    return filas
  })
  const { default: socketManager } = await import('@/communication/sockets')
  for (const n of creadas) {
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: n.id,
        recipientId: n.recipientId,
        venueId: r.venueId,
        userId: n.recipientId,
        type: n.type,
        title,
        message,
        priority: 'HIGH',
        isRead: false,
        // Codex r11 #9: «Ver reserva» también en el aviso en vivo, no sólo al recargar el buzón.
        actionUrl: n.actionUrl ?? undefined,
        actionLabel: n.actionLabel ?? undefined,
      })
    } catch {
      // La fila ya está guardada: la verá al abrir el buzón.
    }
  }
}

async function intentar(
  r: {
    id: string
    venueId: string
    confirmationCode: string
    depositProcessorRef: string | null
    refundProcessorRef: string | null
    ecommerceMerchantId: string | null
  },
  intento: number,
): Promise<Desenlace> {
  const merchant = await comercioDelDeposito(r)
  if (!merchant)
    return { estado: 'FAILED', ref: null, motivo: 'El negocio no tiene una cuenta de Stripe activa para reembolsar el depósito' }
  const provider = getProvider(merchant)
  const paymentIntentId = r.depositProcessorRef!
  try {
    if (r.refundProcessorRef) {
      const leida = await provider.getRefund(merchant, r.refundProcessorRef)
      if (leida.status === 'SUCCEEDED') return { estado: 'SUCCEEDED', ref: leida.refundId }
      if (leida.status === 'PENDING') return { estado: 'PENDING', ref: leida.refundId, motivo: null }
      // hz:0e9fdf20:D5: la detuvo el reclamo del cliente a su banco, no es un «no» definitivo: si el negocio lo gana, se pide otra.
      if (leida.failureReason !== EL_CLIENTE_RECLAMO)
        return { estado: 'FAILED', ref: leida.refundId, motivo: leida.failureReason ?? 'Stripe no pudo completar el reembolso' }
    }
    const nuestras = (await provider.listRefunds(merchant, paymentIntentId)).filter(
      d => d.metadata?.reservationId === r.id && (d.status === 'SUCCEEDED' || d.status === 'PENDING'),
    )
    const hecha = nuestras.find(d => d.status === 'SUCCEEDED') ?? nuestras[0]
    if (hecha)
      return hecha.status === 'SUCCEEDED'
        ? { estado: 'SUCCEEDED', ref: hecha.refundId }
        : { estado: 'PENDING', ref: hecha.refundId, motivo: null }
    const nueva = await provider.refund(merchant, {
      paymentIntentId,
      refundApplicationFee: true,
      reason: 'requested_by_customer',
      idempotencyKey: llaveDelIntento(r.id, intento),
      metadata: { type: 'reservation_deposit_refund', reservationId: r.id, venueId: r.venueId, confirmationCode: r.confirmationCode },
    })
    if (nueva.status === 'SUCCEEDED') return { estado: 'SUCCEEDED', ref: nueva.refundId }
    if (nueva.status === 'PENDING') return { estado: 'PENDING', ref: nueva.refundId, motivo: null }
    return { estado: 'FAILED', ref: nueva.refundId, motivo: 'Stripe rechazó el reembolso' }
  } catch (e: any) {
    if (e?.code === 'charge_already_refunded') return { estado: 'SUCCEEDED', ref: null }
    const motivo = String(e?.message ?? 'Error de Stripe').slice(0, 500)
    // hz:0e9fdf20:D5: es un 400, pero el reclamo se puede ganar y entonces sí deja devolver; como FAILED, el negocio la pagaría por otra vía.
    if (e?.code !== 'charge_disputed' && esPermanente(e)) return { estado: 'FAILED', ref: null, motivo }
    logger.warn(`⚠️ [RESERVATION DEPOSIT] Intento ${intento} de devolver ${r.confirmationCode} falló; se reintenta`, { motivo })
    return { estado: 'PENDING', ref: null, motivo }
  }
}

/** Reintento de la conciliación: las devoluciones pedidas que ya esperaron lo suyo, con tope por vuelta. Devuelve cuántas tomó. */
export async function reintentarDevolucionesPedidas(ahora: Date = new Date(), tope = 50): Promise<number> {
  const filas = await prisma.$queryRaw<Array<{ id: string; venueId: string }>>`
    SELECT id, "venueId" FROM "Reservation"
     WHERE "refundStatus" = 'PENDING' AND "depositStatus" = 'PAID' AND "depositProcessorRef" IS NOT NULL
       AND ("refundRetryCount" = 0 OR "refundRequestedAt" IS NULL
            OR "refundRequestedAt" <= ${utcTs(ahora)} - LEAST(interval '10 minutes' * power(2, LEAST(GREATEST("refundRetryCount" - 1, 0), 6)), interval '6 hours'))
     ORDER BY "refundRequestedAt" ASC NULLS FIRST, id
     LIMIT ${tope}`
  // El exponente va acotado antes de multiplicar (2^6 × 10 min ya pasa de 6 h): sin eso, con ~35 intentos el intervalo se salía del
  // rango de Postgres y la consulta de TODOS los negocios tronaba (Codex r8 A#1).
  const inicio = Date.now()
  for (const f of filas) {
    try {
      // Cada fila se aparta con la hora en que de verdad empieza su intento: con la del inicio del lote, un lote lento dejaba apartados
      // ya «vencidos» y el siguiente barrido pedía otra devolución mientras ésta seguía en Stripe (Codex r8 A#5).
      await devolverDepositoPedido(f.id, f.venueId, new Date(ahora.getTime() + (Date.now() - inicio)))
    } catch (err) {
      logger.error('❌ [RESERVATION DEPOSIT] Reintento de devolución falló', { reservationId: f.id, err: (err as Error)?.message })
    }
  }
  return filas.length
}

/** Lo que piden las cancelaciones en su transacción: la devolución queda pedida; la hace `devolverDepositoPedido`. */
export const devolucionPedida = (ahora: Date = new Date()) => ({
  refundStatus: 'PENDING' as const,
  refundRequestedAt: ahora,
  refundFailedReason: null,
  refundProcessorRef: null,
  refundRetryCount: 0,
})
