/**
 * ¿La terminal ya pagada puede salir? (hz:7ec64f51:D2). Se vende desde el día 1 y se envía cuando el negocio ya puede cobrar (founder,
 * 23-dic-2026; cambia su D5 del 17-sep): docs/audit/2026-12-23-terminal-antes-de-los-documentos/promesa.md del workspace.
 *
 * El dinero se devuelve A MANO (en Stripe o desde el banco), quizá semanas después de pagar. Por eso se le pregunta a Stripe en el
 * momento de asignar las series y de marcarla enviada, y cada 6 horas para los pedidos por enviar: así no depende de que Stripe tenga
 * prendido el aviso de las devoluciones o de las disputas.
 */
import Stripe from 'stripe'
import type { Prisma, TerminalOrder } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { getEffectivePaymentConfig } from '@/services/organization-payment-config.service'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { timeout: 10_000, maxNetworkRetries: 1 })

type Pedido = Pick<
  TerminalOrder,
  'id' | 'venueId' | 'orderNumber' | 'paymentMethod' | 'stripePaymentIntentId' | 'fulfillmentStatus' | 'totalCents'
>
type Freno = { motivo: string; devuelto: boolean; disputa?: boolean; enParte?: boolean; sinRespuesta?: boolean }

/** Pagada y sin salir: alguien del equipo la envía o devuelve el dinero. A lo más uno abierto por pedido, en «Casos de dinero». */
const CATEGORIA_SIN_ENVIAR = 'TERMINAL_PAID_NOT_SHIPPED'
const DIAS_SIN_ENVIAR = 14
/** Le sigue el número de caso de ese pedido (0, 1, 2…): dos corridas a la vez arman la misma llave y la base deja una. */
const llaveDelCaso = (orderId: string) => `terminal-sin-enviar:${orderId}:`

/** Ya puede cobrar si tiene sus documentos aprobados o una cuenta de cobro, propia o de su organización. */
export async function faltanDocumentos(venueId: string, kycStatus: string | null | undefined): Promise<boolean> {
  return kycStatus !== 'VERIFIED' && !(await getEffectivePaymentConfig(venueId))
}

/** Lo que el panel avisa antes de pagar y en el pedido. El panel sólo conoce `kycStatus`, no si ya tiene cuenta de cobro. */
export async function esperaDocumentos(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { kycStatus: true } })
  return faltanDocumentos(venueId, venue?.kycStatus)
}

/** Disputas que ya no se llevan el dinero. Cualquier otro estado detiene el envío. */
const DISPUTA_CERRADA_A_FAVOR = ['won', 'warning_closed']

async function comoSigueElCobro(
  paymentIntentId: string | null,
): Promise<'COBRADO' | 'DEVUELTO' | 'EN_DISPUTA' | 'PERDIDO_EN_PARTE' | 'SIN_COBRAR'> {
  if (!paymentIntentId) return 'SIN_COBRAR'
  const intento = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] })
  const cargo = intento.latest_charge as Stripe.Charge | null
  if (intento.status !== 'succeeded' || !cargo) return 'SIN_COBRAR'
  // Sólo la devolución COMPLETA: una parcial (p. ej. un descuento) no quita el derecho a la terminal.
  if (cargo.refunded) return 'DEVUELTO'
  if (!cargo.disputed) return 'COBRADO'
  const { data } = await stripe.disputes.list({ charge: cargo.id, limit: 100 })
  // Lo que el banco ya le regresó, más lo que se le había devuelto: si es todo, es una devolución. Si es una parte, primero terminan las
  // demás disputas (el banco podría regresar ese mismo dinero) y luego decide una persona.
  const perdido = data.filter(d => d.status === 'lost').reduce((suma, d) => suma + d.amount, 0)
  if (perdido > 0 && perdido + (cargo.amount_refunded ?? 0) >= cargo.amount) return 'DEVUELTO'
  if (data.length === 0 || data.some(d => ![...DISPUTA_CERRADA_A_FAVOR, 'lost'].includes(d.status))) return 'EN_DISPUTA'
  return perdido > 0 ? 'PERDIDO_EN_PARTE' : 'COBRADO'
}

/** El pedido terminó (salió o se devolvió): su caso abierto se cierra en el mismo paso, para que no siga dando órdenes. */
export const cerrarCasoDelPedido = (
  db: Pick<Prisma.TransactionClient, 'moneyAnomaly'>,
  orderId: string,
  cierre: { resolutionKind: 'DEVUELTO' | 'EXPLICADO'; resolution: string },
) =>
  db.moneyAnomaly.updateMany({
    where: { category: CATEGORIA_SIN_ENVIAR, stripeEventId: { startsWith: llaveDelCaso(orderId) }, resolvedAt: null },
    data: { ...cierre, resolvedAt: new Date(), resolvedBy: 'SYSTEM' },
  })

/** El pedido queda reembolsado y cancelado (sólo se llama con pedidos que no han salido). */
async function registrarDevolucion(pedido: Pedido): Promise<void> {
  const { count } = await prisma.$transaction(async tx => {
    const cancelado = await tx.terminalOrder.updateMany({
      where: { id: pedido.id, paymentStatus: 'PAID', fulfillmentStatus: pedido.fulfillmentStatus },
      data: {
        paymentStatus: 'REFUNDED',
        fulfillmentStatus: 'CANCELLED',
        serialAssignmentToken: null,
        serialAssignmentTokenExpiresAt: null,
      },
    })
    if (cancelado.count === 1)
      await cerrarCasoDelPedido(tx, pedido.id, {
        resolutionKind: 'DEVUELTO',
        resolution: 'Se devolvió todo el dinero; el pedido se canceló',
      })
    return cancelado
  })
  if (count !== 1) return // Otro lo cambió en ese instante: la siguiente revisión lo ve.
  void logAction({
    staffId: null,
    venueId: pedido.venueId,
    action: 'PEDIDO_TERMINAL_REEMBOLSADO',
    entity: 'TerminalOrder',
    entityId: pedido.id,
    data: { orderNumber: pedido.orderNumber, totalCents: pedido.totalCents, envio: pedido.fulfillmentStatus },
  })
}

/** Los casos de dinero del pedido, el más nuevo primero. */
const casosDelPedido = (orderId: string) =>
  prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_SIN_ENVIAR, stripeEventId: { startsWith: llaveDelCaso(orderId) } },
    select: { id: true, resolvedAt: true, resolutionKind: true, observedState: true },
    orderBy: { detectedAt: 'desc' },
    take: 100,
  })

/** ¿El dinero sigue aquí? Si Stripe no contesta, LANZA: con la duda no se envía. */
async function frenoDelCobro(pedido: Pedido): Promise<Freno | null> {
  let estado: Awaited<ReturnType<typeof comoSigueElCobro>> = 'COBRADO'
  // Quien cerró su caso como «Devuelto» lo confirmó con su referencia (pudo devolverlo por transferencia): el pedido termina ahí.
  if ((await casosDelPedido(pedido.id)).some(c => c.resolutionKind === 'DEVUELTO')) estado = 'DEVUELTO'
  else if (pedido.paymentMethod === 'CARD_STRIPE') {
    try {
      estado = await comoSigueElCobro(pedido.stripePaymentIntentId)
    } catch (err) {
      logger.error('puedeSalir: Stripe no contestó', { orderId: pedido.id, error: err instanceof Error ? err.message : String(err) })
      throw new Error('No pudimos comprobar con Stripe que este pago siga en pie. No la envíes todavía; intenta otra vez en un momento.')
    }
  }
  if (estado === 'DEVUELTO') {
    await registrarDevolucion(pedido)
    return { devuelto: true, motivo: 'No la envíes: ya se devolvió todo el dinero de este pedido.' }
  }
  if (estado === 'EN_DISPUTA')
    return {
      devuelto: false,
      disputa: true,
      motivo: 'No la envíes todavía: el cliente reclamó este cobro con su banco. Revisa la disputa en Stripe.',
    }
  if (estado === 'PERDIDO_EN_PARTE')
    return {
      devuelto: false,
      enParte: true,
      motivo: 'No la envíes: el banco ya le regresó al cliente una parte de este cobro. Devuélvele lo que falte.',
    }
  if (estado === 'SIN_COBRAR')
    return {
      devuelto: false,
      motivo: 'No la envíes todavía: en Stripe este pago no aparece cobrado. Revísalo antes de asignar las series.',
    }
  return null
}

/** ¿El negocio puede recibirla? `null` = sí. */
async function frenoDelNegocio(venueId: string): Promise<Freno | null> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { kycStatus: true, status: true } })
  if (venue && NON_OPERATIONAL_VENUE_STATUSES.includes(venue.status))
    return {
      devuelto: false,
      motivo:
        'No la envíes todavía: este negocio está suspendido o cerrado. Si se reactiva, asigna las series; si no va a volver, devuélvele todo su dinero.',
    }
  if (await faltanDocumentos(venueId, venue?.kycStatus))
    return {
      devuelto: false,
      motivo:
        'No la envíes todavía: este negocio todavía no tiene aprobados sus documentos y no podría cobrar con tarjeta. Pídele los que falten; al aprobarlos te llega el aviso.',
    }
  return null
}

/** Por qué todavía no puede salir, dicho para el equipo; `null` = ya puede. Lo comparten asignar series, marcar enviada y el correo. */
export async function porQueNoSale(pedido: Pedido): Promise<Freno | null> {
  return (await frenoDelNegocio(pedido.venueId)) ?? frenoDelCobro(pedido)
}

/**
 * Cada 6 horas (`tpv-order-expiry`), con los pedidos pagados que no han salido: registra lo que ya se devolvió y abre un caso de dinero
 * por lo que está en disputa o lleva 14 días pagado sin enviarse (no mandó sus documentos, no se aprobaron o se olvidó): se envía o se devuelve.
 * El caso abierto dice siempre el motivo de HOY. Cerrarlo como «Explicado» lo pospone: a los 14 días sin salir nace otro; una disputa que
 * ese caso no conocía no espera.
 */
export async function revisarPagadosSinEnviar(pedidos: (Pedido & { createdAt: Date; speiApprovedAt?: Date | null })[]): Promise<void> {
  const dias = (desde: Date) => Math.floor((Date.now() - desde.getTime()) / (24 * 60 * 60 * 1000))
  for (const pedido of pedidos) {
    try {
      // Un SPEI se puede aprobar semanas después de pedirse (hz:7ec64f51:D13): cuenta desde que se aprobó.
      const pagado = pedido.speiApprovedAt ?? pedido.createdAt
      const viejo = dias(pagado) >= DIAS_SIN_ENVIAR
      const cobro = await frenoDelCobro(pedido).catch((err: Error): Freno => ({ devuelto: false, sinRespuesta: true, motivo: err.message }))
      if (cobro?.devuelto) continue
      const casos = await casosDelPedido(pedido.id)
      const abierto = casos.find(c => !c.resolvedAt)
      // Sin respuesta de Stripe, lo que ya decía el caso vale más que la duda; un pedido viejo sin caso lo abre igual, para tener responsable.
      if (cobro?.sinRespuesta ? abierto || !viejo : !cobro && !viejo && !abierto) continue
      const motivo =
        (cobro ?? (await frenoDelNegocio(pedido.venueId)))?.motivo ??
        'Ya puede salir: envíala y márcala como enviada. Si ya la entregaste, sólo márcala.'
      const siNoSale = cobro?.disputa
        ? 'No devuelvas el dinero por otro lado: si el banco se lo regresa todo, el pedido se cancela solo.'
        : cobro?.sinRespuesta
          ? 'Se vuelve a revisar solo en unas horas.'
          : cobro?.enParte
            ? 'Al devolverlo, cierra este caso como «Devuelto»: el pedido se cancela.'
            : 'Si no va a salir, devuelve todo el dinero y cierra este caso como «Devuelto»: el pedido se cancela.'
      const observedState = {
        texto: `El pedido ${pedido.orderNumber} está pagado y no ha salido (${dias(pagado)} días desde que se pagó). ${motivo} ${siNoSale}`,
        ...(cobro?.disputa ? { disputa: 'Sí' } : {}),
      }
      if (abierto) {
        await prisma.moneyAnomaly.updateMany({ where: { id: abierto.id, resolvedAt: null }, data: { observedState } })
        continue
      }
      const disputaNueva = cobro?.disputa && !casos.some(c => (c.observedState as { disputa?: string } | null)?.disputa)
      if (!disputaNueva && casos.some(c => dias(c.resolvedAt!) < DIAS_SIN_ENVIAR)) continue
      await abrirCasos(prisma, [
        {
          category: CATEGORIA_SIN_ENVIAR,
          key: `${llaveDelCaso(pedido.id)}${casos.length}`,
          venueId: pedido.venueId,
          amount: (pedido.totalCents / 100).toFixed(2),
          expectedState: { texto: 'Una terminal pagada se envía, o se devuelve todo el dinero' },
          observedState,
        },
      ])
    } catch (err) {
      logger.error('revisarPagadosSinEnviar: falló un pedido', {
        orderId: pedido.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
