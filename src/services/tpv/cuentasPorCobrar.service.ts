import { esContacto, NOMBRE_DE_QUIEN_NO_TIENE } from '@/lib/contactoDelCliente'
import { Prisma } from '@prisma/client'
import type { TerminalBrand } from '@/lib/providerDeviceCompatibility'
import prisma from '@/utils/prismaClient'
import { WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO } from '@/services/exchanges/exchangeMarks'
import { WHERE_RENGLON_DE_TARJETA } from '@/services/giftCards/giftCardMarks'
import { debeDesde, sqlNoEstaEnCurso } from '@/services/shared/cuentaDeEncargo'
import {
  escaparLike,
  interpretarBusquedaDeClientes,
  plegarTexto,
  sqlDeContactoCompleto,
  sqlDeIdsDeClientes,
  sqlNombreSinContacto,
  TABLA_DE_PLEGADO_SQL,
} from '@/services/shared/customerSearch'
import { filtroPorFolio } from '@/services/shared/filtroPorFolio'
import { PAGO_PARA_SALDO_SELECT, saldoPorCobrar } from '@/services/shared/orderBalance'
import { NO_ES_COBRO_DEL_MOMENTO } from '@/services/shared/porCobrar'

/** Cuántas trae la lista; las demás se encuentran buscando (la respuesta dice cuántas hay). */
export const TOPE_DE_CUENTAS = 50
/** Los productos que caben en el renglón de la terminal; los demás se cuentan. */
const PRODUCTOS_A_LA_VISTA = 2

export interface CuentaPorCobrar {
  id: string
  orderNumber: string
  /** El nombre en la cuenta o el de su cliente; null si no tiene. La de un encargo empieza con su folio: «E-0142 · Ana». */
  nombre: string | null
  /** La hora de la cita que abrió la cuenta; null en «Pagar después». */
  citaAt: Date | null
  productos: string[]
  totalDeProductos: number
  /** Lo que falta cobrar, en centavos. */
  saldoCents: number
  createdAt: Date
}

/**
 * Desde qué versión (`appVersionCode`) la terminal cobra un encargo de su lista. Por marca: una PAX y una Nexgo no comparten números. Vacía,
 * ninguna sirve: se llena cuando se publique esa versión de la app.
 */
export const versionConCuentasPorCobrar = (): Partial<Record<TerminalBrand, number>> => ({})

const nombreCompleto = (c?: { firstName: string | null; lastName: string | null } | null): string | null =>
  [c?.firstName, c?.lastName].filter(Boolean).join(' ').trim() || null

/**
 * Folio, nombre o teléfono escritos en la cuenta (quien reservó como invitada no tiene ficha), o el cliente por nombre, correo o teléfono.
 * Sin importar mayúsculas ni acentos.
 */
async function filtroDeBusqueda(venueId: string, q: string, sinContacto = false): Promise<Prisma.OrderWhereInput> {
  const busqueda = interpretarBusquedaDeClientes(q, { sinContacto })
  if (!busqueda) return {}
  const palabras = plegarTexto(q).split(/\s+/).filter(Boolean)
  const enLaVenta = Prisma.raw('"customerName"')
  const nombre = Prisma.sql`translate(lower(${sinContacto ? sqlNombreSinContacto(enLaVenta) : enLaVenta}), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a})`
  const telefonoCompleto = sqlDeContactoCompleto(busqueda, { telefono: Prisma.raw('"customerPhone"') })
  const enLaCuenta = [
    Prisma.join(
      palabras.map(p => Prisma.sql`${nombre} LIKE ${`%${escaparLike(p)}%`} ESCAPE '!'`),
      ' AND ',
    ),
    ...(busqueda.kind === 'PHONE' ? [Prisma.sql`regexp_replace("customerPhone", '[^0-9]', '', 'g') LIKE ${`%${busqueda.digits}%`}`] : []),
    ...(telefonoCompleto ? [telefonoCompleto] : []),
  ]
  const [clientes, escritas] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>(sqlDeIdsDeClientes(venueId, busqueda)),
    prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Order"
      WHERE "venueId" = ${venueId} AND "paymentStatus" IN ('PENDING', 'PARTIAL') AND "tableId" IS NULL
        AND "total" > 0 AND "status" NOT IN ('CANCELLED', 'DELETED') AND (${Prisma.raw(sqlNoEstaEnCurso('"Order"'))} OR "terminalRequestedAt" IS NOT NULL)
        AND ((${Prisma.join(enLaCuenta, ') OR (')}))
      ORDER BY "createdAt" DESC LIMIT 500`,
  ])
  const customerId = { in: clientes.map(c => c.id) }
  return {
    OR: [filtroPorFolio(q), { id: { in: escritas.map(o => o.id) } }, { customerId }, { orderCustomers: { some: { customerId } } }],
  }
}

/**
 * hz:0e9fdf20:D11 · Las cuentas abiertas SIN mesa que la terminal puede cobrar: la que nace al marcar la llegada de una cita y las de «Pagar
 * después». Las de mesa se cobran en «Mesas» y los pedidos de la tienda en «Pedidos por pagar».
 *
 * Una cuenta sin cita ni cliente es una venta de «Cobrar» que nadie terminó: no se ofrece, porque pudo cobrarse otra vez como venta nueva.
 * Fuera también lo que tiene su propio cobro: la diferencia de un cambio, vales, tarjetas de regalo y repartos en efectivo.
 *
 * Un encargo en curso no es deuda: sale sólo mientras Encargos lo manda a la terminal (`terminalRequestedAt`), y en ninguna otra lista.
 *
 * `orderId` trae sólo ésa (o ninguna, si ya se cobró): la terminal la relee justo antes de cobrar.
 */
export async function cuentasPorCobrar(
  venueId: string,
  filtro: { q?: string; orderId?: string; sinContacto?: boolean },
): Promise<{ cuentas: CuentaPorCobrar[]; total: number }> {
  const where: Prisma.OrderWhereInput = {
    venueId,
    ...(filtro.orderId && { id: filtro.orderId }),
    tableId: null,
    paymentStatus: { in: ['PENDING', 'PARTIAL'] },
    total: { gt: 0 }, // la de una clase pagada con paquete nace en $0 y nadie la cierra: una por reserva taparía a las que sí deben
    status: { notIn: ['CANCELLED', 'DELETED'] },
    source: { not: 'KIOSK' },
    thirdPartyCashDue: null,
    onlineOrder: { is: null },
    areaTicketCode: null,
    areaDeliveryCode: null,
    items: {
      none: { OR: [WHERE_RENGLON_DE_TARJETA, { areaTicketLineId: { not: null } }, { releasedAreaTicketLineId: { not: null } }] },
    },
    AND: [
      WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO,
      {
        OR: [
          { reservationId: { not: null } },
          { orderCustomers: { some: {} }, ...NO_ES_COBRO_DEL_MOMENTO },
          { terminalRequestedAt: { not: null } },
        ],
      },
      ...(filtro.q ? [await filtroDeBusqueda(venueId, filtro.q, filtro.sinContacto)] : []),
    ],
  }
  const cliente = { select: { firstName: true, lastName: true } }
  const [ordenes, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: TOPE_DE_CUENTAS,
      select: {
        id: true,
        orderNumber: true,
        createdAt: true,
        clientCreatedAt: true,
        customerName: true,
        customer: cliente,
        orderCustomers: { select: { customer: cliente }, orderBy: { isPrimary: 'desc' }, take: 1 },
        reservation: { select: { startsAt: true } },
        workOrder: { select: { deliveredAt: true } },
        items: { select: { productName: true }, orderBy: { sequence: 'asc' }, take: PRODUCTOS_A_LA_VISTA },
        _count: { select: { items: true } },
        payments: { where: { status: 'COMPLETED' }, select: { ...PAGO_PARA_SALDO_SELECT, thirdPartyCashAmount: true } },
        subtotal: true,
        discountAmount: true,
        serviceChargeAmount: true,
        contratoDePrecio: true,
        taxAmount: true,
        status: true,
        paymentStatus: true,
        thirdPartyCashDue: true,
        cashTipDue: true,
      },
    }),
    prisma.order.count({ where }),
  ])
  // «nombre» no dice de quién es, así que la salida única no lo tapa: el que ES un teléfono o un correo se tapa aquí (hz:e255fb63:D1).
  const seTapa = (n: string | null) => !!filtro.sinContacto && !!n && esContacto(n)
  const nombreDe = (o: (typeof ordenes)[number]) => {
    const n = o.customerName?.trim() || nombreCompleto(o.customer) || nombreCompleto(o.orderCustomers[0]?.customer)
    // Un cliente puede tener varios encargos: el folio dice cuál.
    if (o.workOrder) return [o.orderNumber, !seTapa(n) && n].filter(Boolean).join(' · ')
    return seTapa(n) ? NOMBRE_DE_QUIEN_NO_TIENE : n
  }
  return {
    total,
    cuentas: ordenes.map(o => ({
      id: o.id,
      orderNumber: o.orderNumber,
      nombre: nombreDe(o),
      citaAt: o.reservation?.startsAt ?? null,
      productos: o.items.map(i => i.productName).filter((nombre): nombre is string => !!nombre),
      totalDeProductos: o._count.items,
      saldoCents: Math.max(0, saldoPorCobrar(o, o.payments).times(100).round().toNumber()),
      createdAt: o.clientCreatedAt ?? debeDesde(o), // sin internet: la hora en que se dejó, no la de llegada (hz:ec8ddb18:D3)
    })),
  }
}
