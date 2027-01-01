/**
 * hz:eebc2dd4:D1 — «Para la factura del mes»: lo que el dueño le baja a su contador cuando la factura global la hace él, por fuera de Avoqado.
 * Las reglas son LAS de la factura global (el mes por el último cobro, la forma ganadora, la tasa de cada renglón y lo que no se puede
 * comprobar), menos la configuración de qué emite Avoqado: «Incluir en global», efectivo y ventas fuera de la terminal no quitan nada aquí.
 * Cobrado = ya facturado + falta facturar + por revisar, al centavo. Sólo lee. Con la global de Avoqado encendida, lo que ella va a timbrar sale
 * «por revisar»: si el contador también lo factura, se declara dos veces.
 *
 * Va por páginas (cursor por id, `corte` fijo): ninguna petición carga el mes entero, y lo cobrado después de empezar la descarga no se cuela.
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { computePrepaidOutsideSales } from '../dashboard/salesSummaryCobradoPorAdelantado'
import { BadRequestError } from '../../errors/AppError'
import { NO_SE_FACTURA } from '../shared/cuentaDeEncargo'
import { sinAbonosDevueltos } from './abonosDevueltos'
import {
  antesDeLaVentana,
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
import { closedPeriodFor, mesDeCalendario } from './globalPeriod'
import { TEXTO_EXCLUSION_GLOBAL, type MotivoExclusionGlobal, type TasaDeCuadre } from './globalPorTratamiento'
import { splitIvaIncluded } from './ivaMath'

/**
 * FACTURADA: la tiene el cliente. EN_GLOBAL: ya va en una global de Avoqado. FALTA: la que el contador factura. Fuera de los totales: DEVUELTA
 * (completa, no se factura) y TARJETA_DE_REGALO (se factura al usarse; contarla dos veces inflaría lo cobrado).
 */
export type EstadoDelMes = 'FACTURADA' | 'EN_GLOBAL' | 'FALTA' | 'REVISAR' | 'DEVUELTA' | 'TARJETA_DE_REGALO'
export interface ImporteConIva {
  baseCents: number
  ivaCents: number
  totalCents: number
}
export interface VentaDelMes {
  orderId: string
  folio: string
  /** ISO de su último cobro (la de un encargo, de cuando quedó pagada): el que decide el mes. */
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
  /** El mismo RFC puede estar en varias sucursales: el archivo es de una. */
  sucursal: string
  variosRfc: boolean
  /** Sólo en la primera página. */
  total: number | null
  /** Sólo en la primera página: paquetes y depósitos cobrados en línea, que no son ventas todavía. De toda la sucursal. */
  porAdelantado: { paquetesCents: number; depositosCents: number; otrasMonedas: boolean } | null
  ventas: VentaDelMes[]
  resumen: RenglonPorForma[]
  devueltas: { ventas: number; cents: number }
  tarjetasDeRegalo: { ventas: number; cents: number }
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
  fiscalEmisorId: true,
} satisfies Prisma.CfdiSelect
export type FacturaDelMes = Prisma.CfdiGetPayload<{ select: typeof CAMPOS_FACTURA }>
const folioDe = (f: FacturaDelMes) => [f.serie, f.folio].filter(Boolean).join('-') || f.uuid || ''

export const MOTIVOS_DEL_CONTADOR = {
  FACTURA_EN_DUDA: 'Tiene una factura en cancelación o que no se terminó de timbrar. Revísala en Facturas antes de sumarla.',
  GLOBAL_EN_DUDA:
    'Va en una factura global de Avoqado que se está cancelando o que no se terminó de timbrar. Revísala en Facturas antes de sumarla.',
  LA_FACTURO_OTRO_RFC: 'Ya la facturó otro de tus RFC. No la sumes en éste sin revisarla.',
  VA_A_LA_GLOBAL:
    'Entra en la factura global de Avoqado, que está encendida para este RFC. Si la va a facturar tu contador, apágala primero: si no, se declara dos veces.',
  GLOBAL_ENCENDIDA:
    'La factura global de Avoqado está encendida para este RFC. Si la hace tu contador, apágala primero: si no, se puede declarar dos veces.',
  SIN_RFC:
    'No se sabe de cuál de tus RFC es: se cobró sin terminal o con una que no tiene RFC elegido. Sale en el archivo de cada RFC; súmala en uno solo.',
  DOS_RFC: 'Se cobró una parte con este RFC y otra con uno distinto. Sale en el archivo de cada RFC; súmala en uno solo.',
  YA_EXTRAIDA: 'Se sacó de una factura global de Avoqado para facturarla aparte y esa factura no está. Revísala en Facturas.',
} as const

/** Los textos de la global le dicen al dueño cómo meter la venta en la de Avoqado; aquí la hace el contador, así que éstos cambian. */
const TICKET_PARA_EL_CONTADOR: Partial<Record<MotivoExclusionGlobal, string>> = {
  FORMA_DE_PAGO_SIN_DEFINIR: 'La mayor parte se cobró con una forma de pago sin clave del SAT. Que tu contador diga en cuál va.',
  PRODUCTO_POR_REVISAR: 'Tiene un producto con el IVA por revisar en el catálogo. Corrígelo y descarga el archivo otra vez.',
  DESCUENTO_SIN_REPARTO:
    'Tiene un descuento de toda la cuenta y productos con IVA distinto: no se sabe cuánto descontar de cada tasa. Que tu contador lo decida.',
  CONTRATO_DESCONOCIDO:
    'Tiene productos con IVA distinto de 16 % y no consta que se cobró con IVA incluido. Que tu contador decida cómo separarlo.',
  IVA_APARTE_MIXTA: 'Se le cobró el IVA aparte y mezcla productos con IVA distinto: Avoqado no puede separarlo. Que tu contador lo haga.',
}

/** El motivo de un ticket que no se pudo sumar. `PRODUCTO_POR_REVISAR` trae al final de su detalle cuáles son. */
function motivoDelTicket(t: Extract<TicketGlobal, { ok: false }>) {
  const propio = TICKET_PARA_EL_CONTADOR[t.motivo]
  const cuales = t.detalle.startsWith(TEXTO_EXCLUSION_GLOBAL[t.motivo]) ? t.detalle.slice(TEXTO_EXCLUSION_GLOBAL[t.motivo].length) : ''
  return propio ? propio + cuales : t.detalle
}

export interface LoQueSeSabe {
  cobradoCents: number
  devueltoCents: number
  /** Facturas individuales de ingreso vivas de la venta. */
  individuales: FacturaDelMes[]
  /** Globales vivas que la traen. */
  globales: FacturaDelMes[]
  /** «Ya la facturó tu contador» (encargos). */
  porFuera?: boolean
  /** Se marcó cuando la cuenta todavía debía. */
  marcadaAntes?: boolean
  pertenencia: 'SIN_RFC' | 'DOS_RFC' | null
  extraida: boolean
  ticket: TicketGlobal
  /** El RFC del archivo, si el negocio tiene varios. */
  soloEmisor?: string
  /** La global de Avoqado está encendida y esta venta entra en ella. */
  vaALaGlobal?: boolean
}

/** Qué pasa con una venta del mes, en este orden: lo que ya está ante el SAT manda; luego lo devuelto; luego de quién es; al final, si se puede sumar. */
export function clasificarVenta(v: LoQueSeSabe): Pick<VentaDelMes, 'estado' | 'factura' | 'iva' | 'motivo'> {
  const revisar = (motivo: string) => ({ estado: 'REVISAR' as const, iva: [], motivo })
  const conFactura = (estado: 'FACTURADA' | 'EN_GLOBAL', f: FacturaDelMes) =>
    v.soloEmisor && f.fiscalEmisorId !== v.soloEmisor
      ? revisar(MOTIVOS_DEL_CONTADOR.LA_FACTURO_OTRO_RFC)
      : { estado, factura: folioDe(f), iva: [] }
  if (v.individuales.length) {
    const manda = facturaDeLaVenta(v.individuales)
    if (manda?.estado === 'VIGENTE') return conFactura('FACTURADA', manda.factura)
    return revisar(MOTIVOS_DEL_CONTADOR.FACTURA_EN_DUDA)
  }
  if (v.extraida) return revisar(MOTIVOS_DEL_CONTADOR.YA_EXTRAIDA)
  if (v.globales.length) {
    const firme = v.globales.find(g => estadoDeFacturaDeLaVenta([g]) === 'VIGENTE')
    return firme ? conFactura('EN_GLOBAL', firme) : revisar(MOTIVOS_DEL_CONTADOR.GLOBAL_EN_DUDA)
  }
  if (v.porFuera) {
    const factura = NO_SE_FACTURA.FACTURADA_POR_FUERA
    // Con abonos, el contador pudo facturar sólo el anticipo; la marca no se quita sola, porque se facturaría dos veces.
    const dice = v.marcadaAntes
      ? `Ya la facturó tu contador, pero se marcó antes de pagarse completa: revisa que su factura sea por ${pesos(v.cobradoCents)}.`
      : factura
    // Sale en el archivo de cada RFC: en los dos como facturada, contaría dos veces.
    if (v.pertenencia) return revisar(`${dice} ${MOTIVOS_DEL_CONTADOR[v.pertenencia]}`)
    return v.marcadaAntes ? revisar(dice) : { estado: 'FACTURADA', factura, iva: [] }
  }
  if (v.devueltoCents >= v.cobradoCents) return { estado: 'DEVUELTA', iva: [] }
  if (!v.ticket.ok && v.ticket.motivo === 'TARJETA_DE_REGALO') return { estado: 'TARJETA_DE_REGALO', iva: [] }
  if (v.pertenencia) return revisar(MOTIVOS_DEL_CONTADOR[v.pertenencia])
  // Antes que la devolución parcial: ésa también entra completa a la global de Avoqado. El 8 % no (`OCHO_SIN_REGLA`).
  if (v.vaALaGlobal && v.ticket.ok && !('IVA_8' in v.ticket.orden.porTratamiento)) return revisar(MOTIVOS_DEL_CONTADOR.VA_A_LA_GLOBAL)
  // La que hoy no puede entrar, entrará cuando se corrija: con la de Avoqado encendida nunca se le deja al contador sin decirlo.
  if (v.vaALaGlobal && !v.ticket.ok) return revisar(`${MOTIVOS_DEL_CONTADOR.GLOBAL_ENCENDIDA} ${v.ticket.detalle}`)
  if (v.devueltoCents > 0)
    return revisar(
      `Se cobraron ${pesos(v.cobradoCents)} y se devolvieron ${pesos(v.devueltoCents)}: quedaron ${pesos(v.cobradoCents - v.devueltoCents)}. Tu contador decide cómo restar la devolución.`,
    )
  if (!v.ticket.ok) return revisar(motivoDelTicket(v.ticket))
  const iva = (Object.entries(v.ticket.orden.porTratamiento) as Array<[TasaDeCuadre, number]>)
    .filter(([, cents]) => cents !== 0)
    .map(([tasa, totalCents]) => {
      const { netCents, taxCents } = splitIvaIncluded(totalCents, TASA[tasa])
      return { tasa, baseCents: netCents, ivaCents: taxCents, totalCents }
    })
  return { estado: 'FALTA', iva }
}

/** El resumen por forma de pago. Las devueltas completas y las tarjetas de regalo vendidas van aparte y no suman a lo cobrado. */
export function resumirPorForma(ventas: VentaDelMes[]): Pick<PaginaDelContador, 'resumen' | 'devueltas' | 'tarjetasDeRegalo'> {
  const porForma = new Map<string, RenglonPorForma>()
  const devueltas = { ventas: 0, cents: 0 }
  const tarjetasDeRegalo = { ventas: 0, cents: 0 }
  for (const v of ventas) {
    if (v.estado === 'DEVUELTA' || v.estado === 'TARJETA_DE_REGALO') {
      const aparte = v.estado === 'DEVUELTA' ? devueltas : tarjetasDeRegalo
      aparte.ventas++
      aparte.cents += v.cobradoCents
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
  return { resumen: [...porForma.values()].sort((a, b) => (a.forma < b.forma ? -1 : 1)), devueltas, tarjetasDeRegalo }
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

/**
 * ¿Una global sin el registro de sus ventas toca este mes (`AAAA-MM`)? Con periodo demostrable, si se cruzan. Sin él (las diarias, semanales y
 * quincenales viejas), por el mes que declaró; la semanal lleva el de su lunes y puede traer ventas del siguiente. Sin nada que leer, sí.
 */
export function tocaElMes(
  g: { entrada: unknown; globalPeriod: unknown; idempotencyKey: string | null },
  mes: string,
  desde: Date,
  hasta: Date,
): boolean {
  const p = periodoDeLaFila({ entrada: g.entrada, globalPeriod: g.globalPeriod, idempotencyKey: g.idempotencyKey ?? '' })
  if (p) return p.periodStart < hasta && p.periodEnd > desde
  const gp = g.globalPeriod as { periodicidad?: unknown; meses?: unknown; anio?: unknown } | null
  const declarado = Number(gp?.anio) * 12 + Number(gp?.meses)
  if (!Number.isSafeInteger(declarado) || Number(gp?.meses) > 12) return true
  const [anio, m] = mes.split('-').map(Number)
  const pedido = anio * 12 + m
  return declarado === pedido || (gp?.periodicidad === '02' && declarado === pedido - 1)
}

/** Con una global así no se sabe qué ventas ya van en ella: no se arma nada. Cuenta también la que no se sabe si se timbró. */
async function exigirGlobalesConRegistro(emisorId: string, mes: string, desde: Date, hasta: Date) {
  let cursor: string | undefined
  for (;;) {
    const viejas = await prisma.cfdi.findMany({
      where: {
        AND: [
          { fiscalEmisorId: emisorId, isGlobal: true, type: 'INGRESO', createdAt: { gte: desde } },
          { OR: [{ protocoloIva: null }, { protocoloIva: { not: 1 } }] },
          CFDI_VIVO,
          ...(cursor ? [{ id: { gt: cursor } }] : []),
        ],
      },
      select: { id: true, entrada: true, globalPeriod: true, idempotencyKey: true },
      orderBy: { id: 'asc' },
      take: 100,
    })
    if (viejas.some(g => tocaElMes(g, mes, desde, hasta))) throw new BadRequestError(MOTIVO_GLOBAL_SIN_REGISTRO)
    if (viejas.length < 100) return
    cursor = viejas[viejas.length - 1].id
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
    include: { venue: { select: { timezone: true, name: true } } },
  })
  if (!emisor) throw new Error('Emisor fiscal not found')
  const { periodStart, periodEnd, zona } = mesDeCalendario(p.mes, emisor.venue.timezone)
  if (periodStart >= p.now) throw new BadRequestError('Ese mes todavía no empieza.')
  const corte = p.corte && new Date(p.corte) < p.now ? new Date(p.corte) : p.now
  const period = { periodStart, periodEnd }
  if (!p.cursor) await exigirGlobalesConRegistro(emisor.id, p.mes, periodStart, periodEnd)

  const variosRfc = (await prisma.fiscalEmisor.count({ where: { venueId: p.venueId } })) > 1
  const { conEncargos, vueltosADeber } = await antesDeLaVentana(prisma, p.venueId, period)
  // La global de Avoqado sólo cuenta hacia adelante (`cerroAntesDePrenderla`): de lo que cerró antes de prenderla se encarga el contador.
  const globalDesde = emisor.globalDesde ? closedPeriodFor(emisor.globalPeriodicity, emisor.globalDesde, zona).periodEnd : null
  const pertenece = (clase: 'AJENA' | 'SIN_EMISOR' | 'DOS_RFC' | 'CANDIDATA') => dondePertenece(emisor, !variosRfc, clase, vueltosADeber)
  // Con un solo RFC todo lo cobrado es suyo.
  const delMes: Prisma.OrderWhereInput = {
    AND: [
      cobradaEnElPeriodo(p.venueId, period, conEncargos),
      // El corte sólo decide si ya se había cobrado: recortar el mes con él sacaría la venta que recibe otro cobro durante la descarga.
      { payments: { some: { venueId: p.venueId, status: 'COMPLETED', createdAt: { lt: corte } } } },
      // El primer abono de un encargo no lo hace venta: cuenta cuándo quedó pagada.
      ...(conEncargos ? [{ OR: [{ workOrderId: null }, { createdAt: { lt: corte } }] }] : []),
      ...(variosRfc ? [{ NOT: pertenece('AJENA') }] : []),
    ],
  }
  const [total, adelantado, leidas] = await Promise.all([
    p.cursor ? null : prisma.order.count({ where: delMes }),
    p.cursor ? null : computePrepaidOutsideSales(p.venueId, periodStart, new Date(Math.min(periodEnd.getTime() - 1, corte.getTime()))),
    prisma.order.findMany({
      where: { AND: [delMes, ...(p.cursor ? [{ id: { gt: p.cursor } }] : [])] },
      select: {
        ...ORDER_SELECT,
        workOrderId: true,
        createdAt: true,
        invoicedOutsideAt: true,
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
  const [tickets, netas, devuelto, extraidas, sinRfc, dosRfc, candidatas] = await Promise.all([
    ticketsDeLaGlobal(prisma, p.venueId, ordenes, { conOcho: true }),
    sinAbonosDevueltos(prisma, p.venueId, ordenes),
    devueltoPorVenta(prisma, p.venueId, ids),
    ids.length ? cuales(EXTRAIDO) : ninguna,
    ids.length && variosRfc ? cuales(pertenece('SIN_EMISOR')) : ninguna,
    ids.length && variosRfc ? cuales(pertenece('DOS_RFC')) : ninguna,
    ids.length ? cuales(pertenece('CANDIDATA')) : ninguna,
  ])

  const ventas: VentaDelMes[] = []
  const porFacturar: Array<Extract<TicketGlobal, { ok: true }>> = []
  for (const [i, o] of netas.entries()) {
    const cobros = o.payments.filter(c => esCobroElegible(c))
    const cobradoCents = cobros.reduce((s, c) => s + aCentavos(c.amount), 0)
    if (cobradoCents <= 0) continue // cortesía completa o abono que volvió a deberse: no hay nada cobrado que repartir
    const devueltoCents = devuelto.get(o.id) ?? 0
    const ticket = tickets[i]
    const fecha = o.workOrderId ? o.createdAt : ordenes[i].payments[0].createdAt
    const clase = clasificarVenta({
      cobradoCents,
      devueltoCents,
      individuales: o.cfdis,
      globales: o.enGlobales.map(g => g.cfdi),
      porFuera: !!o.invoicedOutsideAt,
      // La base fecha la cuenta de un encargo cuando queda pagada.
      marcadaAntes: !!o.invoicedOutsideAt && o.invoicedOutsideAt < o.createdAt,
      pertenencia: dosRfc.has(o.id) ? 'DOS_RFC' : sinRfc.has(o.id) ? 'SIN_RFC' : null,
      extraida: extraidas.has(o.id),
      ticket,
      vaALaGlobal: candidatas.has(o.id) && (!globalDesde || fecha >= globalDesde),
      ...(variosRfc ? { soloEmisor: emisor.id } : {}),
    })
    if (clase.estado === 'FALTA' && ticket.ok) porFacturar.push(ticket)
    const formas = cobradoPorForma(cobros)
    ventas.push({
      orderId: o.id,
      folio: o.orderNumber,
      fecha: fecha.toISOString(),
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
    sucursal: emisor.venue.name,
    variosRfc,
    total,
    porAdelantado: adelantado && {
      paquetesCents: aCentavos(adelantado.packagesSoldOnline),
      depositosCents: aCentavos(adelantado.reservationDeposits),
      otrasMonedas: !!adelantado.packagesSoldOnlineOtherCurrencies?.length,
    },
    ventas,
    ...resumirPorForma(ventas),
    productos: productosDeLosTickets(porFacturar),
    siguiente: leidas.length > VENTAS_POR_PAGINA ? ordenes[ordenes.length - 1].id : null,
  }
}
