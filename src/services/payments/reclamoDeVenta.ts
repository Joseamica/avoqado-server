import { NotificationPriority, NotificationType, Prisma, type Notification } from '@prisma/client'
import logger from '@/config/logger'
import { palabrasDelPaquete, tiposDe } from '@/services/credits/palabrasDelPaquete'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { avisoDelReclamoDeVenta, etapaDelReclamo, type DatosDelAviso, type Etapa } from '@/services/payments/avisoDelReclamoDeVenta'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import { FILA_DE_LIGA_SELECT, porFueraDeUnaLiga, suma, type FilaDeLiga } from '@/services/online-ordering/card/porFuera'
import { centavosDevueltosDeclarados } from '@/services/shared/devueltoDeUnCobro'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

/**
 * hz:0e9fdf20:D7: un cliente le reclama a su banco un paquete, una liga de pago o un pedido en línea. El negocio se entera por Avoqado en
 * cada etapa. Avoqado no mueve dinero, no quita clases y no cambia la venta. En qué va cada reclamo vive en su caso de dinero, que está
 * cerrado mientras no haya nada que hacer: «abierto» quiere decir que se perdió (o que Stripe dijo algo que no conocemos).
 */
export const CATEGORIA_RECLAMO_DE_VENTA = 'ONLINE_SALE_DISPUTED'
export const llaveDelReclamo = (disputeId: string) => `reclamo-venta:${disputeId}`

const PLAZO_MS = 3 * 24 * 60 * 60 * 1000
const SIN_NADA_QUE_HACER: Partial<Record<Etapa, string>> = {
  CONSULTA: 'El banco lo está decidiendo: Avoqado lo revisa cada hora',
  RETIRADO: 'El banco lo está decidiendo: Avoqado lo revisa cada hora',
  GANADO: 'El banco le dio la razón al negocio',
  CONSULTA_CERRADA: 'El banco cerró la consulta sin quitar el dinero',
}
/** Terminó sin que el negocio perdiera nada: sólo se avisa si antes se avisó del reclamo. */
export const terminoBien = (etapa: Etapa) => etapa === 'GANADO' || etapa === 'CONSULTA_CERRADA'

/** `devueltoAvisado`: hz:866db0a4:D1, lo reembolsado (centavos) que ya contó el último aviso; así no sale otro por lo mismo. */
type Visto = {
  estado: string | null
  etapa: Etapa | null
  avisada: Etapa | null
  pedida?: string | null
  devueltoAvisado?: number | null
  leida?: string
}
export type Venta = Pick<DatosDelAviso, 'quien' | 'venta' | 'saldo'> & {
  entityType: string
  entityId: string
  actionUrl: string
  actionLabel: string
  moneda: string
  /** El paquete ya está «Reembolsado» en Avoqado. */
  cancelada: boolean
  /** El cobro de una liga o un pedido, con lo que Avoqado ya tiene anotado como reembolsado y lo que él mismo mandó a la tarjeta. */
  cobro: { id: string; processorData: unknown; cardRefunds: Array<FilaDeLiga & { createdAt: Date }> } | null
}

/** hz:866db0a4:D1: lo reembolsado de una liga por fuera de Avoqado que todavía no tiene anotado (centavos). La cuenta es la de D5. */
export const porRegistrar = (v: Venta, porFueraCents: number) =>
  v.venta.tipo === 'PAGO' && v.cobro
    ? porFueraDeUnaLiga({
        porFueraCents,
        declaradoCents: centavosDevueltosDeclarados(v.cobro.processorData),
        filas: v.cobro.cardRefunds,
      }).sinAnotarCents
    : 0

/** hz:866db0a4:D5: lo que Avoqado mandó a la tarjeta y sigue en pie. El reclamo sólo trae el total del cargo, que también lo cuenta. */
const mandadoPorAvoqado = (v: Venta) =>
  suma(v.cobro?.cardRefunds ?? [], f => ['SENDING', 'PENDING', 'SUCCEEDED', 'RECORDED'].includes(f.status))

export const faltaAvisar = (etapa: Etapa, avisada: Etapa | null) =>
  etapa !== 'REVISAR' && etapa !== avisada && (avisada !== null || !terminoBien(etapa))
/** La respuesta que el banco espera ahora, por su fecha límite; `null` si no espera ninguna. */
const loQuePide = (r: Pick<DisputeState, 'status' | 'dueBy'>) =>
  r.status.endsWith('needs_response') ? (r.dueBy?.toISOString() ?? 'sin fecha') : null
/** De una etapa nueva; o de la misma, si el banco volvió a pedir respuesta o cambió su fecha (`pedida`: la última que se avisó). */
export const tocaAvisar = (r: DisputeState, visto: Pick<Visto, 'avisada' | 'pedida'>) => {
  const etapa = etapaDelReclamo(r.status)
  const pide = loQuePide(r)
  return faltaAvisar(etapa, visto.avisada) || (etapa === visto.avisada && pide !== null && pide !== visto.pedida)
}
/** Sin nadie a quién avisar no hay «ya se avisó»: se conserva la anterior y se vuelve a probar a la hora. */
export const laPedida = (r: DisputeState, visto: Pick<Visto, 'pedida'>, seAviso: boolean) => {
  const pide = loQuePide(r)
  return seAviso || pide === null ? pide : (visto.pedida ?? null)
}
/** Entre qué momentos se le preguntó a Stripe. */
export type Lectura = { empezo: Date; termino: Date }
/**
 * Dos revisiones encimadas (una publicación, una corrida a mano): si empezó antes de que acabara la última que se guardó (`leida`), pudo ver
 * algo anterior. Se tira; si era lo nuevo, lo trae la de la siguiente hora.
 */
export const esLecturaVieja = (l: Lectura, leida: string | undefined) => leida !== undefined && l.empezo.toISOString() < leida
const alDia = (r: DisputeState, visto: Visto | undefined, lectura: Lectura) =>
  visto
    ? esLecturaVieja(lectura, visto.leida) || (visto.estado === r.status && !tocaAvisar(r, visto))
    : terminoBien(etapaDelReclamo(r.status))

/**
 * Los reclamos de UNA cuenta. Lo que no es una venta nuestra (un cobro propio del negocio en su Stripe) se salta y se vuelve a buscar a la
 * hora: la venta pudo registrarse tarde. Uno que truena no frena a los demás, pero al final lanza: la cuenta queda como «sin revisar».
 */
export async function aplicarReclamosDeVentas(
  cuenta: { id: string; venueId: string },
  reclamos: DisputeState[],
  ahora: Date,
  lectura: Lectura = { empezo: ahora, termino: ahora },
): Promise<void> {
  if (reclamos.length === 0) return
  const casos = await prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_RECLAMO_DE_VENTA, stripeEventId: { in: reclamos.map(r => llaveDelReclamo(r.id)) } },
    select: { stripeEventId: true, observedState: true },
    take: reclamos.length,
  })
  const vistos = new Map(casos.map(c => [c.stripeEventId, c.observedState as unknown as Visto]))
  const porVer = reclamos.filter(r => !alDia(r, vistos.get(llaveDelReclamo(r.id)), lectura))
  const ventas = await ventasDe(
    cuenta,
    porVer.flatMap(r => r.paymentIntentId ?? []),
    ahora,
  )
  if (ventas.size === 0) return

  const { destinatarios, zona } = await aQuienSeAvisa(cuenta.venueId)
  const fallas: unknown[] = []
  for (const reclamo of porVer) {
    const venta = reclamo.paymentIntentId ? ventas.get(reclamo.paymentIntentId) : undefined
    if (!venta) continue
    try {
      await aplicar({ cuenta, reclamo, venta, destinatarios, zona, ahora, lectura })
    } catch (error) {
      logger.error('❌ [RECLAMOS] No se pudo aplicar un reclamo', { disputeId: reclamo.id, venueId: cuenta.venueId, error })
      fallas.push(error)
    }
  }
  if (fallas.length > 0) throw fallas[0]
}

/** El dueño y los gerentes, y la zona en que leen las fechas. */
export async function aQuienSeAvisa(venueId: string): Promise<{ destinatarios: string[]; zona: string | null }> {
  // Import tardío, como en `devolucionDelDeposito.ts`: ese módulo arrastra los sockets y la reconciliación de la terminal.
  const { duenosYGerentes } = await import('@/services/tpv/avisoDeCobroTardio')
  const destinatarios = (await duenosYGerentes(venueId)).map(d => d.staffId)
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  return { destinatarios, zona: timezone }
}

/** De qué venta es cada pago, por el PaymentIntent y nunca por la metadata: el paquete no la trae en el pago y el negocio la puede editar. */
export async function ventasDe(cuenta: { id: string; venueId: string }, pagos: string[], ahora: Date): Promise<Map<string, Venta>> {
  const ventas = new Map<string, Venta>()
  if (pagos.length === 0) return ventas
  const cliente = { select: { firstName: true, lastName: true, phone: true, email: true } }

  const cobros = await prisma.payment.findMany({
    where: {
      venueId: cuenta.venueId,
      ecommerceMerchantId: cuenta.id,
      processor: 'stripe',
      processorId: { in: pagos },
      OR: [{ type: null }, { type: { not: 'REFUND' } }],
    },
    distinct: ['processorId'],
    take: pagos.length,
    select: {
      id: true,
      processorId: true,
      processorData: true,
      cardRefunds: { select: { ...FILA_DE_LIGA_SELECT, createdAt: true }, take: 200 },
      checkoutSessions: { select: { description: true, currency: true }, take: 1 },
      order: {
        select: {
          id: true,
          orderNumber: true,
          customerName: true,
          customerPhone: true,
          customerEmail: true,
          customer: cliente,
          onlineOrder: { select: { id: true } },
        },
      },
    },
  })
  for (const { id, processorId, processorData, cardRefunds, order, checkoutSessions } of cobros)
    ventas.set(processorId!, {
      quien:
        nombreDeLaClienta(order.customer) ||
        order.customerName ||
        order.customer?.phone ||
        order.customerPhone ||
        order.customer?.email ||
        order.customerEmail ||
        null,
      venta: order.onlineOrder
        ? { tipo: 'PEDIDO', nombre: order.orderNumber }
        : { tipo: 'PAGO', nombre: checkoutSessions[0]?.description || null },
      saldo: null,
      entityType: 'Order',
      entityId: order.id,
      actionUrl: `orders/${order.id}`,
      actionLabel: 'Ver venta',
      moneda: (checkoutSessions[0]?.currency ?? 'MXN').toUpperCase(),
      cancelada: false,
      cobro: { id, processorData, cardRefunds },
    })

  const compras = await prisma.creditPackPurchase.findMany({
    where: { venueId: cuenta.venueId, stripePaymentIntentId: { in: pagos } },
    take: pagos.length,
    select: {
      id: true,
      stripePaymentIntentId: true,
      status: true,
      currency: true,
      expiresAt: true,
      customer: cliente,
      creditPack: { select: { name: true, currency: true } },
      itemBalances: {
        select: {
          remainingQuantity: true,
          unlimited: true,
          product: { select: { type: true } },
          alsoCovers: { select: { product: { select: { type: true } } } },
        },
      },
    },
  })
  for (const c of compras) {
    // Nadie escribe `EXPIRED`: si ya venció lo dice su fecha.
    const sirve = c.status !== 'REFUNDED' && (!c.expiresAt || c.expiresAt > ahora)
    const vivos = sirve ? c.itemBalances.filter(b => b.remainingQuantity > 0) : []
    ventas.set(c.stripePaymentIntentId!, {
      quien: nombreDeLaClienta(c.customer) || c.customer.phone || c.customer.email || null,
      venta: { tipo: 'PAQUETE', nombre: c.creditPack.name },
      saldo:
        vivos.length === 0
          ? null
          : {
              restantes: vivos.reduce((suma, b) => suma + b.remainingQuantity, 0),
              ilimitado: vivos.some(b => b.unlimited),
              unidad: palabrasDelPaquete(tiposDe(vivos)).unidad,
              vence: c.expiresAt,
            },
      entityType: 'CreditPackPurchase',
      entityId: c.id,
      actionUrl: 'menumaker/credit-packs#purchases',
      actionLabel: 'Ver compras',
      moneda: (c.currency || c.creditPack.currency || 'MXN').toUpperCase(),
      cancelada: c.status === 'REFUNDED',
      cobro: null,
    })
  }
  return ventas
}

/** Un reclamo que cambió: su estado y los avisos quedan juntos o no queda nada. Dos servidores a la vez se forman en la fila del caso. */
async function aplicar(p: {
  cuenta: { id: string; venueId: string }
  reclamo: DisputeState
  venta: Venta
  destinatarios: string[]
  zona: string | null
  ahora: Date
  lectura: Lectura
}): Promise<void> {
  const { cuenta, reclamo: r, venta, ahora } = p
  const { venueId } = cuenta
  const etapa = etapaDelReclamo(r.status)
  const texto = avisoDelReclamoDeVenta({
    ...venta,
    etapa,
    importeCents: r.amountCents,
    moneda: r.currency,
    cargoCents: r.chargeAmountCents,
    devueltoCents: r.amountRefundedCents,
    contestado: r.status.endsWith('under_review'),
    limite: r.dueBy,
    porRegistrarCents: porRegistrar(venta, r.amountRefundedCents - mandadoPorAvoqado(venta)),
    zona: p.zona,
    ahora,
  })
  const avisos = await withDeadlockRetry(
    async tx => {
      await abrirCasos(tx, [
        {
          category: CATEGORIA_RECLAMO_DE_VENTA,
          key: llaveDelReclamo(r.id),
          venueId,
          amount: r.currency === 'MXN' ? new Prisma.Decimal(r.amountCents).div(100) : null,
          expectedState: { disputeId: r.id, paymentIntentId: r.paymentIntentId, merchantId: cuenta.id, [venta.entityType]: venta.entityId },
          observedState: { estado: null, etapa: null, avisada: null },
        },
      ])
      const [caso] = await tx.$queryRaw<Array<{ id: string; observedState: Visto; loCerroAlguien: boolean }>>`
        SELECT id, "observedState", ("resolvedAt" IS NOT NULL AND "resolvedBy" IS DISTINCT FROM 'SYSTEM') AS "loCerroAlguien"
        FROM "MoneyAnomaly"
        WHERE "stripeEventId" = ${llaveDelReclamo(r.id)} AND category = ${CATEGORIA_RECLAMO_DE_VENTA}
        FOR UPDATE`
      const antes = caso.observedState
      if (alDia(r, antes, p.lectura)) return []

      const filas = texto && tocaAvisar(r, antes) ? await crearAvisos(tx, { venueId, venta, texto, a: p.destinatarios }) : []
      const observedState = {
        estado: r.status,
        etapa,
        avisada: filas.length > 0 ? etapa : antes.avisada,
        pedida: laPedida(r, antes, filas.length > 0),
        // «Recuperaste los $500» no habla de lo reembolsado: ése no cuenta.
        devueltoAvisado: filas.length > 0 && etapa !== 'GANADO' ? r.amountRefundedCents : (antes.devueltoAvisado ?? null),
        limite: r.dueBy?.toISOString() ?? null,
        razon: r.reason,
        leida: p.lectura.termino.toISOString(),
      }
      await tx.moneyAnomaly.update({
        where: { id: caso.id },
        data: { observedState, ...(antes.etapa === etapa ? {} : comoQuedaElCaso(etapa, caso.loCerroAlguien, ahora)) },
      })
      return filas
    },
    { etiqueta: 'aplicarReclamoDeVenta' },
  )

  await emitirAvisos(venueId, venta, avisos)
}

type Destino = Pick<Venta, 'entityType' | 'entityId' | 'actionUrl' | 'actionLabel'>

/** Un aviso en la campanita por persona, dentro de la transacción del caso. */
export async function crearAvisos(
  tx: Prisma.TransactionClient,
  i: { venueId: string; venta: Destino; texto: { title: string; message: string }; a: string[] },
): Promise<Notification[]> {
  const filas = []
  for (const recipientId of i.a)
    filas.push(
      await tx.notification.create({
        data: {
          recipientId,
          venueId: i.venueId,
          // Uno que ya existe: con uno nuevo, el POS de iOS pierde toda su lista de avisos. No PAYMENT_RECEIVED: el panel le pone la
          // etiqueta «Pago Recibido» a un dinero que se fue.
          type: NotificationType.ALERT,
          priority: NotificationPriority.HIGH,
          ...i.texto,
          entityType: i.venta.entityType,
          entityId: i.venta.entityId,
          actionUrl: i.venta.actionUrl,
          actionLabel: i.venta.actionLabel,
        },
      }),
    )
  return filas
}

/** En vivo, ya guardados. */
export async function emitirAvisos(venueId: string, venta: Destino, avisos: Notification[]): Promise<void> {
  if (avisos.length === 0) return
  const { default: socketManager } = await import('@/communication/sockets')
  for (const n of avisos) {
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: n.id,
        recipientId: n.recipientId,
        venueId,
        userId: n.recipientId,
        type: n.type,
        title: n.title,
        message: n.message,
        priority: 'HIGH',
        isRead: false,
        actionUrl: venta.actionUrl,
        actionLabel: venta.actionLabel,
      })
    } catch {
      // La fila ya está guardada: la verá al abrir la campanita.
    }
  }
}

/** Sólo al cambiar de etapa: uno que ya cerró una persona no se reabre a la hora siguiente. */
export function comoQuedaElCaso(etapa: Etapa, loCerroAlguien: boolean, ahora: Date): Prisma.MoneyAnomalyUpdateInput {
  const resolution = SIN_NADA_QUE_HACER[etapa]
  if (!resolution) return casoAbierto(ahora)
  return loCerroAlguien ? {} : casoCerrado(ahora, resolution)
}

export const casoAbierto = (ahora: Date) => ({
  resolvedAt: null,
  resolvedBy: null,
  resolution: null,
  resolutionKind: null,
  escalatedAt: null,
  dueAt: new Date(ahora.getTime() + PLAZO_MS),
})
export const casoCerrado = (ahora: Date, resolution: string) => ({
  resolvedAt: ahora,
  resolvedBy: 'SYSTEM',
  resolution,
  resolutionKind: 'EXPLICADO',
  dueAt: null,
})
