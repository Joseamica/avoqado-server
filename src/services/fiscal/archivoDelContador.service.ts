/**
 * hz:eebc2dd4:D1 — «Para la factura del mes»: lo que el dueño le baja a su contador cuando la factura global la hace él, por fuera de Avoqado.
 * Las reglas son LAS de la factura global (el mes por el último cobro, la forma ganadora, la tasa de cada renglón y lo que no se puede
 * comprobar), menos la configuración de qué emite Avoqado: «Incluir en global», efectivo y ventas fuera de la terminal no quitan nada aquí.
 * Cobrado = ya facturado + falta facturar + por revisar, al centavo. Sólo lee.
 *
 * Va por páginas (cursor por id, `corte` fijo): ninguna petición carga el mes entero, y lo cobrado después de empezar la descarga no se cuela.
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError } from '../../errors/AppError'
import { cobrosVueltosADeber, sinAbonosDevueltos } from './abonosDevueltos'
import {
  cobradaEnElPeriodo,
  dondePertenece,
  ORDER_SELECT,
  periodoDeLaFila,
  ticketsDeLaGlobal,
  type TicketGlobal,
} from './cfdiGlobal.service'
import { esCobroElegible } from './cfdi.service'
import { CFDI_VIVO, EXTRAIDO } from './exclusionGlobal'
import { devueltoPorVenta } from './facturaConDevolucion'
import { estadoDeFacturaDeLaVenta, facturaDeLaVenta } from './facturaDeLaVenta'
import { cobradoPorForma } from './formaDePagoGanadora'
import { mesDeCalendario } from './globalPeriod'
import type { TasaDeCuadre } from './globalPorTratamiento'
import { splitIvaIncluded } from './ivaMath'

/** FACTURADA: la tiene el cliente. EN_GLOBAL: ya va en una global de Avoqado. FALTA: la que el contador factura. DEVUELTA: completa, no se factura. */
export type EstadoDelMes = 'FACTURADA' | 'EN_GLOBAL' | 'FALTA' | 'REVISAR' | 'DEVUELTA'
export interface ImporteConIva {
  baseCents: number
  ivaCents: number
  totalCents: number
}
export interface VentaDelMes {
  orderId: string
  folio: string
  /** ISO de su último cobro: el que decide el mes. */
  fecha: string
  forma: string
  formas: Array<{ forma: string; cents: number }>
  cobradoCents: number
  devueltoCents: number
  estado: EstadoDelMes
  /** El folio de su factura, o el de la global que la trae. */
  factura?: string
  /** Sólo en FALTA; suma `cobradoCents`. */
  iva: Array<{ tasa: TasaDeCuadre } & ImporteConIva>
  /** Sólo en REVISAR: por qué. */
  motivo?: string
}
export interface RenglonPorForma {
  forma: string
  ventas: number
  faltan: number
  cobradoCents: number
  facturadoCents: number
  faltaCents: number
  revisarCents: number
  iva: Partial<Record<TasaDeCuadre, ImporteConIva>>
}
/** `nombre` null: lo cobrado sin desglose de productos (importe libre) y los centavos de redondeo. */
export interface ProductoVendido {
  nombre: string | null
  tasa: TasaDeCuadre
  cantidad: number
  totalCents: number
}
export interface PaginaDelContador {
  mes: string
  desde: string
  hasta: string
  corte: string
  zona: string
  rfc: string
  razonSocial: string
  variosRfc: boolean
  /** Sólo en la primera página. */
  total: number | null
  ventas: VentaDelMes[]
  resumen: RenglonPorForma[]
  devueltas: { ventas: number; cents: number }
  productos: ProductoVendido[]
  siguiente: string | null
}

const VENTAS_POR_PAGINA = 100
const TASA: Readonly<Record<TasaDeCuadre, number>> = { IVA_16: 0.16, IVA_8: 0.08, IVA_0: 0, EXENTO: 0, NO_OBJETO: 0 }
const aCentavos = (d: unknown) => Math.round(Number(d ?? 0) * 100)
const pesos = (c: number) => `$${(c / 100).toFixed(2)}`

const CAMPOS_FACTURA = {
  id: true,
  replacesCfdiId: true,
  status: true,
  cancelStatus: true,
  serie: true,
  folio: true,
  uuid: true,
} satisfies Prisma.CfdiSelect
export type FacturaDelMes = Prisma.CfdiGetPayload<{ select: typeof CAMPOS_FACTURA }>
const folioDe = (f: FacturaDelMes) => [f.serie, f.folio].filter(Boolean).join('-') || f.uuid || ''

export const MOTIVOS_DEL_CONTADOR = {
  FACTURA_EN_DUDA: 'Tiene una factura en cancelación o que no se terminó de timbrar. Revísala en Facturas antes de sumarla.',
  GLOBAL_EN_DUDA:
    'Va en una factura global de Avoqado que se está cancelando o que no se terminó de timbrar. Revísala en Facturas antes de sumarla.',
  SIN_RFC:
    'No se sabe de cuál de tus RFC es: se cobró sin terminal o con una que no tiene RFC elegido. Sale en el archivo de cada RFC; súmala en uno solo.',
  DOS_RFC: 'Se cobró una parte con este RFC y otra con uno distinto. Sale en el archivo de cada RFC; súmala en uno solo.',
  YA_EXTRAIDA: 'Se sacó de una factura global de Avoqado para facturarla aparte y esa factura no está. Revísala en Facturas.',
} as const

export interface LoQueSeSabe {
  cobradoCents: number
  devueltoCents: number
  /** Facturas individuales de ingreso vivas de la venta. */
  individuales: FacturaDelMes[]
  /** Globales vivas que la traen. */
  globales: FacturaDelMes[]
  pertenencia: 'SIN_RFC' | 'DOS_RFC' | null
  extraida: boolean
  ticket: TicketGlobal
}

/** Qué pasa con una venta del mes, en este orden: lo que ya está ante el SAT manda; luego lo devuelto; luego de quién es; al final, si se puede sumar. */
export function clasificarVenta(v: LoQueSeSabe): Pick<VentaDelMes, 'estado' | 'factura' | 'iva' | 'motivo'> {
  const revisar = (motivo: string) => ({ estado: 'REVISAR' as const, iva: [], motivo })
  if (v.individuales.length) {
    const manda = facturaDeLaVenta(v.individuales)
    if (manda?.estado === 'VIGENTE') return { estado: 'FACTURADA', factura: folioDe(manda.factura), iva: [] }
    return revisar(MOTIVOS_DEL_CONTADOR.FACTURA_EN_DUDA)
  }
  if (v.extraida) return revisar(MOTIVOS_DEL_CONTADOR.YA_EXTRAIDA)
  if (v.globales.length) {
    const firme = v.globales.find(g => estadoDeFacturaDeLaVenta([g]) === 'VIGENTE')
    return firme ? { estado: 'EN_GLOBAL', factura: folioDe(firme), iva: [] } : revisar(MOTIVOS_DEL_CONTADOR.GLOBAL_EN_DUDA)
  }
  if (v.devueltoCents >= v.cobradoCents) return { estado: 'DEVUELTA', iva: [] }
  if (v.pertenencia) return revisar(MOTIVOS_DEL_CONTADOR[v.pertenencia])
  if (v.devueltoCents > 0)
    return revisar(
      `Se cobraron ${pesos(v.cobradoCents)} y se devolvieron ${pesos(v.devueltoCents)}: quedaron ${pesos(v.cobradoCents - v.devueltoCents)}. Tu contador decide cómo restar la devolución.`,
    )
  if (!v.ticket.ok) return revisar(v.ticket.detalle)
  const iva = (Object.entries(v.ticket.orden.porTratamiento) as Array<[TasaDeCuadre, number]>)
    .filter(([, cents]) => cents !== 0)
    .map(([tasa, totalCents]) => {
      const { netCents, taxCents } = splitIvaIncluded(totalCents, TASA[tasa])
      return { tasa, baseCents: netCents, ivaCents: taxCents, totalCents }
    })
  return { estado: 'FALTA', iva }
}

/** El resumen por forma de pago. Las devueltas completas van aparte: no se facturan y no suman a lo cobrado. */
export function resumirPorForma(ventas: VentaDelMes[]): Pick<PaginaDelContador, 'resumen' | 'devueltas'> {
  const porForma = new Map<string, RenglonPorForma>()
  const devueltas = { ventas: 0, cents: 0 }
  for (const v of ventas) {
    if (v.estado === 'DEVUELTA') {
      devueltas.ventas++
      devueltas.cents += v.cobradoCents
      continue
    }
    const r: RenglonPorForma = porForma.get(v.forma) ?? {
      forma: v.forma,
      ventas: 0,
      faltan: 0,
      cobradoCents: 0,
      facturadoCents: 0,
      faltaCents: 0,
      revisarCents: 0,
      iva: {},
    }
    porForma.set(v.forma, r)
    r.ventas++
    r.cobradoCents += v.cobradoCents
    if (v.estado === 'REVISAR') r.revisarCents += v.cobradoCents
    else if (v.estado === 'FALTA') {
      r.faltan++
      r.faltaCents += v.cobradoCents
      for (const { tasa, ...i } of v.iva) {
        const s = r.iva[tasa] ?? { baseCents: 0, ivaCents: 0, totalCents: 0 }
        r.iva[tasa] = {
          baseCents: s.baseCents + i.baseCents,
          ivaCents: s.ivaCents + i.ivaCents,
          totalCents: s.totalCents + i.totalCents,
        }
      }
    } else r.facturadoCents += v.cobradoCents
  }
  return { resumen: [...porForma.values()].sort((a, b) => (a.forma < b.forma ? -1 : 1)), devueltas }
}

/** Los productos de las ventas que faltan facturar, con IVA. Por tasa suman lo mismo que las ventas: lo que no cuadre va sin nombre. */
export function productosDeLosTickets(tickets: Array<Extract<TicketGlobal, { ok: true }>>): ProductoVendido[] {
  const suma = new Map<string, ProductoVendido>()
  const agregar = (nombre: string | null, tasa: TasaDeCuadre, cantidad: number, totalCents: number) => {
    const llave = JSON.stringify([tasa, nombre])
    const p = suma.get(llave) ?? { nombre, tasa, cantidad: 0, totalCents: 0 }
    suma.set(llave, { ...p, cantidad: p.cantidad + cantidad, totalCents: p.totalCents + totalCents })
  }
  for (const { orden } of tickets) {
    const falta = new Map(Object.entries(orden.porTratamiento) as Array<[TasaDeCuadre, number]>)
    for (const c of orden.conceptosReales ?? []) {
      const tasa = c.tratamiento as TasaDeCuadre
      const sinIva = Math.round(Number(c.precio) * c.cantidad * 100) - c.descuentoCents
      const total = c.ivaIncluido ? sinIva : Math.round(sinIva * (1 + TASA[tasa]))
      // Sin renglón ni producto es la venta de importe libre: no hay nombre que dar.
      agregar(c.orderItemId || c.productId ? c.descripcion : null, tasa, c.cantidad, total)
      falta.set(tasa, (falta.get(tasa) ?? 0) - total)
    }
    for (const [tasa, cents] of falta) if (cents !== 0) agregar(null, tasa, 0, cents)
  }
  return [...suma.values()]
}

export const MOTIVO_GLOBAL_SIN_REGISTRO =
  'En este mes hay una factura global de Avoqado de antes de que se registrara qué ventas trae, así que no se puede saber cuáles faltan. Pídelo a soporte.'

/** Una global timbrada sin el registro de sus ventas que toca el mes: no se sabe cuáles ya van, así que no se arma nada. */
async function exigirGlobalesConRegistro(venueId: string, desde: Date, hasta: Date) {
  const viejas = await prisma.cfdi.findMany({
    where: {
      venueId,
      isGlobal: true,
      type: 'INGRESO',
      status: { in: ['STAMPED', 'CANCEL_REQUESTED'] },
      OR: [{ protocoloIva: null }, { protocoloIva: { not: 1 } }],
      stampedAt: { gte: desde },
    },
    select: { entrada: true, globalPeriod: true, idempotencyKey: true, stampedAt: true },
    orderBy: { stampedAt: 'asc' },
    take: 500, // ponytail: las primeras 500 timbradas desde ese mes; las que lo cubren se timbran al terminar su periodo, no 500 después
  })
  for (const g of viejas) {
    const p = periodoDeLaFila({ ...g, idempotencyKey: g.idempotencyKey ?? '' })
    // Sin periodo legible (las diarias, semanales y quincenales viejas) cuenta la fecha en que se timbró: se hacen al terminar su periodo.
    const toca = p ? p.periodStart < hasta && p.periodEnd > desde : g.stampedAt!.getTime() < hasta.getTime() + 35 * 86_400_000
    if (toca) throw new BadRequestError(MOTIVO_GLOBAL_SIN_REGISTRO)
  }
}

export async function paginaDelContador(p: {
  venueId: string
  emisorId: string
  /** `AAAA-MM` */
  mes: string
  now: Date
  corte?: string
  cursor?: string
}): Promise<PaginaDelContador> {
  const emisor = await prisma.fiscalEmisor.findFirst({
    where: { id: p.emisorId, venueId: p.venueId },
    include: { venue: { select: { timezone: true } } },
  })
  if (!emisor) throw new Error('Emisor fiscal not found')
  const { periodStart, periodEnd, zona } = mesDeCalendario(p.mes, emisor.venue.timezone)
  if (periodStart >= p.now) throw new BadRequestError('Ese mes todavía no empieza.')
  const corte = p.corte && new Date(p.corte) < p.now ? new Date(p.corte) : p.now
  const period = { periodStart, periodEnd: corte < periodEnd ? corte : periodEnd }
  if (!p.cursor) await exigirGlobalesConRegistro(p.venueId, periodStart, periodEnd)

  const variosRfc = (await prisma.fiscalEmisor.count({ where: { venueId: p.venueId } })) > 1
  const vueltosADeber = variosRfc ? await cobrosVueltosADeber(prisma, p.venueId, period) : []
  const pertenece = (clase: 'AJENA' | 'SIN_EMISOR' | 'DOS_RFC') => dondePertenece(emisor, false, clase, vueltosADeber)
  // Con un solo RFC todo lo cobrado es suyo.
  const delMes: Prisma.OrderWhereInput = {
    AND: [cobradaEnElPeriodo(p.venueId, period), ...(variosRfc ? [{ NOT: pertenece('AJENA') }] : [])],
  }
  const [total, leidas] = await Promise.all([
    p.cursor ? null : prisma.order.count({ where: delMes }),
    prisma.order.findMany({
      where: { AND: [delMes, ...(p.cursor ? [{ id: { gt: p.cursor } }] : [])] },
      select: {
        ...ORDER_SELECT,
        cfdis: { where: { isGlobal: false, type: 'INGRESO', ...CFDI_VIVO }, select: CAMPOS_FACTURA },
        enGlobales: { where: { cfdi: CFDI_VIVO }, select: { cfdi: { select: CAMPOS_FACTURA } } },
      },
      orderBy: { id: 'asc' },
      take: VENTAS_POR_PAGINA + 1,
    }),
  ])
  const ordenes = leidas.slice(0, VENTAS_POR_PAGINA)
  const ids = ordenes.map(o => o.id)
  const cuales = async (w: Prisma.OrderWhereInput) =>
    new Set(
      (await prisma.order.findMany({ where: { AND: [{ id: { in: ids } }, w] }, select: { id: true }, take: ids.length })).map(o => o.id),
    )
  const ninguna = new Set<string>()
  const [tickets, netas, devuelto, extraidas, sinRfc, dosRfc] = await Promise.all([
    ticketsDeLaGlobal(prisma, p.venueId, ordenes, { conOcho: true }),
    sinAbonosDevueltos(prisma, p.venueId, ordenes),
    devueltoPorVenta(prisma, p.venueId, ids),
    ids.length ? cuales(EXTRAIDO) : ninguna,
    ids.length && variosRfc ? cuales(pertenece('SIN_EMISOR')) : ninguna,
    ids.length && variosRfc ? cuales(pertenece('DOS_RFC')) : ninguna,
  ])

  const ventas: VentaDelMes[] = []
  const porFacturar: Array<Extract<TicketGlobal, { ok: true }>> = []
  for (const [i, o] of netas.entries()) {
    const cobros = o.payments.filter(c => esCobroElegible(c))
    const cobradoCents = cobros.reduce((s, c) => s + aCentavos(c.amount), 0)
    if (cobradoCents <= 0) continue // cortesía completa o abono que volvió a deberse: no hay nada cobrado que repartir
    const devueltoCents = devuelto.get(o.id) ?? 0
    const ticket = tickets[i]
    const clase = clasificarVenta({
      cobradoCents,
      devueltoCents,
      individuales: o.cfdis,
      globales: o.enGlobales.map(g => g.cfdi),
      pertenencia: dosRfc.has(o.id) ? 'DOS_RFC' : sinRfc.has(o.id) ? 'SIN_RFC' : null,
      extraida: extraidas.has(o.id),
      ticket,
    })
    if (clase.estado === 'FALTA' && ticket.ok) porFacturar.push(ticket)
    const formas = cobradoPorForma(cobros)
    ventas.push({
      orderId: o.id,
      folio: o.orderNumber,
      fecha: ordenes[i].payments[0].createdAt.toISOString(),
      forma: ticket.ok ? ticket.orden.formaPago : formas[0].forma,
      formas,
      cobradoCents,
      devueltoCents,
      ...clase,
    })
  }
  return {
    mes: p.mes,
    desde: periodStart.toISOString(),
    hasta: periodEnd.toISOString(),
    corte: corte.toISOString(),
    zona,
    rfc: emisor.rfc,
    razonSocial: emisor.legalName,
    variosRfc,
    total,
    ventas,
    ...resumirPorForma(ventas),
    productos: productosDeLosTickets(porFacturar),
    siguiente: leidas.length > VENTAS_POR_PAGINA ? ordenes[ordenes.length - 1].id : null,
  }
}
