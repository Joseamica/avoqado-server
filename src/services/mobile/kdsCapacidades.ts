/**
 * Qué PUEDE hacer la cocina con un pedido de reparto y con cada renglón (spec KDS Uber §3.3 y
 * «Apps»), decidido en UN solo sitio. La ruta «no tengo este artículo» y el tablero preguntan
 * aquí: si una condición viviera en dos copias, el botón aparecería donde la ruta lo niega. Las
 * apps sólo leen booleanos, nunca re-derivan una regla de negocio.
 */
import { etiquetaDeFicha } from '../../utils/etiquetaDeCuenta'
import { OrderType, Prisma } from '@prisma/client'
import { parseServiceCourseSnapshot } from '@/services/service-courses/serviceCourseContract'

import { reservaViva } from '@/services/delivery-channels/core/deliveryOrderLock'
import { adapterFor } from '@/services/delivery-channels/core/adapterRegistry'
import { proveedorDelPedido } from '@/services/delivery-channels/core/respondToDeliveryOrder.service'
import {
  idsDeEstaciones,
  leerImpresion,
  resolverImpresionReparto,
  type EstacionElegible,
  type ImpresionReparto,
} from '@/services/delivery-channels/core/impresionDelCanal'

/** Cuánto espera una persona antes de poder reintentar un aviso que el proveedor no confirmó (§3.5). */
export const REINTENTO_TRAS_MS = 15 * 60_000
/** Desde cuándo se puede reintentar: la MISMA regla que el CAS del reintento (`lastAttemptAt ≤ now − 15 min`). */
export const reintentableDesde = (lastAttemptAt: Date) => new Date(lastAttemptAt.getTime() + REINTENTO_TRAS_MS)

const COMANDA_ABIERTA = new Set(['NEW', 'PREPARING'])
const VENTA_CERRADA = new Set(['COMPLETED', 'CANCELLED', 'DELETED'])
const EN_CURSO = new Set(['PENDING', 'UNCERTAIN'])

/**
 * ¿Falta aceptar este reparto de proveedor? La venta MANUAL nace `PENDING` y aceptarla sólo pone `providerAcceptedAt`
 * (el status no cambia), así que el status solo no basta. Un solo predicado para `needsAcceptance` y `needsPrint`.
 */
export function faltaAceptar(v: { type: string; status: string; conProveedor: boolean; providerAcceptedAt: Date | null }): boolean {
  return v.type === OrderType.DELIVERY && v.conProveedor && v.status === 'PENDING' && (v.providerAcceptedAt ?? null) === null
}

/** Estados de `DeliveryLineAction.status` (contrato de las apps: `lineActionState`). */
export type EstadoRetiro = 'PENDING' | 'UNCERTAIN' | 'CONFIRMED' | 'REJECTED'

export type Bloqueo =
  | 'LINE_ID_MISSING'
  | 'NOT_DELIVERY'
  | 'LINK_UNRESOLVED'
  | 'UNSUPPORTED_PROVIDER'
  | 'NOT_ACCEPTED'
  | 'ALREADY_READY'
  | 'DELIVERY_OP_IN_PROGRESS'
  | 'LINE_ACTION_IN_PROGRESS'

type Renglon = { orderItemId: string | null; esReparto: boolean; conLink: boolean; conCapacidad: boolean; externalLineId: string | null }
type PedidoVivo = {
  providerAcceptedAt: Date | null
  readyReportedAt: Date | null
  deliveryOpInFlight: string | null
  deliveryOpInFlightAt: Date | null
}

/** §3.3 paso 1, en el orden del spec: ¿de qué renglón, de qué pedido y de qué proveedor hablamos? */
export function bloqueoDelRenglon(r: Renglon): Bloqueo | null {
  if (!r.orderItemId) return 'LINE_ID_MISSING'
  if (!r.esReparto) return 'NOT_DELIVERY'
  if (!r.conLink) return 'LINK_UNRESOLVED'
  if (!r.conCapacidad) return 'UNSUPPORTED_PROVIDER'
  if (!r.externalLineId) return 'LINE_ID_MISSING'
  return null
}

/** §3.3 paso 3: precondiciones de una operación NUEVA sobre el pedido. */
export function bloqueoDelPedido(o: PedidoVivo, comandaStatus: string, accionEnCurso: boolean): Bloqueo | null {
  if (!o.providerAcceptedAt) return 'NOT_ACCEPTED'
  if (o.readyReportedAt || !COMANDA_ABIERTA.has(comandaStatus)) return 'ALREADY_READY'
  if (reservaViva(o)) return 'DELIVERY_OP_IN_PROGRESS'
  if (accionEnCurso) return 'LINE_ACTION_IN_PROGRESS'
  return null
}

/** Predicado COMPLETO del botón «No tengo este artículo»: pertenencia + nada hecho sobre el renglón (§3.3 paso 2) + precondiciones. */
export function puedeReportarAgotado(r: Renglon, renglonTocado: boolean, o: PedidoVivo, comandaStatus: string, accionEnCurso: boolean) {
  return !bloqueoDelRenglon(r) && !renglonTocado && !bloqueoDelPedido(o, comandaStatus, accionEnCurso)
}

/**
 * «Cancelar pedido» [C-15]: reparto abierto, sin «listo» avisado, sin otra salida en vuelo ni retiro en curso. Y con su canal
 * resuelto (`conLink`): `deny` lo resuelve por `contexto`, y sin él contestaría 404 al botón que el tablero pintó.
 */
export function puedeCancelarReparto(v: PedidoVivo & { type: string; status: string; conLink: boolean }, accionEnCurso: boolean): boolean {
  return (
    v.type === OrderType.DELIVERY && v.conLink && !VENTA_CERRADA.has(v.status) && !v.readyReportedAt && !reservaViva(v) && !accionEnCurso
  )
}

// ── Carga por LOTE para el tablero: consultas fijas por llamada, nunca una por comanda ──────────

type Accion = { status: string; attempts: number; lastAttemptAt: Date }
export type VentaDeComanda = PedidoVivo & {
  id: string
  type: string
  status: string
  /**
   * 🔴 Reparto de un PROVEEDOR (`externalId` `PROVEEDOR:id` con adaptador). `type === DELIVERY` solo NO basta: el POS deja
   * marcar «Entrega» una venta propia, sin proveedor al que avisarle nada.
   */
  conProveedor: boolean
  conLink: boolean
  conCapacidad: boolean
  accionEnCurso: boolean
  /** Retiro por `lineId` del proveedor. */
  retiros: Map<string, Accion>
  /** Renglón de la venta por `OrderItem.id`. */
  renglones: Map<string, { externalLineId: string | null; removedAt: Date | null }>
  /** La mesa de la cuenta HOY (si el mesero la movió, la cocina ve la nueva). `null` = sin mesa. */
  tableNumber: string | null
  /** Aditivo: la mesa como se muestra (la ficha de barra, el nombre de la cuenta). */
  etiqueta: string | null
  /** hz:15ec4b14:D25: la nota de la cuenta HOY («alérgico a la nuez»), en un solo renglón. `null` = sin nota. */
  nota: string | null
  /** La nota de la cuenta donde vive HOY cada renglón del lote, por `OrderItem.id`: al separar, el renglón se va y su comanda se queda. */
  notasDeRenglones: Map<string, string>
  /** El tiempo («Aperitivos») de cada renglón, por `OrderItem.id`. Sólo los que tienen. */
  cursos: Map<string, string>
  /** Dónde se imprime este reparto de proveedor (la elección de su canal). `null` si no es reparto de proveedor. */
  impresionReparto: ImpresionReparto | null
}

/** Al cancelar o juntar, ese campo guarda «Cancelada: …» o «Fusionada en …»: no es una nota para la cocina. */
const notaDe = (cuenta?: { status: string; specialRequests: string | null }): string | null =>
  !cuenta || cuenta.status === 'CANCELLED' || cuenta.status === 'DELETED'
    ? null
    : cuenta.specialRequests?.trim().replace(/\s+/g, ' ') || null

type ComandaCruda = { orderId: string | null; items?: Array<{ orderItemId?: string | null }> }

/**
 * Las ventas de un lote de comandas con todo lo que el predicado necesita. Consultas FIJAS (hasta
 * cinco) sea cual sea el número de comandas, cada una acotada por los ids del lote.
 */
export async function ventasDeComandas(db: Prisma.TransactionClient, venueId: string, comandas: ComandaCruda[]) {
  const orderIds = [...new Set(comandas.map(k => k.orderId).filter((id): id is string => Boolean(id)))]
  const ventas = orderIds.length
    ? await db.order.findMany({
        where: { id: { in: orderIds }, venueId },
        select: {
          id: true,
          type: true,
          status: true,
          externalId: true,
          deliveryChannelLinkId: true,
          providerAcceptedAt: true,
          readyReportedAt: true,
          deliveryOpInFlight: true,
          deliveryOpInFlightAt: true,
          customerName: true,
          specialRequests: true,
          table: { select: { number: true, isTabSlot: true } },
        },
        take: orderIds.length,
      })
    : []
  // El tiempo de cada platillo (3.6): la comanda liga cada renglón con el suyo por `orderItemId`.
  const conVenta = new Set(ventas.map(v => v.id))
  const cursoIds = [
    ...new Set(
      comandas
        .filter(k => k.orderId && conVenta.has(k.orderId))
        .flatMap(k => (k.items ?? []).map(i => i.orderItemId))
        .filter((id): id is string => Boolean(id)),
    ),
  ]
  const reparto = ventas.filter(v => v.type === OrderType.DELIVERY)
  const ids = reparto.map(v => v.id)
  const esDeReparto = new Set(ids)
  const linkIds = [...new Set(reparto.map(v => v.deliveryChannelLinkId).filter((id): id is string => Boolean(id)))]
  const renglonIds = [
    ...new Set(
      comandas
        .filter(k => k.orderId && esDeReparto.has(k.orderId))
        .flatMap(k => (k.items ?? []).map(i => i.orderItemId))
        .filter((id): id is string => Boolean(id)),
    ),
  ]
  const [links, acciones, renglones, cursos] = await Promise.all([
    linkIds.length
      ? db.deliveryChannelLink.findMany({
          where: { id: { in: linkIds }, venueId },
          select: { id: true, provider: true, config: true },
          take: linkIds.length,
        })
      : [],
    // Todas las acciones del pedido (no sólo REMOVE_ITEM): «un cambio a la vez» mira cualquiera en curso.
    ids.length
      ? db.deliveryLineAction.findMany({
          where: { venueId, orderId: { in: ids } },
          select: { orderId: true, lineId: true, action: true, status: true, attempts: true, lastAttemptAt: true },
        })
      : [],
    renglonIds.length
      ? db.orderItem.findMany({
          where: { id: { in: renglonIds }, orderId: { in: ids } },
          select: { id: true, orderId: true, externalLineId: true, removedAt: true },
          take: renglonIds.length,
        })
      : [],
    cursoIds.length
      ? db.orderItem.findMany({
          where: { id: { in: cursoIds }, order: { venueId } },
          select: {
            id: true,
            orderId: true,
            course: true,
            serviceCourse: true,
            order: { select: { status: true, specialRequests: true } },
          },
          take: cursoIds.length,
        })
      : [],
  ])
  const linkPorId = new Map(links.map(l => [l.id, l]))
  // UNA consulta extra por llamada, y sólo si algún canal del lote eligió estaciones.
  const estacionIds = [...new Set(links.flatMap(l => idsDeEstaciones(leerImpresion(l.config))))]
  const estaciones = new Map<string, EstacionElegible>(
    (estacionIds.length
      ? await db.printStation.findMany({
          where: { venueId, id: { in: estacionIds } },
          select: { id: true, active: true, sendsComanda: true },
          take: estacionIds.length,
        })
      : []
    ).map(e => [e.id, e]),
  )
  const accionesDe = agrupar(acciones)
  const renglonesDe = agrupar(renglones)
  const cursosDe = agrupar(cursos)
  const notasDeRenglones = new Map(
    cursos.flatMap(r => {
      const nota = notaDe(r.order)
      return nota ? [[r.id, nota] as [string, string]] : []
    }),
  )

  const porId = new Map<string, VentaDeComanda>()
  for (const { table, customerName, specialRequests, ...v } of ventas) {
    const origen = v.type === OrderType.DELIVERY ? proveedorDelPedido(v.externalId) : null
    const link = v.deliveryChannelLinkId ? linkPorId.get(v.deliveryChannelLinkId) : undefined
    const propias = accionesDe.get(v.id) ?? []
    porId.set(v.id, {
      ...v,
      conProveedor: Boolean(origen),
      // ponytail: sólo el link propio de la orden. `contexto` además cae al evento originador para
      // órdenes previas a `deliveryChannelLinkId`; aquí esas salen sin botón (falso negativo seguro,
      // sólo las que estaban en cocina al desplegar). Si hiciera falta, cargar esos eventos por lote.
      conLink: Boolean(origen && link && link.provider === origen.provider),
      conCapacidad: Boolean(origen && typeof adapterFor(origen.provider).resolveFulfillmentIssues === 'function'),
      accionEnCurso: propias.some(a => EN_CURSO.has(a.status)),
      retiros: new Map(propias.filter(a => a.action === 'REMOVE_ITEM').map(a => [a.lineId, a])),
      renglones: new Map((renglonesDe.get(v.id) ?? []).map(r => [r.id, r])),
      tableNumber: table?.number ?? null,
      etiqueta: etiquetaDeFicha({ table, customerName }),
      nota: notaDe({ status: v.status, specialRequests }),
      notasDeRenglones,
      // El link sólo vale si es del proveedor del pedido (misma regla que `conLink`); si no, el default (como el salón).
      impresionReparto: origen
        ? resolverImpresionReparto(
            origen.provider,
            leerImpresion(link && link.provider === origen.provider ? link.config : undefined),
            estaciones,
          )
        : null,
      cursos: new Map(
        (cursosDe.get(v.id) ?? []).flatMap(r => {
          let label = r.course
          try {
            label = parseServiceCourseSnapshot(r.serviceCourse)?.label ?? label
          } catch {
            /* legacy rows retain their course */
          }
          return label ? [[r.id, label] as [string, string]] : []
        }),
      ),
    })
  }
  return porId
}

/**
 * La mesa, la nota de la cuenta y el tiempo de cada platillo (3.6): una comanda de mesa decía «En tienda» sin decir cuál. Van en TODA comanda
 * con venta, `null` cuando no hay; las apps viejas ignoran los campos nuevos.
 */
export function anexarMesaYTiempos<B extends { items: Array<{ id: string }> }>(base: B, k: ComandaConRenglones, v: VentaDeComanda) {
  const renglonDe = new Map((k.items ?? []).map(item => [item.id, item.orderItemId ?? null]))
  // La de su cuenta y la de las cuentas a las que se fue algo de esta comanda al separar. De una alergia, mejor leer de más que de menos.
  const notas = new Set([v.nota, ...[...renglonDe.values()].map(id => id && v.notasDeRenglones.get(id))].filter(Boolean))
  return {
    ...base,
    tableNumber: v.tableNumber,
    etiqueta: v.etiqueta,
    specialRequests: [...notas].join(' · ') || null,
    items: base.items.map(item => {
      const renglon = renglonDe.get(item.id)
      return { ...item, course: (renglon && v.cursos.get(renglon)) ?? null }
    }),
  }
}

function agrupar<T extends { orderId: string }>(filas: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const f of filas) (m.get(f.orderId) ?? m.set(f.orderId, []).get(f.orderId)!).push(f)
  return m
}

type ComandaConRenglones = { status: string; items?: Array<{ id: string; orderItemId?: string | null; removedAt?: Date | null }> }

/** Los campos de capacidad de una comanda de reparto y de cada renglón, por el ID del renglón (spec «Apps», opcionales). */
export function capacidadesDeComanda(k: ComandaConRenglones, v: VentaDeComanda) {
  const renglones = new Map((k.items ?? []).map(item => [item.id, capacidadesDelRenglon(item, k.status, v)]))
  return {
    comanda: {
      canCancelDelivery: puedeCancelarReparto(v, v.accionEnCurso),
      deliveryOpInFlight: reservaViva(v) ? v.deliveryOpInFlight : null,
      hasLineActionInProgress: v.accionEnCurso,
    },
    renglones,
  }
}

/**
 * Pega las capacidades a la comanda ya formateada. Sólo en un reparto de PROVEEDOR: en lo demás no se agrega ni una
 * llave. 🔴 Cada renglón las recibe por su ID, nunca por posición: un filtro u orden futuro en el formateo le pondría
 * a un platillo el botón de otro, y la cocina le avisaría al proveedor que falta lo que no falta.
 */
export function anexarCapacidades<B extends { items: Array<{ id: string }> }>(base: B, k: ComandaConRenglones, v: VentaDeComanda) {
  if (v.type !== OrderType.DELIVERY || !v.conProveedor) return base
  const { comanda, renglones } = capacidadesDeComanda(k, v)
  return {
    ...base,
    ...comanda,
    impresionReparto: v.impresionReparto,
    items: base.items.map(item => ({ ...item, ...renglones.get(item.id) })),
  }
}

function capacidadesDelRenglon(item: NonNullable<ComandaConRenglones['items']>[number], comandaStatus: string, v: VentaDeComanda) {
  const oi = item.orderItemId ? v.renglones.get(item.orderItemId) : undefined
  const retiro = oi?.externalLineId ? v.retiros.get(oi.externalLineId) : undefined
  const renglon: Renglon = {
    orderItemId: item.orderItemId ?? null,
    esReparto: true,
    conLink: v.conLink,
    conCapacidad: v.conCapacidad,
    externalLineId: oi?.externalLineId ?? null,
  }
  return {
    removedAt: (item.removedAt ?? oi?.removedAt)?.toISOString() ?? null,
    canReportOutOfStock: puedeReportarAgotado(renglon, Boolean(oi?.removedAt || retiro), v, comandaStatus, v.accionEnCurso),
    lineActionState: (retiro?.status as EstadoRetiro | undefined) ?? null,
    lineActionAttempts: retiro?.attempts ?? null,
    canRetryAt: retiro && EN_CURSO.has(retiro.status) ? reintentableDesde(retiro.lastAttemptAt).toISOString() : null,
  }
}
