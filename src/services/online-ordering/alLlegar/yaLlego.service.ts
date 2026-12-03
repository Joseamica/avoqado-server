/**
 * Pedir sin caja prendida (F12, spec §3.4): «Ya llegó». La caja convierte el pedido que la clienta guardó con la tienda cerrada en el
 * folio normal de pagar en caja de «Nadie»: mismo folio y token, 30 min para pagar, y la cuenta nace por el mismo escritor que la
 * tienda (`crearCuentaEnTx`, modo caja). Candados, en todas las vueltas: llave `guardado:<id>` → admisión → `FOR UPDATE` del guardado.
 * Lo que hoy rechazaría el pedido vuelve como desenlace sin escribir nada, y antes de devolver un desenlace de error se relee el
 * guardado bajo su candado: si otra caja ya lo convirtió, gana `YA_LLEGO`.
 * Falta 4c: la prueba revertida de `CAMBIO_DE_TOTAL` (`ahora`, `quitar`) y `FICHA_INACTIVA`.
 */
import { OnlineOrderPaymentMode, OnlineOrderStatus, OrderStatus, Prisma, type OnlineOrderGuardado } from '@prisma/client'
import AppError, { NotFoundError } from '@/errors/AppError'
import { assertOperationalVenue } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { BENEFIT_UNAVAILABLE, type EleccionDeBeneficios } from '../beneficios.service'
import { FOLIO_TIMEOUT_MINUTES, PREFIJO_CUENTA_DE_GUARDADO } from '../constants'
import { despertarPasesTrasCommit } from '../cortesiaDeFolio'
import { prepararCierreEnCero, trasCerrarFolioEnCero, type CierreEnCero } from '../folios.service'
import { crearCuentaEnTx, eleccionNormalizada, lockAdmission, lockKey, prepararPedido, toQuoteSnapshot } from '../order.service'
import type { QuoteResult } from '../quote.service'
import type { PedidoGuardadoRequest } from './guardado.service'
import { guardadoVivo } from './vivo'

type Beneficio = 'PUNTOS' | 'PREMIO' | 'CUPON'
type EstadoFolio = 'POR_PAGAR' | 'POR_ENTREGAR' | 'ENTREGADO' | 'CANCELADO'

export interface YaLlegoResultado {
  outcome: 'OK' | 'YA_LLEGO' | 'VENCIDO' | 'CANCELADO' | 'CAMBIO_DE_TOTAL' | 'PRODUCTO_NO_DISPONIBLE' | 'NO_SE_PUEDE_CONVERTIR'
  orderId?: string
  folio?: string
  pagado?: boolean
  estadoFolio?: EstadoFolio
  antes?: string
  ahora?: string
  quitar?: Beneficio[]
  motivo?: 'FICHA_INACTIVA' | 'PLAN' | 'NEGOCIO_INACTIVO'
  productos?: string[]
}

/** R2 en caja: la cuenta saldría más cara que lo que se aceptó. Revierte el intento entero; nada queda escrito. */
class MasCaroQueLoAceptado extends Error {}

export async function yaLlego(p: {
  venueId: string
  guardadoId: string
  staffId: string | null
  totalAceptado?: string
  quitarBeneficios?: Beneficio[]
  now?: Date
}): Promise<YaLlegoResultado> {
  const { venueId, guardadoId } = p
  // LLEGO es terminal: se contesta sin candados. Cancelado y vencido sí pueden cambiar: se deciden bajo el candado.
  const leido = await prisma.onlineOrderGuardado.findFirst({ where: { id: guardadoId, venueId } })
  if (!leido) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
  if (leido.status === 'LLEGO') return yaLlegoCon(prisma, leido)

  // La fila sólo cambia de estado: el pedido sale de esta lectura y bajo candado sólo se decide si sigue esperando.
  const request = leido.request as unknown as PedidoGuardadoRequest
  const expectedTotal = new Prisma.Decimal(p.totalAceptado ?? leido.total)
  const eleccion = sinLosQuitados(request.beneficios, p.quitarBeneficios)

  // Fuera de candados, como la tienda: negocio operativo y plan (la ruta de la caja no los pide), la cotización en modo caja y el cierre
  // en $0. El modo caja no exige caja viva, horario, pedido mínimo ni horario del día de una categoría; la vigencia de un menú, sí.
  let preparado: QuoteResult
  let cierreEnCero: { marcarCocina: boolean; minutes: number }
  try {
    await assertOperationalVenue(venueId)
    await assertOrderingPlan(venueId)
    preparado = await prepararPedido({ venueId, items: request.items, now: p.now ?? new Date() }, { modoCaja: true })
    cierreEnCero = await prepararCierreEnCero(venueId)
  } catch (error) {
    const desenlace = await desenlaceDeLaPreparacion(venueId, error)
    if (!desenlace) throw error
    return releerBajoCandado(p, { ...desenlace, folio: leido.folio })
  }

  let intento: { r: YaLlegoResultado; cerrado: CierreEnCero | null; premio: boolean }
  try {
    intento = await withDeadlockRetry(
      async tx => {
        const g = await tomarGuardado(tx, venueId, guardadoId)
        if (!g) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
        const ahora = p.now ?? new Date()
        const sinVida = await desenlaceSinVida(tx, g, ahora)
        if (sinVida) return { r: sinVida, cerrado: null, premio: false }

        const created = await crearCuentaEnTx(
          tx,
          {
            venueId,
            externalId: PREFIJO_CUENTA_DE_GUARDADO + leido.id,
            orderNumber: leido.folio,
            quote: toQuoteSnapshot(preparado),
            customer: { name: request.customer.name, phone: leido.verifiedPhone, email: request.customer.email },
            customerId: leido.customerId,
            note: request.note,
            paymentMode: OnlineOrderPaymentMode.PAY_AT_PICKUP,
            trackingToken: leido.trackingToken,
            requestHash: leido.requestHash,
            // El folio normal: 30 min desde que llegó, sin el cierre de la franja (la caja no pide horario).
            acceptDeadlineAt: new Date(ahora.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000),
            whatsappConsent: request.whatsappConsent,
            requiresAcceptance: false,
            channel: request.channel,
            beneficios: leido.customerId ? { customerId: leido.customerId, eleccion } : null,
            validarTotal: total => {
              // R2, también sin ficha (Codex r12): nunca más cara que lo aceptado; si queda más barata, nace con el total menor.
              if (total.gt(expectedTotal)) throw new MasCaroQueLoAceptado()
            },
          },
          { cierreEnCero, reloj: () => p.now ?? new Date() },
        )
        await tx.onlineOrderGuardado.update({
          where: { id: leido.id },
          data: { status: 'LLEGO', llegoAt: ahora, orderId: created.orderId },
        })
        await tx.activityLog.create({
          data: {
            action: 'ONLINE_ORDER_ARRIVED',
            entity: 'OnlineOrderGuardado',
            entityId: leido.id,
            staffId: p.staffId,
            venueId,
            data: { folio: leido.folio, orderId: created.orderId, total: created.total.toFixed(2) },
          },
        })
        const pagado = created.cerrado?.cerrado === true
        const r: YaLlegoResultado = {
          outcome: 'OK',
          orderId: created.orderId,
          folio: leido.folio,
          pagado,
          estadoFolio: pagado ? 'POR_ENTREGAR' : 'POR_PAGAR',
        }
        return { r, cerrado: created.cerrado, premio: created.premio }
      },
      { etiqueta: 'yaLlego', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    if (!(error instanceof MasCaroQueLoAceptado) && !(error instanceof AppError && error.code === BENEFIT_UNAVAILABLE)) throw error
    // Provisional hasta 4c (sin `ahora` ni `quitar`): el intento se revirtió entero.
    return releerBajoCandado(p, { outcome: 'CAMBIO_DE_TOTAL', folio: leido.folio, antes: expectedTotal.toFixed(2) })
  }

  // Después del commit, lo mismo que tras crear un folio de «Nadie» (sin ORDER_CREATED): si nació en $0, su cierre; si canjeó el
  // premio, Wallet.
  const { r, cerrado, premio } = intento
  if (cerrado && r.orderId) trasCerrarFolioEnCero({ venueId, orderId: r.orderId, staffId: p.staffId, ...cierreEnCero }, cerrado)
  if (premio && leido.customerId) despertarPasesTrasCommit(venueId, [leido.customerId])
  return r
}

/** Los candados de «Ya llegó», en el mismo orden en cada transacción, y la fila leída bajo ellos. */
async function tomarGuardado(tx: TxConReintento, venueId: string, guardadoId: string): Promise<OnlineOrderGuardado | null> {
  await lockKey(tx, venueId, PREFIJO_CUENTA_DE_GUARDADO + guardadoId)
  await lockAdmission(tx, venueId)
  await tx.$queryRaw`SELECT 1 FROM "OnlineOrderGuardado" WHERE id = ${guardadoId} AND "venueId" = ${venueId} FOR UPDATE`
  return tx.onlineOrderGuardado.findFirst({ where: { id: guardadoId, venueId } })
}

/** Antes de devolver un desenlace de error, la fila bajo los mismos candados: si ya no espera, manda lo que le pasó. */
async function releerBajoCandado(
  p: { venueId: string; guardadoId: string; now?: Date },
  desenlace: YaLlegoResultado,
): Promise<YaLlegoResultado> {
  return withDeadlockRetry(
    async tx => {
      const g = await tomarGuardado(tx, p.venueId, p.guardadoId)
      return (g && (await desenlaceSinVida(tx, g, p.now ?? new Date()))) ?? desenlace
    },
    { etiqueta: 'releerBajoCandado', ...ORDER_LOCK_WAIT_BUDGET },
  )
}

/** El guardado que ya no espera «Ya llegó»: convertido, cancelado o vencido. `null` si sigue vivo. */
async function desenlaceSinVida(db: Prisma.TransactionClient, g: OnlineOrderGuardado, ahora: Date): Promise<YaLlegoResultado | null> {
  if (g.status === 'LLEGO') return yaLlegoCon(db, g)
  if (g.status === 'CANCELADO' || g.status === 'CANCELADO_POR_CLIENTA') return { outcome: 'CANCELADO', folio: g.folio }
  return guardadoVivo(g, ahora) ? null : { outcome: 'VENCIDO', folio: g.folio }
}

const yaLlegoCon = async (db: Prisma.TransactionClient, g: OnlineOrderGuardado): Promise<YaLlegoResultado> => ({
  outcome: 'YA_LLEGO',
  orderId: g.orderId ?? undefined,
  folio: g.folio,
  estadoFolio: await estadoDelFolio(db, g.venueId, g.orderId),
})

const PEDIDO_CANCELADO = new Set<OnlineOrderStatus>([
  OnlineOrderStatus.REJECTED,
  OnlineOrderStatus.EXPIRED,
  OnlineOrderStatus.CANCELLED_BY_CUSTOMER,
  OnlineOrderStatus.CANCELLED_BY_STAFF,
])

/**
 * Dónde está hoy la cuenta que abrió «Ya llegó» (Codex r9 R9-05, r10 R10-02): el saldo y el estado reales. «Entregado» lo dice el
 * pedido en línea, no la cuenta: el cobro y el cierre en $0 también dejan la cuenta COMPLETED.
 */
async function estadoDelFolio(db: Prisma.TransactionClient, venueId: string, orderId: string | null): Promise<EstadoFolio> {
  const cuenta = orderId
    ? await db.order.findFirst({
        where: { id: orderId, venueId },
        select: { status: true, paymentStatus: true, onlineOrder: { select: { status: true } } },
      })
    : null
  const pedido = cuenta?.onlineOrder?.status
  if (
    !cuenta ||
    cuenta.status === OrderStatus.CANCELLED ||
    cuenta.status === OrderStatus.DELETED ||
    (pedido && PEDIDO_CANCELADO.has(pedido))
  )
    return 'CANCELADO'
  if (pedido === OnlineOrderStatus.COMPLETED) return 'ENTREGADO'
  return pedido === OnlineOrderStatus.ACCEPTED || pedido === OnlineOrderStatus.READY || esVentaCerrada(cuenta.paymentStatus)
    ? 'POR_ENTREGAR'
    : 'POR_PAGAR'
}

/** Los rechazos de la preparación que son desenlaces de la caja; cualquier otro (503 del plan, la base) sale tal cual. */
async function desenlaceDeLaPreparacion(venueId: string, error: unknown): Promise<YaLlegoResultado | null> {
  if (!(error instanceof AppError)) return null
  if (error.code === 'VENUE_NOT_FOUND') return { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'NEGOCIO_INACTIVO' }
  if (error.code === 'PLAN_REQUIRED') return { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' }
  if (error.code !== 'CART_INVALID') return null
  // Producto o extra retirado, o menú vencido por fecha: los nombres, en el orden del pedido (los avisos no los traen).
  const issues = (error.details as { issues?: Array<{ productId?: string }> } | undefined)?.issues ?? []
  const ids = [...new Set(issues.flatMap(i => (i.productId ? [i.productId] : [])))]
  const filas = ids.length
    ? await prisma.product.findMany({ where: { id: { in: ids }, venueId }, select: { id: true, name: true }, take: ids.length })
    : []
  const nombre = new Map(filas.map(f => [f.id, f.name]))
  return { outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ids.flatMap(id => nombre.get(id) ?? []) }
}

/** Los beneficios que eligió menos los que la caja confirmó quitar. */
const sinLosQuitados = (e: EleccionDeBeneficios | null, quitar: Beneficio[] = []) =>
  eleccionNormalizada(
    e && {
      premioId: quitar.includes('PREMIO') ? undefined : e.premioId,
      puntos: quitar.includes('PUNTOS') ? undefined : e.puntos,
      cupon: quitar.includes('CUPON') ? undefined : e.cupon,
    },
  )
