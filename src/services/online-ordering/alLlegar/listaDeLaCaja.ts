import { OnlineOrderChargeStatus, Prisma, type OnlineOrderGuardado } from '@prisma/client'
import { partesDelRenglon } from '@/services/credits/paqueteDelPedido'
import prisma from '@/utils/prismaClient'
import { AL_LLEGAR_CERRADOS_VISIBLES_MS, MAX_CART_LINES } from '../constants'
import { plazosDeSalida, salidaALaVista, valeHastaDeHoy, type SalidaALaVista } from '../salida/proyeccion'
import type { PedidoGuardadoRequest } from './guardado.service'
import { guardadoVivo, guardadoVivoWhere, pagadoVivoWhere } from './vivo'

/**
 * Pedir sin caja prendida (spec §3.6): la sección «al llegar» de la caja nueva y del panel. La lectura (página, conteos y mosaico, en
 * la misma foto) vive en `listFolios`; aquí, qué entra, cómo se busca y cómo se ve cada renglón.
 * hz:be9ff982:D1: la caja que lo pide (`pideLosPagados`) ve además, en la misma sección, los ya pagados con tarjeta que esperan su llegada.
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

/** Un renglón de la sección. Los campos opcionales van en TODOS sólo si la caja pidió los pagados; sin eso, es el guardado de siempre. */
export type RenglonAlLlegar = Omit<GuardadoParaCaja, 'guardadoId'> & {
  /** `null` en un pagado. */
  guardadoId: string | null
  /** `g:<guardadoId>` o `p:<orderId>`: la llave del renglón. */
  clave?: string
  /** La cuenta del pagado; `null` en un guardado. */
  orderId?: string | null
  /**
   * Sólo con el cargo ya cobrado (`CAPTURED`). Qué tipo de renglón es lo dicen `clave` u `orderId`, nunca este campo: uno con `orderId` y
   * `pagado: false` está confirmando el pago y no se cobra en caja.
   */
  pagado?: boolean
  vencido?: boolean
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

/** hz:be9ff982:D1: los pagados vivos de la lista; el que ya se está devolviendo no, porque ya no se entrega. */
export const pagadoVivoEnListaWhere = (venueId: string, now: Date) => ({ ...pagadoVivoWhere(venueId, now), refundRequestedAt: null })

/** Los pagados que entran en la lista: los vivos y los vencidos en las últimas 2 h, como los guardados. */
export const pagadosEnListaWhere = (venueId: string, now: Date): Prisma.OnlineOrderWhereInput => ({
  ...pagadoVivoEnListaWhere(venueId, now),
  pickupDeadlineAt: { gte: new Date(now.getTime() - AL_LLEGAR_CERRADOS_VISIBLES_MS) },
})

const sinComodines = (q: string) => q.replace(/[\\%_]/g, '\\$&')

/** El final de un teléfono: 4 dígitos o más, sin letras; `null` si `q` no lo parece. */
const finalDelTelefono = (q: string): string | null => {
  const digitos = q.replace(/\D/g, '')
  return digitos.length >= 4 && /^[\d\s()+-]+$/.test(q) ? digitos : null
}

/**
 * `q` busca en el folio o en el nombre de la clienta, sin distinguir mayúsculas; `%`, `_` y `\` se buscan tal cual. Con `porTelefono`
 * (la caja que pide los pagados), también por el final de su teléfono.
 */
export function buscarGuardadoWhere(q: string, porTelefono = false): Prisma.OnlineOrderGuardadoWhereInput {
  const literal = sinComodines(q)
  const telefono = porTelefono ? finalDelTelefono(q) : null
  return {
    OR: [
      { folio: { contains: literal, mode: 'insensitive' } },
      { request: { path: ['customer', 'name'], string_contains: literal, mode: 'insensitive' } },
      ...(telefono ? [{ verifiedPhone: { endsWith: telefono } }] : []),
    ],
  }
}

/** Lo mismo para un pagado: folio, nombre o final del teléfono de su cuenta. */
export function buscarPagadoWhere(q: string): Prisma.OnlineOrderWhereInput {
  const literal = sinComodines(q)
  const telefono = finalDelTelefono(q)
  return {
    order: {
      OR: [
        { orderNumber: { contains: literal, mode: 'insensitive' } },
        { customerName: { contains: literal, mode: 'insensitive' } },
        ...(telefono ? [{ customerPhone: { endsWith: telefono } }] : []),
      ],
    },
  }
}

/**
 * Los renglones con nombre de varios guardados del MISMO negocio, con dos lecturas en total (nunca una por guardado). hz:a5bfc2b4:D1: lo que
 * pagó su paquete sale en su propio renglón, igual que en la cuenta que nacerá al llegar.
 */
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
    lista.flatMap(i =>
      partesDelRenglon(i).map(({ quantity, note }) => ({
        name: i.productId ? (nombre.get(i.productId) ?? null) : null,
        quantity,
        note,
        modifiers: (i.modifiers ?? []).map(m => ({ name: nombre.get(m.modifierId) ?? null, quantity: m.quantity ?? 1 })),
      })),
    ),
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

/** El pagado con sus renglones, que salen de la cuenta ya creada (los mismos topes que la Bandeja). */
export const PAGADO_EN_LISTA_SELECT = {
  id: true,
  orderId: true,
  createdAt: true,
  pickupDeadlineAt: true,
  charge: { select: { status: true, request: true } },
  order: {
    select: {
      orderNumber: true,
      customerName: true,
      total: true,
      items: {
        take: 2 * MAX_CART_LINES,
        orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
        select: { productName: true, quantity: true, notes: true, modifiers: { take: 50, select: { name: true, quantity: true } } },
      },
    },
  },
} satisfies Prisma.OnlineOrderSelect
export type FilaDePagado = Prisma.OnlineOrderGetPayload<{ select: typeof PAGADO_EN_LISTA_SELECT }>

function pagadoParaCaja(o: FilaDePagado, now: Date): RenglonAlLlegar {
  const valeHasta = o.pickupDeadlineAt! // `pagadosEnListaWhere` lo exige
  const vencido = valeHasta.getTime() <= now.getTime()
  const request = o.charge?.request as { alLlegar?: { abrimos?: string | null } } | null | undefined
  return {
    clave: `p:${o.orderId}`,
    guardadoId: null,
    orderId: o.orderId,
    folio: o.order.orderNumber,
    customerName: o.order.customerName ?? '',
    total: Number(new Prisma.Decimal(o.order.total).toFixed(2)),
    lines: o.order.items.map(i => ({ name: i.productName, quantity: i.quantity, note: i.notes, modifiers: i.modifiers })),
    valeHasta: valeHasta.toISOString(),
    abrimos: request?.alLlegar?.abrimos ?? null,
    createdAt: o.createdAt.toISOString(),
    desenlace: vencido ? 'VENCIDO' : null,
    pagado: o.charge?.status === OnlineOrderChargeStatus.CAPTURED,
    vencido,
  }
}

/** Guardados y pagados en un solo orden, el del cursor: `(createdAt, id)`. Los ids son cuid (minúsculas y cifras): Postgres ordena igual. */
export const enOrdenDeLlegada = (filas: Array<FilaDeGuardado | FilaDePagado>) =>
  filas.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))

const esPagado = (f: FilaDeGuardado | FilaDePagado): f is FilaDePagado => 'pickupDeadlineAt' in f

/** La página para la caja que pidió los pagados: los dos, en el orden en que vienen. */
export async function alLlegarParaCaja(
  venueId: string,
  filas: Array<FilaDeGuardado | FilaDePagado>,
  now: Date,
): Promise<RenglonAlLlegar[]> {
  const guardados = await guardadosParaCaja(venueId, filas.filter(f => !esPagado(f)) as FilaDeGuardado[], now)
  const porId = new Map(guardados.map(g => [g.guardadoId, g]))
  return filas.map(f => {
    if (esPagado(f)) return pagadoParaCaja(f, now)
    const g = porId.get(f.id)!
    return { ...g, clave: `g:${f.id}`, orderId: null, pagado: false, vencido: g.desenlace === 'VENCIDO' }
  })
}
