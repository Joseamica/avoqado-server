import { Prisma, type OnlineOrderGuardado } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { AL_LLEGAR_CERRADOS_VISIBLES_MS } from '../constants'
import { plazosDeSalida, salidaALaVista, valeHastaDeHoy, type SalidaALaVista } from '../salida/proyeccion'
import type { PedidoGuardadoRequest } from './guardado.service'
import { guardadoVivo, guardadoVivoWhere } from './vivo'

/**
 * Pedir sin caja prendida (spec §3.6): la sección «al llegar» de la caja nueva y del panel. La lectura (página, conteos y mosaico, en
 * la misma foto) vive en `listFolios`; aquí, qué entra, cómo se busca y cómo se ve cada renglón.
 */

export interface RenglonDelGuardado {
  name: string | null
  quantity: number
  note: string | null
  modifiers: Array<{ name: string | null; quantity: number }>
}

/** Un pedido guardado en la lista de la caja. `desenlace`: `null` mientras sigue vivo. */
export interface GuardadoParaCaja {
  guardadoId: string
  folio: string
  customerName: string
  /** En PESOS, con el mismo tipo y formato que los montos de los folios de la misma respuesta (Ruling 13). */
  total: number
  lines: RenglonDelGuardado[]
  valeHasta: string
  abrimos: string | null
  createdAt: string
  desenlace: null | 'VENCIDO' | 'CANCELADO'
  /** Shake al salir (hz:a5bfc2b4:D1): sólo si se pidió para la salida de una clase que sigue en pie; la hora y la clase de HOY. */
  salida?: SalidaALaVista
}

/**
 * Qué entra en la lista: los vivos (`guardadoVivoWhere`, la única definición), los vencidos por `valeHasta` y los cancelados por
 * `cerradoAt` en las últimas 2 h (las 2 h exactas, dentro). Los `LLEGO` nunca: ya son un folio de «Por pagar» con el mismo código.
 */
export function guardadosEnListaWhere(venueId: string, now: Date): Prisma.OnlineOrderGuardadoWhereInput {
  const desde = new Date(now.getTime() - AL_LLEGAR_CERRADOS_VISIBLES_MS)
  return {
    venueId,
    OR: [
      guardadoVivoWhere(venueId, now),
      { status: 'GUARDADO', valeHasta: { gte: desde, lte: now } },
      { status: { in: ['CANCELADO', 'CANCELADO_POR_CLIENTA'] }, cerradoAt: { gte: desde } },
    ],
  }
}

/** `q` busca en el folio o en el nombre de la clienta, sin distinguir mayúsculas; `%`, `_` y `\` se buscan tal cual. */
export function buscarGuardadoWhere(q: string): Prisma.OnlineOrderGuardadoWhereInput {
  const literal = q.replace(/[\\%_]/g, '\\$&')
  return {
    OR: [
      { folio: { contains: literal, mode: 'insensitive' } },
      { request: { path: ['customer', 'name'], string_contains: literal, mode: 'insensitive' } },
    ],
  }
}

/** Los renglones con nombre de varios guardados del MISMO negocio, con dos lecturas en total (nunca una por guardado). */
export async function renglonesDeGuardados(
  venueId: string,
  requests: Array<OnlineOrderGuardado['request']>,
): Promise<RenglonDelGuardado[][]> {
  const porGuardado = requests.map(r => (r as unknown as PedidoGuardadoRequest).items ?? [])
  const items = porGuardado.flat()
  const productIds = [...new Set(items.flatMap(i => (i.productId ? [i.productId] : [])))]
  const modifierIds = [...new Set(items.flatMap(i => (i.modifiers ?? []).map(m => m.modifierId)))]
  const [productos, extras] = await Promise.all([
    productIds.length
      ? prisma.product.findMany({ where: { id: { in: productIds }, venueId }, select: { id: true, name: true }, take: productIds.length })
      : [],
    modifierIds.length
      ? prisma.modifier.findMany({
          where: { id: { in: modifierIds }, group: { venueId } },
          select: { id: true, name: true },
          take: modifierIds.length,
        })
      : [],
  ])
  const nombre = new Map<string, string>([...productos, ...extras].map(x => [x.id, x.name]))
  return porGuardado.map(lista =>
    lista.map(i => ({
      name: i.productId ? (nombre.get(i.productId) ?? null) : null,
      quantity: i.quantity,
      note: i.note ?? null,
      modifiers: (i.modifiers ?? []).map(m => ({ name: nombre.get(m.modifierId) ?? null, quantity: m.quantity ?? 1 })),
    })),
  )
}

export type FilaDeGuardado = Pick<
  OnlineOrderGuardado,
  'id' | 'folio' | 'status' | 'total' | 'valeHasta' | 'abrimos' | 'createdAt' | 'request' | 'salidaDeReservaId'
>
export const GUARDADO_EN_LISTA_SELECT = {
  id: true,
  folio: true,
  status: true,
  total: true,
  valeHasta: true,
  abrimos: true,
  createdAt: true,
  request: true,
  salidaDeReservaId: true,
} as const

/** La página como la ve la caja, con el reloj de la respuesta. */
export async function guardadosParaCaja(venueId: string, filas: FilaDeGuardado[], now: Date): Promise<GuardadoParaCaja[]> {
  const renglones = await renglonesDeGuardados(
    venueId,
    filas.map(g => g.request),
  )
  const salidas = await plazosDeSalida(
    prisma,
    filas.map(g => ({ id: g.id, venueId, salidaDeReservaId: g.salidaDeReservaId })),
  )
  return filas.map((g, i) => {
    // `guardadosEnListaWhere` nunca trae un LLEGO; si llegara, que truene en vez de disfrazarlo de cancelado.
    if (g.status === 'LLEGO') throw new Error('Un pedido guardado que ya llegó no va en la lista de la caja')
    const hoy = salidas.get(g.id)
    return {
      guardadoId: g.id,
      folio: g.folio,
      customerName: (g.request as unknown as PedidoGuardadoRequest).customer?.name ?? '',
      total: Number(new Prisma.Decimal(g.total).toFixed(2)),
      lines: renglones[i],
      valeHasta: (g.salidaDeReservaId ? valeHastaDeHoy(g, hoy, now) : g.valeHasta).toISOString(),
      abrimos: g.abrimos?.toISOString() ?? null,
      createdAt: g.createdAt.toISOString(),
      desenlace: g.status === 'GUARDADO' ? (guardadoVivo(g, now) ? null : 'VENCIDO') : 'CANCELADO',
      ...(hoy ? { salida: salidaALaVista(hoy) } : {}),
    }
  })
}
