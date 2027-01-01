/**
 * Mobile KDS Service
 *
 * Kitchen Display System management for mobile apps (iOS, Android).
 * Creates, lists, and updates KDS orders that kitchen staff sees
 * on the display after a payment completes with products.
 */

import logger from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError, ProviderUnavailableError } from '../../errors/AppError'
import { contexto, markDeliveryOrderReady } from '@/services/delivery-channels/core/respondToDeliveryOrder.service'
import type { CourierInfo } from '@/services/delivery-channels/core/types'
import prisma from '../../utils/prismaClient'
import { OrderStatus } from '@prisma/client'
import type { KdsOrder, KdsOrderItem, KdsOrderStatus, Prisma } from '@prisma/client'
import {
  anexarCapacidades,
  anexarMesaYTiempos,
  faltaAceptar,
  ventasDeComandas,
  type EstadoRetiro,
  type VentaDeComanda,
} from './kdsCapacidades'
import { toKdsModifierLabels } from '../kds/kdsModifierLabels'
import { venueTienePantallaDeCocina } from '../kds/kitchenDisplayStations'
import { authorKitchenTickets } from '../kds/kitchenTicketAuthoring.service'
import { KITCHEN_STALENESS_MS } from '../kds/kitchenTicketPlanning'
import { RECIENTES_VENTANA_MS, recallPreparationTicket } from '../kds/kitchenPreparation.service'

// Use string constants instead of Prisma enum to avoid runtime import issues with tsx
const KdsStatus = {
  NEW: 'NEW' as const,
  PREPARING: 'PREPARING' as const,
  READY: 'READY' as const,
  COMPLETED: 'COMPLETED' as const,
}
const VALID_STATUSES = ['NEW', 'PREPARING', 'READY', 'COMPLETED']

// La forma única de los modificadores vive en `services/kds/kdsModifierLabels` (también la usa el armado de
// comandas del servidor). Se re-exporta para no romper a quien ya la importa de aquí.
export { toKdsModifierLabels, type KdsModifierInput } from '../kds/kdsModifierLabels'

/**
 * Lee la columna cruda. Tolera JSON corrupto A PROPÓSITO: `JSON.parse` suelto tiraba TODO el
 * endpoint con un throw, o sea que una fila mala dejaba a la cocina sin las otras 30
 * comandas. Perder un modificador es malo; perder el tablero completo es peor.
 */
export function parseKdsModifiers(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    return toKdsModifierLabels(JSON.parse(raw))
  } catch {
    logger.warn(`KDS: modificadores ilegibles en la comanda, se muestran vacíos: ${raw.slice(0, 120)}`)
    return []
  }
}

// MARK: - Types

export interface CreateKdsOrderItemInput {
  productName: string
  quantity: number
  modifiers?: string[]
  notes?: string | null
}

export interface CreateKdsOrderInput {
  orderNumber: string
  orderType?: string
  orderId?: string | null
  items: CreateKdsOrderItemInput[]
}

export interface KdsOrderResponse {
  id: string
  orderNumber: string
  orderType: string
  orderId: string | null
  status: KdsOrderStatus
  preparationVersion?: number
  /** Falta que la cocina lo acepte en la app de delivery (sólo en canales MANUAL). */
  needsAcceptance?: boolean
  /** ¿Falta que un aparato reclame e imprima esta comanda? Sólo para pedidos de marketplace. */
  needsPrint?: boolean
  /**
   * Nombre y contacto (con PIN) del cliente, para pedidos de delivery — la cocina lee esta
   * pantalla y no el detalle de la orden. `null` en comandas que no son de reparto.
   */
  customerName?: string | null
  customerContact?: string | null
  /** Reparto (Tarea 16): lo decide el servidor, las apps sólo leen. Ausentes fuera de reparto. */
  canCancelDelivery?: boolean
  deliveryOpInFlight?: string | null
  hasLineActionInProgress?: boolean
  /** Etapa 3 (spec §6): el folio y la estación, para juntar por folio lo que llegó por WiFi y marcar LISTO sin red. */
  sourceKey?: string | null
  printStationId?: string | null
  /** Salió en papel de respaldo (ISO). */
  fallbackPrintedAt?: string | null
  /** 3.6: la mesa de la cuenta («8»), para que la cocina lea «Mesa 8» y no «En tienda». `null` = sin mesa. */
  tableNumber?: string | null
  /** hz:15ec4b14:D25: la nota de la cuenta («alérgico a la nuez»), leída de la cuenta viva. `null` = sin nota. */
  specialRequests?: string | null
  /** hz:0555ee15:D28: ya no hay nada que preparar porque la caja lo canceló; se queda tachada hasta «Enterado». Sólo si lo hay. */
  cancelNotice?: true
  items: Array<{
    id: string
    productName: string
    quantity: number
    modifiers: string[]
    notes: string | null
    removedAt?: string | null
    canReportOutOfStock?: boolean
    lineActionState?: EstadoRetiro | null
    lineActionAttempts?: number | null
    canRetryAt?: string | null
    /** 3.6: el tiempo del platillo («Aperitivos»). `null` = sin tiempo (se prepara de inmediato). */
    course?: string | null
    /** El renglón de la venta (ya viajaba en la respuesta; tipado para D17). */
    orderItemId?: string | null
    /** D17: en cuántas estaciones se prepara este producto (sólo comandas por tiempos del tablero). */
    stationCount?: number
  }>
  startedAt: string | null
  completedAt: string | null
  createdAt: string
}

// MARK: - List KDS Orders

/**
 * Get active KDS orders for a venue, filtered by status.
 * Default: NEW, PREPARING, READY (active orders only).
 */
/**
 * Tope de comandas por lectura del tablero. Una cocina real no tiene 100 pendientes a la vez;
 * el tope existe para cuando NADIE las termina: el POS crea una comanda por venta y un negocio
 * sin pantalla de cocina las acumula. Testarudo juntó 3,068 y, al abrir la pantalla una vez
 * (2026-09-24), el servidor leyó 3,068 comandas + 3,060 ventas — y la pantalla sondea cada 10 s.
 */
export const KDS_LIST_MAX = 100

function statusesDelFiltro(statusFilter?: string): KdsOrderStatus[] {
  if (!statusFilter) return [KdsStatus.NEW, KdsStatus.PREPARING, KdsStatus.READY] as KdsOrderStatus[]
  return statusFilter
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter(s => VALID_STATUSES.includes(s)) as KdsOrderStatus[]
}

/**
 * Qué comandas ve un tablero (spec 2026-09-27 §3). Aplica a TODAS las listas y conteos, con o sin estación, para
 * que las pantallas viejas tampoco vean lo impreso en papel ni lo anterior a prender la pantalla.
 */
async function filtroDelTablero(venueId: string, statuses: KdsOrderStatus[], stationId?: string): Promise<Prisma.KdsOrderWhereInput> {
  let desde: Date | null
  if (stationId) {
    // SIN filtrar por `hasKitchenDisplay`: al apagar la pantalla su `kitchenDisplaySince` se conserva, y sin él el
    // tablero perdía el filtro de fecha y se llenaba del rezago viejo «Sin estación».
    const estacion = await prisma.printStation.findFirst({ where: { id: stationId, venueId }, select: { kitchenDisplaySince: true } })
    // Estación inexistente o de otro negocio: no ve nada (nunca todo el venue).
    if (!estacion) return { venueId, id: { in: [] } }
    desde = estacion.kitchenDisplaySince
  } else {
    const pantallas = await prisma.printStation.findMany({
      where: { venueId, hasKitchenDisplay: true },
      select: { kitchenDisplaySince: true },
      take: 50,
    })
    desde = pantallas.reduce<Date | null>(
      (min, p) => (p.kitchenDisplaySince && (!min || p.kitchenDisplaySince < min) ? p.kitchenDisplaySince : min),
      null,
    )
  }
  const condiciones: Prisma.KdsOrderWhereInput[] = [{ fallbackPrintedAt: null }]
  // Borrón y cuenta nueva: la fecha sólo esconde el REZAGO sin folio de antes de la etapa 3.
  // Full-testing 27-sep: apagar→prender (o mover/borrar la estación) re-sella `kitchenDisplaySince`
  // y eso NO puede esconder lo que el servidor ya armó — decisión del founder. Uber (sin folio) sigue
  // exento por tipo; cualquier fila CON folio (`sourceKey`) queda exenta por folio.
  if (desde) condiciones.push({ OR: [{ orderType: 'DELIVERY' }, { sourceKey: { not: null } }, { createdAt: { gte: desde } }] })
  // Lo suyo, lo «Sin estación» y lo de una estación que ya no tiene pantalla activa (si no, nadie lo vería).
  if (stationId) {
    condiciones.push({
      OR: [
        { printStationId: stationId },
        { printStationId: null },
        { printStation: { OR: [{ hasKitchenDisplay: false }, { active: false }] } },
      ],
    })
  }
  return { venueId, status: { in: statuses }, AND: condiciones }
}

/**
 * El TABLERO (lo que la cocina tiene que hacer) = `filtroDelTablero` menos dos cosas (D17, founder 20-nov-2026):
 *  - la comanda con tiempos (v1) cuya cocina ya terminó: READY significa «la cocina acabó, falta que la caja entregue». Sale de
 *    la pantalla y entra a «Recientes»; la caja la sigue viendo en «Servicio y entregas» porque su estado NO cambia.
 *  - lo archivado al cerrar el día (`archivedAt`).
 * 🔴 SÓLO a la pantalla que pide `kitchenDoneVersion>=1` (FLAUTAS_C, 21-nov; `codex-apps-viejas.md` #2). Las apps viejas (ANDROID
 * 2.25.32+, WINDOWS 2.25.39+, iOS 1.15.12) guardan la copia de la comanda que llegó por WiFi hasta que el servidor se la devuelve
 * (`retirarPendientes`), y la de tiempos nunca vence por edad: si el servidor dejara de mandarla, esa copia (o un envío del WiFi
 * que llegue después) reaparecería como «sólo local». A ellas el tablero les llega EXACTAMENTE como antes de D17.
 * «Recientes» NO pasa por aquí: usa `filtroDelTablero` directo.
 */
async function filtroDelTableroActivo(
  venueId: string,
  statuses: KdsOrderStatus[],
  stationId: string | undefined,
  pantallaNueva: boolean,
  /** La pantalla sabe quitar con «Enterado» la que se quedó sin nada porque la caja lo canceló (`cancelNoticeVersion>=1`, hz:0555ee15:D28). */
  conAvisos = false,
): Promise<Prisma.KdsOrderWhereInput> {
  const base = await filtroDelTablero(venueId, statuses, stationId)
  if (!pantallaNueva) return base
  const previas = Array.isArray(base.AND) ? base.AND : base.AND ? [base.AND] : []
  const sinTerminadas: Prisma.KdsOrderWhereInput = { NOT: { preparationVersion: 1, status: KdsStatus.READY } }
  if (!conAvisos || !base.status) return { ...base, AND: [...previas, { archivedAt: null }, sinTerminadas] }
  const { status, ...resto } = base
  const desde = new Date(Date.now() - KITCHEN_STALENESS_MS)
  return { ...resto, AND: [...previas, { archivedAt: null }, { OR: [{ status, ...sinTerminadas }, { cancelNoticeAt: { gte: desde } }] }] }
}

/** Cuántas comandas coinciden en total: lo que el tope deja fuera no se pierde en silencio. */
export async function countKdsOrders(
  venueId: string,
  statusFilter?: string,
  stationId?: string,
  pantallaNueva = false,
  conAvisos = false,
): Promise<number> {
  return prisma.kdsOrder.count({
    where: await filtroDelTableroActivo(venueId, statusesDelFiltro(statusFilter), stationId, pantallaNueva, conAvisos),
  })
}

export interface KdsBoardPageOptions {
  urgencyVersion: 1
  offset?: number
  limit?: number
}

export async function listKdsOrders(
  venueId: string,
  statusFilter?: string,
  stationId?: string,
  page?: KdsBoardPageOptions,
  /** La pantalla pide `kitchenDoneVersion>=1`: no recibe lo que la cocina terminó ni lo archivado (ver `filtroDelTableroActivo`). */
  pantallaNueva = false,
  conAvisos = false,
): Promise<KdsOrderResponse[]> {
  const offset = page?.offset ?? 0
  const limit = page?.limit ?? KDS_LIST_MAX
  if (
    page &&
    (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > KDS_LIST_MAX)
  ) {
    throw new BadRequestError('La página de cocina debe tener entre 1 y 100 comandas y un desplazamiento válido')
  }
  const base = await filtroDelTableroActivo(venueId, statusesDelFiltro(statusFilter), stationId, pantallaNueva, conAvisos)
  let orders: Array<KdsOrder & { items: KdsOrderItem[] }>
  if (page?.urgencyVersion === 1) {
    const priority: Prisma.KdsOrderWhereInput = {
      preparationVersion: 1,
      items: {
        some: {
          AND: [
            {
              OR: [
                { preparation: { path: ['urgency', 'acknowledged'], equals: false } },
                { preparation: { path: ['urgency', 'acknowledged'], equals: true } },
              ],
            },
            { OR: ['HELD', 'PENDING', 'PREPARING'].map(state => ({ preparation: { path: [state], gt: 0 } })) },
          ],
        },
      },
    }
    const urgentCount = await prisma.kdsOrder.count({ where: { ...base, AND: [base, priority] } })
    const urgentTake = Math.min(limit, Math.max(0, urgentCount - offset))
    const urgent =
      urgentTake > 0
        ? await prisma.kdsOrder.findMany({
            where: { ...base, AND: [base, priority] },
            include: { items: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            skip: offset,
            take: urgentTake,
          })
        : []
    const remaining = limit - urgent.length
    const normal =
      remaining > 0
        ? await prisma.kdsOrder.findMany({
            where: { ...base, AND: [base, { NOT: priority }] },
            include: { items: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            skip: Math.max(0, offset - urgentCount),
            take: remaining,
          })
        : []
    orders = [...urgent, ...normal]
  } else {
    // Preserve the legacy first page and response array for installed clients.
    orders = (
      await prisma.kdsOrder.findMany({
        where: base,
        include: { items: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: KDS_LIST_MAX,
      })
    ).reverse()
  }

  // 🔴 Consultas aparte y no un `include`: `KdsOrder.orderId` es un `String?` SUELTO, sin relación con
  // `Order` — un `include` revienta en runtime (y la orden puede estar borrada: ausencia = "no falta
  // aceptar", no error). Falta aceptar = `faltaAceptar`: venta PENDING y SIN `providerAcceptedAt` (aceptar
  // guarda esa marca y la venta sigue PENDING); mientras falte, el reloj de ~11.5 min corre y no se imprime.
  // Las capacidades del reparto (Tarea 16) salen del MISMO lote: consultas fijas.
  const ventas = await ventasDeComandas(prisma, venueId, orders)

  const estaciones = await estacionesPorProducto(venueId, orders)
  return orders.map(o => {
    const comanda = conEstaciones(formatKdsOrderConVenta(o, o.orderId ? ventas.get(o.orderId) : undefined), estaciones)
    return conAvisos && o.cancelNoticeAt ? { ...comanda, cancelNotice: true as const } : comanda
  })
}

/**
 * hz:6ee38407:D2, regla D: los folios de esta estación que la cocina terminó (`kitchenDoneAt`) o que se archivaron en la última
 * hora. La tablet retira sus copias locales (las que llegaron sólo por WiFi) de esos folios: si no, una comanda terminada en otra
 * pantalla reaparecería como «sólo local». Viaja APARTE del arreglo de comandas, que no cambia de forma.
 */
export const KDS_CERRADAS_RECIENTES_MAX = 200

export async function listCerradasRecientes(venueId: string, stationId?: string): Promise<string[]> {
  const desde = new Date(Date.now() - RECIENTES_VENTANA_MS)
  const consulta = async (
    statuses: KdsOrderStatus[],
    extra: Prisma.KdsOrderWhereInput,
    orderBy: Prisma.KdsOrderOrderByWithRelationInput[],
  ) =>
    prisma.kdsOrder.findMany({
      where: { ...(await filtroDelTablero(venueId, statuses, stationId)), sourceKey: { not: null }, ...extra },
      select: { sourceKey: true },
      orderBy,
      take: KDS_CERRADAS_RECIENTES_MAX,
    })
  // Dos consultas y no un OR: cada una entra por un índice que ya existe (sin migración).
  const [archivadas, terminadas] = await Promise.all([
    // `@@index([archivedAt, status, createdAt])`: sólo recorre lo archivado en la última hora.
    consulta(VALID_STATUSES as KdsOrderStatus[], { archivedAt: { gte: desde } }, [{ archivedAt: 'desc' }, { id: 'desc' }]),
    // `@@index([venueId, preparationVersion, status, id])`: sólo v1 lleva kitchenDoneAt.
    // ponytail: ese índice no tiene la hora, así que recorre TODAS las v1 READY/COMPLETED del negocio (crecen con cada comanda con
    // tiempos y no se borran) y filtra por `kitchenDoneAt`. Techo: las v1 terminadas de su historia. Arreglo:
    // `@@index([venueId, kitchenDoneAt])` CONCURRENTLY en su propia migración.
    consulta([KdsStatus.READY, KdsStatus.COMPLETED] as KdsOrderStatus[], { preparationVersion: 1, kitchenDoneAt: { gte: desde } }, [
      { kitchenDoneAt: 'desc' },
      { id: 'desc' },
    ]),
  ])
  if (archivadas.length === KDS_CERRADAS_RECIENTES_MAX || terminadas.length === KDS_CERRADAS_RECIENTES_MAX) {
    logger.warn('KDS: cerradasRecientes llegó al tope; la tablet puede conservar alguna copia local de más', {
      venueId,
      stationId,
      archivadas: archivadas.length,
      terminadas: terminadas.length,
    })
  }
  return [...new Set([...archivadas, ...terminadas].map(f => f.sourceKey!))]
}

/**
 * hz:6ee38407:D4: de los folios que la tablet todavía guarda como copia local (le llegaron por WiFi y el tablero no se los devolvió),
 * los que el SERVIDOR ya cerró: existen y el tablero activo de esa pantalla ya no los manda (archivados, v1 terminados, entregados o
 * con papel de respaldo). Un folio que el SERVIDOR no tiene nunca sale aquí: la caja puede seguir sin red. Sin ventana de tiempo,
 * porque la copia vive 12 h en la tablet y el barrido de las 4 a. m. cierra cientos a la vez; el tope lo pone la pregunta (100).
 *
 * hz:74e85c6b:D2: en Mostrador, el aviso «salió en papel» que llegó antes que su venta todavía no cierra nada: no se sabe si se prepara por
 * producto, y ahí el papel no quita la comanda de la pantalla. Con un abono se arma hasta que se liquida la cuenta: la cocina se quedaba sin
 * ella. A las 12 h sí: si su venta no llegó, la tarjeta se quedaría para siempre. Una mesa no lo necesita: su ronda va en la misma cola,
 * delante de su papel, y si no está es que se rechazó.
 */
export const KDS_FOLIOS_POR_PREGUNTA_MAX = 100

export async function listFoliosCerrados(
  venueId: string,
  stationId: string | undefined,
  folios: string[],
  statusFilter?: string,
): Promise<string[]> {
  const pedidos = [...new Set(folios)].slice(0, KDS_FOLIOS_POR_PREGUNTA_MAX)
  if (pedidos.length === 0) return []
  const activo = await filtroDelTableroActivo(venueId, statusesDelFiltro(statusFilter), stationId, true)
  // Estación que no existe: su filtro es «nada» y su negación sería «todo»; no se declara cerrado ningún folio.
  if (Array.isArray((activo.id as { in?: unknown } | undefined)?.in)) return []
  // Codex r1 #1: UNA consulta (`@@unique([venueId, sourceKey])`): «existe» y «el tablero activo no la manda» se leen en el mismo
  // instante, así una comanda que nace en medio nunca sale como cerrada. Si alguna condición da desconocido (NULL), la fila no
  // sale: conservar una copia de más es el lado seguro.
  const filas = await prisma.kdsOrder.findMany({
    where: {
      venueId,
      sourceKey: { in: pedidos },
      NOT: activo,
      OR: [
        { NOT: { sourceKey: { startsWith: 'sale:' } } },
        { orderId: { not: null } },
        { status: { not: KdsStatus.NEW } },
        { createdAt: { lt: new Date(Date.now() - KITCHEN_STALENESS_MS) } },
      ],
    },
    select: { sourceKey: true },
    take: pedidos.length,
  })
  return filas.map(f => f.sourceKey!)
}

/** «Recientes»: las últimas terminadas, para deshacer un LISTO por error (spec 2026-09-27 §7). */
export const KDS_RECENT_MAX = 20
/**
 * D17: las de tiempos van en su PROPIA lista con su propio tope (Codex r1 #8 y r2 #7): no le quitan lugar a las de un solo Listo, y
 * 100 comandas terminadas en una hora por una sola estación es más de lo que una cocina saca.
 */
export const KDS_RECENT_CON_TIEMPOS_MAX = 100

export async function listRecentKdsOrders(
  venueId: string,
  stationId?: string,
  /** La tablet sabe regresar una comanda con tiempos (manda `expectedDoneAt`). Sin esto, no se le enseñan (Codex r2 #6). */
  conTiempos = false,
): Promise<KdsOrderResponse[]> {
  const desde = new Date(Date.now() - RECIENTES_VENTANA_MS)
  const legacy = await filtroDelTablero(venueId, [KdsStatus.COMPLETED] as KdsOrderStatus[], stationId)
  const viejas = await prisma.kdsOrder.findMany({
    // `items: { some: {} }`: una marca LISTO que llegó sin comanda (cabecera vacía) no se muestra.
    // Sin filtro de archivo (Codex r4 A4): un Listo v0 que llega justo después del archivado sigue pudiendo deshacerse.
    where: { ...legacy, preparationVersion: 0, completedAt: { gte: desde }, items: { some: {} } },
    include: { items: true },
    orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
    take: KDS_RECENT_MAX,
  })
  // D17: con tiempos, lo que la COCINA terminó en la última hora y todavía tiene algo «Listo» que regresar (lo que la caja ya
  // entregó entero o se canceló no se puede «deshacer» desde la cocina). Sólo a la tablet que sabe regresarlas: la vieja tocaría
  // un «Deshacer» que no puede funcionar.
  const nuevas = conTiempos ? await recientesConTiempos(venueId, stationId, desde) : []
  // La hora que enseña «Recientes» es la de cuando la cocina terminó (`kitchenDoneAt`); la tablet la manda de regreso al «Deshacer».
  const cuando = (o: { completedAt: Date | null }) => o.completedAt?.getTime() ?? 0
  const recientes = [...viejas, ...nuevas].sort((a, b) => cuando(b) - cuando(a) || (a.id < b.id ? 1 : -1))
  const ventas = await ventasDeComandas(prisma, venueId, recientes)
  return recientes.map(o => formatKdsOrderConVenta(o, o.orderId ? ventas.get(o.orderId) : undefined))
}

/**
 * D17: las comandas con tiempos que la COCINA terminó en la última hora (también lo entregado o cancelado después; «Deshacer»
 * explica cuando ya no queda nada listo), por `kitchenDoneAt`. Lo que la versión anterior del SERVIDOR terminó en el minuto del
 * despliegue (sin `kitchenDoneAt`) no aparece aquí: residual declarado (Codex r10 — un respaldo por otras columnas abría más casos);
 * la caja lo sigue viendo en «Servicio y entregas».
 */
async function recientesConTiempos(venueId: string, stationId: string | undefined, desde: Date) {
  const filas = await prisma.kdsOrder.findMany({
    where: {
      ...(await filtroDelTablero(venueId, [KdsStatus.READY, KdsStatus.COMPLETED] as KdsOrderStatus[], stationId)),
      preparationVersion: 1,
      archivedAt: null,
      kitchenDoneAt: { gte: desde },
      items: { some: {} },
    },
    include: { items: true },
    orderBy: [{ kitchenDoneAt: 'desc' }, { id: 'desc' }],
    take: KDS_RECENT_CON_TIEMPOS_MAX,
  })
  return filas.map(o => ({ ...o, completedAt: o.kitchenDoneAt }))
}

/**
 * «Deshacer»: una comanda terminada vuelve a la cocina. La de un solo «Listo» (v0) vuelve como nueva; la de tiempos (v1, D17)
 * regresa lo Listo de sus productos a Preparando (`recallPreparationTicket`).
 */
export async function recallKdsOrder(
  venueId: string,
  kdsOrderId: string,
  staffId: string | null = null,
  expectedDoneAt: string | null = null,
): Promise<KdsOrderResponse> {
  const existing = await prisma.kdsOrder.findFirst({ where: { id: kdsOrderId, venueId }, select: { preparationVersion: true } })
  if (existing?.preparationVersion === 1) {
    await recallPreparationTicket(venueId, kdsOrderId, staffId, expectedDoneAt)
    const regresada = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: kdsOrderId }, include: { items: true } })
    logger.info(`KDS order #${regresada.orderNumber} regresada a la cocina por producto (deshacer)`)
    return comandaConVenta(venueId, regresada)
  }
  requireLegacyPreparation(existing)
  const r = await prisma.kdsOrder.updateMany({
    where: { id: kdsOrderId, venueId, preparationVersion: 0, status: KdsStatus.COMPLETED },
    // Regresa al tablero aunque el archivado la hubiera tocado (Codex r4 A4).
    data: { status: KdsStatus.NEW, completedAt: null, archivedAt: null },
  })
  if (r.count === 0) throw new NotFoundError('No hay una comanda terminada con ese id para regresar')
  const regresada = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: kdsOrderId }, include: { items: true } })
  logger.info(`KDS order #${regresada.orderNumber} regresada a la cocina (deshacer)`)
  return comandaConVenta(venueId, regresada)
}

/** «Marcar todas listas» (acciones en lote, como Square). Tope de 100 por llamada. */
export const KDS_BUMP_BATCH_MAX = 100

export async function bumpKdsOrdersBatch(venueId: string, ids: string[]): Promise<{ completed: number }> {
  const unicos = [...new Set(ids)].slice(0, KDS_BUMP_BATCH_MAX)
  const pendientes = await prisma.kdsOrder.findMany({
    where: { venueId, id: { in: unicos }, status: { not: KdsStatus.COMPLETED } },
    select: { id: true, orderId: true, orderNumber: true, preparationVersion: true },
    take: KDS_BUMP_BATCH_MAX,
  })
  if (pendientes.length === 0) return { completed: 0 }
  pendientes.forEach(requireLegacyPreparation)
  const r = await prisma.kdsOrder.updateMany({
    where: { venueId, id: { in: pendientes.map(p => p.id) }, preparationVersion: 0, status: { not: KdsStatus.COMPLETED } },
    data: { status: KdsStatus.COMPLETED, completedAt: new Date() },
  })
  // Igual que el bump de una: un pedido de reparto terminado avisa «listo» al proveedor (no-op para lo demás).
  for (const p of pendientes) {
    if (p.orderId) avisarListoAlMarketplace(venueId, p.orderId, p.orderNumber)
  }
  logger.info(`KDS: ${r.count} comandas terminadas en lote`, { venueId })
  return { completed: r.count }
}

/**
 * La comanda con lo que depende de su VENTA, calculado en UN solo sitio (el tablero y la ruta
 * «no tengo este artículo» devuelven la misma comanda y no pueden contestar distinto).
 * Un reparto de PROVEEDOR (`conProveedor`) es lo que separa "llegó solo" de "lo mandó un mesero": sólo lo primero
 * necesita que alguien reclame la impresión, y sólo un reparto que `faltaAceptar` (PENDING y sin `providerAcceptedAt`) necesita que lo acepten, y mientras falte no se imprime.
 * Un reparto trae además sus capacidades (spec «Apps»), opcionales y ausentes fuera de reparto.
 */
export function formatKdsOrderConVenta(o: any, venta?: VentaDeComanda | null): KdsOrderResponse {
  // Sólo el reparto de PROVEEDOR llegó solo: una «Entrega» marcada en la caja ya salió en papel al cobrarla.
  const esReparto = venta?.type === 'DELIVERY' && venta.conProveedor
  const needsAcceptance = Boolean(venta && faltaAceptar(venta))
  // hz:0dc01bdd:D1: el tipo sale de la cuenta viva, como la mesa. El de la comanda es una copia de cuando se escribió: con el WiFi lento la
  // ronda llega antes que «Para llevar», y la pantalla se quedaba con «En el local» mientras el papel decía «Para llevar».
  const base = formatKdsOrder({ ...o, orderType: venta?.type ?? o.orderType, esDeMarketplace: esReparto }, needsAcceptance)
  return venta ? anexarCapacidades(anexarMesaYTiempos(base, o, venta), o, venta) : base
}

/** La comanda recién escrita, con su venta: `PUT …/status` y `bump` contestan lo mismo que el tablero (una carga por lote). */
async function comandaConVenta(venueId: string, k: { orderId: string | null }): Promise<KdsOrderResponse> {
  // La comanda YA se escribió: si esta lectura falla, la cocina recibe su comanda sin capacidades
  // (campos opcionales, llegan en el siguiente sondeo) y el aviso de «listo» al proveedor sale igual.
  try {
    const ventas = await ventasDeComandas(prisma, venueId, [k])
    return formatKdsOrderConVenta(k, k.orderId ? ventas.get(k.orderId) : undefined)
  } catch (error) {
    logger.warn('KDS: no se pudieron leer las capacidades de la comanda; se contesta sin ellas', { venueId, orderId: k.orderId, error })
    return formatKdsOrder(k)
  }
}

// MARK: - Create KDS Order

// La regla vive en `services/kds/kitchenDisplayStations` (también la consultan cobros y rondas). Se re-exporta
// para no romper a quien ya la importa de este módulo.
export { venueTienePantallaDeCocina }

/**
 * Create a new KDS order after payment succeeds.
 * Devuelve `null` cuando el negocio no tiene pantalla de cocina: no se guardó nada (etapa 1).
 */
export async function createKdsOrder(venueId: string, input: CreateKdsOrderInput): Promise<KdsOrderResponse | null> {
  if (!input.orderNumber) {
    throw new BadRequestError('Se requiere orderNumber')
  }
  if (!input.items || input.items.length === 0) {
    throw new BadRequestError('Se requiere al menos un producto')
  }

  // Etapa 1: sin pantalla de cocina, la venta no guarda comanda. Los pedidos de Uber NO pasan por aquí.
  if (!(await venueTienePantallaDeCocina(venueId))) {
    logger.debug(`KDS: venta sin comanda — el venue ${venueId} no tiene estación con pantalla de cocina`)
    return null
  }

  // Etapa 3 (spec 2026-09-27 §2): el SERVIDOR arma la comanda. Este POST lo siguen llamando apps viejas (Android,
  // iOS y la caja de Windows) después de cobrar. Con la venta identificada se delega en el armado —idempotente,
  // bajo candado—; sin venta NO se escribe nada: una fila suelta saldría en todas las pantallas junto a la oficial.
  if (!input.orderId) return null
  const venta = await prisma.order.findFirst({ where: { id: input.orderId, venueId }, select: { id: true } })
  if (!venta) return null
  const { ticketIds } = await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'LEGACY_POST' })
  if (ticketIds.length === 0) return null
  const primera = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: ticketIds[0] }, include: { items: true } })
  logger.info(`KDS: comanda oficial #${primera.orderNumber} armada desde el POST de una app vieja`, { venueId })
  return formatKdsOrder(primera)
}

// MARK: - Update KDS Order Status

/**
 * Update the status of a KDS order (NEW -> PREPARING -> READY -> COMPLETED).
 */
export async function updateKdsOrderStatus(venueId: string, orderId: string, newStatus: string): Promise<KdsOrderResponse> {
  const upperStatus = newStatus.toUpperCase()

  if (!VALID_STATUSES.includes(upperStatus)) {
    throw new BadRequestError(`Estado inválido: ${newStatus}. Valores: ${VALID_STATUSES.join(', ')}`)
  }

  const existing = await prisma.kdsOrder.findFirst({
    where: { id: orderId, venueId },
  })

  if (!existing) {
    throw new NotFoundError('Orden KDS no encontrada')
  }

  requireLegacyPreparation(existing)

  const now = new Date()
  const updateData: any = { status: upperStatus }

  if (upperStatus === KdsStatus.PREPARING && !existing.startedAt) {
    updateData.startedAt = now
  }
  // Volver a marcarla no le cambia la hora en que quedó lista.
  if (upperStatus === KdsStatus.COMPLETED && existing.status !== KdsStatus.COMPLETED) {
    updateData.completedAt = now
  }

  const updated = await prisma.kdsOrder.update({
    where: { id: orderId, venueId, preparationVersion: 0 },
    data: updateData,
    include: { items: true },
  })

  logger.info(`KDS order #${updated.orderNumber} status -> ${upperStatus}`)
  // Antes del aviso al marketplace: la respuesta describe el estado que ESTA escritura dejó.
  const respuesta = await comandaConVenta(venueId, updated)

  // "Listo" en la cocina = avisarle al marketplace que mande al repartidor. Best-effort y
  // FUERA del camino del tablero: un marketplace caído no puede impedir que la cocina
  // avance sus comandas. Para ventas que no son de delivery es un no-op adentro.
  if ((upperStatus === KdsStatus.READY || upperStatus === KdsStatus.COMPLETED) && updated.orderId) {
    avisarListoAlMarketplace(venueId, updated.orderId, updated.orderNumber)
  }

  return respuesta
}

/**
 * Fire-and-forget: el aviso de "listo" al marketplace nunca bloquea ni tumba el KDS.
 * Uber trata el reintento como éxito (409 = "ya estaba listo"), así que avisar dos veces
 * (READY y luego COMPLETED) es inofensivo.
 */
function avisarListoAlMarketplace(venueId: string, orderId: string, orderNumber: string): void {
  void markDeliveryOrderReady(venueId, orderId).catch(error => {
    logger.warn('No se pudo avisar el "listo" al marketplace (la comanda avanzó igual)', {
      orderId,
      orderNumber,
      error: error instanceof Error ? error.message : String(error),
    })
  })
}

// MARK: - Bump Order (instant complete)

/**
 * Instantly mark a KDS order as COMPLETED.
 */
export async function bumpKdsOrder(venueId: string, orderId: string): Promise<KdsOrderResponse> {
  const existing = await prisma.kdsOrder.findFirst({
    where: { id: orderId, venueId },
  })

  if (!existing) {
    throw new NotFoundError('Orden KDS no encontrada')
  }
  requireLegacyPreparation(existing)

  const updated = await prisma.kdsOrder.update({
    where: { id: orderId, venueId, preparationVersion: 0 },
    data: {
      status: KdsStatus.COMPLETED,
      ...(existing.status !== KdsStatus.COMPLETED && { completedAt: new Date() }),
    },
    include: { items: true },
  })

  logger.info(`KDS order #${updated.orderNumber} bumped to COMPLETED`)
  const respuesta = await comandaConVenta(venueId, updated)

  // El bump salta directo a COMPLETED sin pasar por READY — el aviso al marketplace no se
  // puede perder por tomar el atajo.
  if (updated.orderId) {
    avisarListoAlMarketplace(venueId, updated.orderId, updated.orderNumber)
  }

  return respuesta
}

// MARK: - Helper

/**
 * D17 (Codex r6 #1): en cuántas estaciones se prepara cada producto por tiempos de la página. La pantalla de cocina NO ofrece
 * «Liberar» en uno que va a varias estaciones: liberar es del producto entero (lo libera la caja, que manda el papel a todas).
 * Una consulta agrupada y acotada para la página (≤ 100 comandas), igual que `listKitchenPreparation`.
 */
async function estacionesPorProducto(
  venueId: string,
  orders: Array<{ preparationVersion?: number; items?: Array<{ orderItemId?: string | null }> }>,
) {
  const ids = [
    ...new Set(
      orders
        .filter(o => o.preparationVersion === 1)
        .flatMap(o => (o.items ?? []).map(i => i.orderItemId))
        .filter((id): id is string => Boolean(id)),
    ),
  ].slice(0, 2000)
  if (ids.length === 0) return new Map<string, number>()
  const grupos = await prisma.kdsOrderItem.groupBy({
    by: ['orderItemId'],
    where: { orderItemId: { in: ids }, kdsOrder: { venueId, preparationVersion: 1 } },
    _count: { _all: true },
    orderBy: { orderItemId: 'asc' },
    take: ids.length,
  })
  return new Map(grupos.map(g => [g.orderItemId as string, g._count._all]))
}

function conEstaciones(comanda: KdsOrderResponse, estaciones: Map<string, number>): KdsOrderResponse {
  if (estaciones.size === 0) return comanda
  return {
    ...comanda,
    items: comanda.items.map(item => {
      const n = item.orderItemId ? estaciones.get(item.orderItemId) : undefined
      return n ? { ...item, stationCount: n } : item
    }),
  }
}

function requireLegacyPreparation(ticket: { preparationVersion?: number } | null) {
  if (ticket?.preparationVersion)
    throw new ConflictError(
      'Esta comanda avanza por producto. Actualiza la app y usa Preparando, Listo o Entregado en cada producto.',
      'PREPARATION_VERSION_REQUIRED',
    )
}

function formatKdsOrder(order: any, needsAcceptance = false): KdsOrderResponse {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    orderType: order.orderType,
    orderId: order.orderId,
    status: order.status,
    preparationVersion: order.preparationVersion ?? 0,
    customerName: order.customerName ?? null,
    customerContact: order.customerContact ?? null,
    sourceKey: order.sourceKey ?? null,
    printStationId: order.printStationId ?? null,
    fallbackPrintedAt: order.fallbackPrintedAt?.toISOString() ?? null,
    items: (order.items || []).map((item: any) => ({
      id: item.id,
      productName: item.productName,
      quantity: item.quantity,
      modifiers: parseKdsModifiers(item.modifiers),
      notes: item.notes,
      // Los ids que el POS necesita para RUTEAR la comanda a su estación. `null` = no
      // supimos de qué producto es; el motor lo manda al ticket "SIN ESTACIÓN" en vez de
      // no imprimirlo.
      productId: item.productId ?? null,
      categoryId: item.categoryId ?? null,
      orderItemId: item.orderItemId ?? null,
      externalId: item.externalLineId ?? null,
      orderPromotionId: item.orderPromotionId ?? null,
      serviceCourse: item.serviceCourse ?? null,
      course: item.serviceCourse?.label ?? null,
      preparation: item.preparation ?? null,
      preparationRevision: item.preparationRevision ?? 0,
      // D15: anulado en la caja («ANULADO · ») o retirado por la plataforma («RETIRADO · »). La etiqueta ya viene en el nombre
      // para las pantallas viejas; la nueva lo tacha. Sólo si lo hay: un renglón vivo sigue sin campos nuevos (contrato de las
      // apps viejas, `kdsCapacidades.test.ts`); el reparto lo vuelve a poner con sus capacidades.
      ...(item.removedAt ? { removedAt: item.removedAt instanceof Date ? item.removedAt.toISOString() : item.removedAt } : {}),
    })),
    /**
     * 🔴 ¿Falta que alguien acepte este pedido en la app de delivery?
     *
     * Es `faltaAceptar`: sólo en canales MANUAL, venta PENDING y SIN `providerAcceptedAt`
     * (aceptar guarda esa marca pero la venta sigue PENDING), con el plazo (~11.5 min en Uber)
     * corriendo. En AUTO siempre es `false` — el sistema ya contestó en segundos.
     *
     * Es el dato que hace posible el botón "Aceptar" en la cocina. Sin él, el modo MANUAL
     * perdía TODOS los pedidos en silencio.
     */
    needsAcceptance,
    /**
     * ¿Esta comanda todavía no sale en papel?
     *
     * Sólo aplica a pedidos que llegaron SOLOS (marketplace): los que manda un mesero desde
     * una tablet ya se imprimen en ese mismo gesto. Aquí no hay gesto humano — el pedido
     * aparece en todas las pantallas a la vez, y alguien tiene que reclamar el trabajo.
     *
     * 🔴 El papel se RETIENE mientras falte aceptar (`!needsAcceptance`): no se imprime un pedido
     * que quizá se rechace o venza.
     *
     * `false` en cuanto alguien lo reclama, no cuando termina: si se esperara al papel, las
     * demás tablets seguirían viéndolo pendiente los segundos que tarda la impresión y lo
     * reclamarían también.
     */
    needsPrint: Boolean(order.esDeMarketplace) && comandaPendienteDeImprimir(order) && !needsAcceptance,
    startedAt: order.startedAt?.toISOString() || null,
    completedAt: order.completedAt?.toISOString() || null,
    createdAt: order.createdAt.toISOString(),
  }
}

// ════════════════════════════════════════════════════════════════════════════════════
//  Quién imprime una comanda que llegó SOLA
// ════════════════════════════════════════════════════════════════════════════════════

/**
 * Cuánto vale una reclamación antes de que otro aparato pueda retomarla.
 *
 * 90 segundos: lo suficiente para bajar la configuración de impresión y sacar el papel
 * —incluso con red mala—, y lo bastante corto para que la cocina no se quede esperando si
 * la tablet que ganó se apagó. Es el único número de este mecanismo, y el error caro sería
 * hacerlo grande: una comanda enterrada 10 minutos es un pedido que nadie preparó.
 */
export const PRINT_CLAIM_TTL_MS = 90_000

/**
 * ¿Esta comanda sigue necesitando que ALGUIEN la imprima?
 *
 * 🔴 Una reclamación VENCIDA cuenta como libre, y esa es la mitad que faltaba: el server ya
 * permitía RETOMAR una reclamación vieja, pero los clientes sólo reclaman lo que ven
 * pendiente. Si esto se apagara para siempre en cuanto alguien reclama, la tablet que
 * reclamó y murió —batería, papel, red— enterraría la comanda: ningún aparato volvería a
 * llamar claim-print y el TTL sería letra muerta.
 *
 * El empate se rompe hacia IMPRIMIR DE MÁS, nunca hacia no imprimir (regla del dominio):
 * si una tablet imprimió pero no logró confirmar, a los 90s otra puede sacar un duplicado.
 * Un papel repetido molesta; un pedido del que la cocina no se enteró cuesta el pedido.
 */
export function comandaPendienteDeImprimir(o: { printedAt?: Date | null; printClaimedAt?: Date | null }): boolean {
  if (o.printedAt) return false
  if (!o.printClaimedAt) return true
  return o.printClaimedAt.getTime() < Date.now() - PRINT_CLAIM_TTL_MS
}

/**
 * "Yo la imprimo." Devuelve si este aparato ganó.
 *
 * 🔴 Un `updateMany` atómico, NO leer-y-luego-escribir. La diferencia es el bug entero: con
 * lectura previa hay una ventana entre consultar y mutar, y dos tablets que preguntan en el
 * mismo instante ganan LAS DOS. Aquí gana quien la base deje pasar primero, y el perdedor
 * recibe `count: 0`.
 *
 * Se elige un árbitro implícito en vez de designar un aparato en la configuración —que es
 * como lo resuelve Toast— porque una designación que nadie configuró significa que NADIE
 * imprime, y en este dominio el fail-safe no puede ser dejar a la cocina sin enterarse
 * (`offline-first-y-hub-lan.md` §4.1a).
 */
export async function claimKdsPrint(venueId: string, kdsOrderId: string, deviceId: string): Promise<{ claimed: boolean }> {
  const limite = new Date(Date.now() - PRINT_CLAIM_TTL_MS)

  const r = await prisma.kdsOrder.updateMany({
    where: {
      id: kdsOrderId,
      venueId,
      // Lo ya impreso NUNCA se reclama: el papel no se des-imprime.
      printedAt: null,
      // Libre, o reclamada por alguien que ya se tardó demasiado.
      OR: [{ printClaimedAt: null }, { printClaimedAt: { lt: limite } }],
    },
    data: { printClaimedAt: new Date(), printClaimedBy: deviceId },
  })

  return { claimed: r.count > 0 }
}

/** "Ya salió el papel." Sella la impresión y la vuelve definitiva. */
export async function confirmKdsPrinted(venueId: string, kdsOrderId: string, deviceId: string): Promise<{ ok: boolean }> {
  const r = await prisma.kdsOrder.updateMany({
    // `printClaimedBy` en el WHERE: sólo confirma quien reclamó. Otro aparato no puede
    // declarar impreso algo que no imprimió.
    where: { id: kdsOrderId, venueId, printClaimedBy: deviceId, printedAt: null },
    data: { printedAt: new Date() },
  })
  return { ok: r.count > 0 }
}

// MARK: - "¿Quién trae este pedido?" (Tarea 8, KDS de Uber)

export interface KdsCourierResponse {
  supported: boolean
  assigned: boolean
  courier?: CourierInfo
}

/**
 * A botón desde la cocina, nunca en cada refresco del tablero: preguntarle al proveedor por
 * el repartidor en cada poll sería una llamada de más por comanda para un dato que casi
 * nunca cambia.
 *
 * `supported:false` = el proveedor de esta comanda no tiene esta capacidad (no es un error,
 * es "aquí no aplica"). `assigned:false` = sí aplica pero nadie ha tomado el pedido todavía,
 * o ya se cerró (COMPLETED/CANCELLED) y no vale la pena preguntar.
 */
export async function fetchKdsCourier(venueId: string, kdsOrderId: string): Promise<KdsCourierResponse> {
  const kdsOrder = await prisma.kdsOrder.findFirst({ where: { id: kdsOrderId, venueId }, select: { orderId: true } })
  if (!kdsOrder?.orderId) throw new NotFoundError('Orden KDS no encontrada')

  // Misma resolución de canal que accept/deny/ready: si esta comanda no es de reparto (o es
  // de otro venue), `contexto` no encuentra nada que preguntar.
  const ctx = await contexto(venueId, kdsOrder.orderId)
  if (!ctx) throw new NotFoundError('Orden KDS no encontrada')

  if (typeof ctx.adapter.fetchCourier !== 'function') return { supported: false, assigned: false }

  if (ctx.order.status === OrderStatus.COMPLETED || ctx.order.status === OrderStatus.CANCELLED) {
    return { supported: true, assigned: false }
  }

  let courier: CourierInfo | null
  try {
    courier = await ctx.adapter.fetchCourier(ctx.externalOrderId, ctx.storeId)
  } catch (error) {
    logger.warn('No se pudo consultar al repartidor con el proveedor de delivery', {
      orderId: kdsOrder.orderId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ProviderUnavailableError()
  }

  return courier ? { supported: true, assigned: true, courier } : { supported: true, assigned: false }
}

/**
 * "No pude." Libera la reclamación EN EL ACTO para que otro aparato lo intente.
 *
 * Sin esto, una tablet sin papel bloquearía la comanda los 90 segundos completos mientras la
 * cocina no se entera del pedido. El caso es real y común: la impresora de una estación se
 * queda sin rollo a media comida.
 */
export async function releaseKdsPrint(venueId: string, kdsOrderId: string, deviceId: string): Promise<{ ok: boolean }> {
  const r = await prisma.kdsOrder.updateMany({
    // `printedAt: null` para que soltar no pueda borrar una impresión ya confirmada.
    where: { id: kdsOrderId, venueId, printClaimedBy: deviceId, printedAt: null },
    data: { printClaimedAt: null, printClaimedBy: null },
  })
  return { ok: r.count > 0 }
}
