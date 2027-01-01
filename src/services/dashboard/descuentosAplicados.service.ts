// src/services/dashboard/descuentosAplicados.service.ts
//
// Reporte «Descuentos» del DASHBOARD y tool `list_applied_discounts` del MCP (encargo f998c8, founder «A» 15-nov, como el «Discount
// Reasons» de Toast): qué descuentos se dieron en un periodo, agrupados por MOTIVO, y la lista paginada con su motivo y comentario.
//
// Capacidad (bounded-queries): el periodo se filtra por la fecha de la VENTA (índice `Order(venueId, createdAt)`), el agrupado se hace
// en la base (exacto, no la suma de la página), la lista lleva tope del servidor y orden estable (`createdAt`, `id`), y el
// total de filas viaja siempre. Sólo cuentas vivas: una cancelada o borrada no dio el descuento (igual que `getDiscountStats`).
import { sqlYaEsVenta, YA_ES_VENTA } from '@/services/shared/cuentaDeEncargo'
import { dondeHoraRealEntre, sqlRangoHoraRealSql } from '@/services/shared/horaRealDelAparato'
import { cuantasAplicaciones, PARTE_QUE_CUENTA } from '@/services/shared/aplicacionDelDescuento'
import { type OrderStatus, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { parseDbDateRange } from '../../utils/datetime'
import { HORA_DE_CORTE } from '../../utils/diaDeNegocio'
import { NotFoundError } from '../../errors/AppError'

export const SIN_MOTIVO = '__SIN_MOTIVO__'
/** hz:3d4be3d8:D3: los que nadie escogió (los puso sola la caja, la tienda en línea o una liga de pago) y por eso no llevan motivo. */
export const AUTOMATICO = '__AUTOMATICO__'
/** Sin autor: uno automático en la tienda en línea que alguien escogió en la caja también guarda `isAutomatic`, y ése sí lo dio una persona. */
const NADIE_LO_ESCOGIO = { isAutomatic: true, appliedById: null } satisfies Prisma.OrderDiscountWhereInput
export const PAGINA_POR_DEFECTO = 50
export const PAGINA_MAXIMA = 100
/** Los motivos distintos que se agrupan. La lista del negocio tiene tope 30; lo demás sería texto viejo o de otra app. */
export const MOTIVOS_MAXIMOS = 100

export interface FiltrosDeDescuentosAplicados {
  from?: string
  to?: string
  page?: number
  pageSize?: number
  /** Un motivo exacto, `SIN_MOTIVO` para los que alguien dio sin decir por qué, o `AUTOMATICO`. */
  reason?: string
  /** Día de negocio (hz:117e7d39:D6): cada día va de las 4:00 a las 3:59:59.999. El panel lo pide con `diaDeNegocio=1`; el MCP siempre. */
  diaDeNegocio?: boolean
}

export interface DescuentoAplicado {
  id: string
  createdAt: Date
  orderId: string
  orderNumber: string | null
  name: string
  type: string
  amount: number
  reason: string | null
  reasonComment: string | null
  appliedBy: string | null
  authorizedBy: string | null
  isAutomatic: boolean
}

export interface ReporteDeDescuentosAplicados {
  from: Date
  to: Date
  totales: { count: number; amount: number }
  /** Con `reason: null` puede haber dos grupos: los que alguien dio sin motivo y, con `isAutomatic`, los que se pusieron solos. */
  porMotivo: Array<{ reason: string | null; isAutomatic: boolean; count: number; amount: number }>
  /** true si había más motivos distintos de los que se agruparon (nunca con la lista del negocio). */
  motivosRecortados: boolean
  rows: DescuentoAplicado[]
  pagination: { page: number; pageSize: number; total: number; totalPages: number }
}

const nombre = (sv: { staff: { firstName: string | null; lastName: string | null } | null } | null): string | null => {
  if (!sv?.staff) return null
  const completo = [sv.staff.firstName, sv.staff.lastName].filter(Boolean).join(' ').trim()
  return completo || null
}

const redondear = (n: number) => Math.round(n * 100) / 100

export async function listarDescuentosAplicados(
  venueId: string,
  filtros: FiltrosDeDescuentosAplicados = {},
): Promise<ReporteDeDescuentosAplicados> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError('No encontramos ese negocio.')
  // Sin fechas: los últimos 30 días del negocio (incluido hoy).
  const { from, to } = parseDbDateRange(filtros.from, filtros.to, venue.timezone, 30, filtros.diaDeNegocio ? HORA_DE_CORTE : undefined)

  const pageSize = Math.min(PAGINA_MAXIMA, Math.max(1, Math.trunc(filtros.pageSize ?? PAGINA_POR_DEFECTO) || PAGINA_POR_DEFECTO))
  const page = Math.max(1, Math.trunc(filtros.page ?? 1) || 1)

  // D4: el periodo es el de la VENTA (la hora real de la orden, la del aparato si se vendió sin internet), como el Resumen.
  const delPeriodo = {
    order: dondeHoraRealEntre({ venueId, status: { notIn: ['CANCELLED', 'DELETED'] as OrderStatus[] }, AND: [YA_ES_VENTA] }, from, to),
  } satisfies Prisma.OrderDiscountWhereInput
  const filtroDeMotivo: Prisma.OrderDiscountWhereInput = !filtros.reason
    ? {}
    : filtros.reason === SIN_MOTIVO || filtros.reason === AUTOMATICO
      ? { reason: null, ...(filtros.reason === AUTOMATICO ? NADIE_LO_ESCOGIO : { NOT: NADIE_LO_ESCOGIO }) }
      : { reason: filtros.reason }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Los totales y los motivos cuentan aplicaciones (una cuenta separada en dos es UN descuento) y suman sus partes. La lista enseña cada
  // parte en su cuenta, así que en ese caso su `total` de filas pasa de `totales.count`; una que ya no descuenta nada no sale en ninguno.
  const dondeLista = { ...delPeriodo, ...filtroDeMotivo, OR: [{ aplicacionId: null }, { amount: { gt: 0 } }] }
  const delPeriodoSql = Prisma.sql`o."venueId" = ${venueId} AND ${PARTE_QUE_CUENTA} AND ${Prisma.raw(sqlYaEsVenta('o'))} AND ${sqlRangoHoraRealSql('o', from, to)}`
  const [[totales], grupos, total, filas] = await Promise.all([
    prisma.$queryRaw<Array<{ cuantos: number; importe: Prisma.Decimal | null }>>`
      SELECT ${cuantasAplicaciones()} AS cuantos, SUM(od.amount) AS importe
      FROM "OrderDiscount" od
      JOIN "Order" o ON o.id = od."orderId"
      WHERE ${delPeriodoSql}`,
    prisma.$queryRaw<Array<{ reason: string | null; automatico: boolean; cuantos: number; importe: Prisma.Decimal }>>`
      SELECT od.reason, (od.reason IS NULL AND od."isAutomatic" AND od."appliedById" IS NULL) AS automatico, ${cuantasAplicaciones()} AS cuantos, SUM(od.amount) AS importe
      FROM "OrderDiscount" od
      JOIN "Order" o ON o.id = od."orderId"
      WHERE ${delPeriodoSql}
      GROUP BY od.reason, automatico
      ORDER BY importe DESC, od.reason ASC, automatico ASC
      LIMIT ${MOTIVOS_MAXIMOS + 1}`,
    prisma.orderDiscount.count({ where: dondeLista }),
    prisma.orderDiscount.findMany({
      where: dondeLista,
      // La lista va por la llegada de la cuenta (como las listas); sin red, a lo más lo que tardó en subir.
      orderBy: [{ order: { createdAt: 'desc' } }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        createdAt: true,
        orderId: true,
        name: true,
        type: true,
        amount: true,
        reason: true,
        reasonComment: true,
        isAutomatic: true,
        order: { select: { orderNumber: true, createdAt: true, clientCreatedAt: true } },
        appliedBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
        authorizedBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
      },
    }),
  ])

  return {
    from,
    to,
    totales: { count: totales.cuantos, amount: redondear(Number(totales.importe ?? 0)) },
    porMotivo: grupos.slice(0, MOTIVOS_MAXIMOS).map(g => ({
      reason: g.reason,
      isAutomatic: g.automatico,
      count: g.cuantos,
      amount: redondear(Number(g.importe)),
    })),
    motivosRecortados: grupos.length > MOTIVOS_MAXIMOS,
    rows: filas.map(f => ({
      id: f.id,
      // D4: la fecha de la VENTA, la misma que filtra el periodo (sin red, la del aparato).
      createdAt: f.order ? (f.order.clientCreatedAt ?? f.order.createdAt) : f.createdAt,
      orderId: f.orderId,
      orderNumber: f.order?.orderNumber ?? null,
      name: f.name,
      type: f.type,
      amount: Number(f.amount),
      reason: f.reason,
      reasonComment: f.reasonComment,
      appliedBy: nombre(f.appliedBy),
      authorizedBy: nombre(f.authorizedBy),
      isAutomatic: f.isAutomatic && !f.appliedBy,
    })),
    pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
  }
}
