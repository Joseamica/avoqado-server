/**
 * Ventas de varias sucursales en una lectura (REAL PostgreSQL): iguales AL CENTAVO que las que hoy enseñan, sucursal por sucursal, el
 * Inicio (`getVentasDelInicio`, `getBasicMetricsData`) y el Resumen de ventas (`getSalesSummary`).
 *
 * Cada caso va en su propia sucursal y en dos zonas (Tijuana UTC−7 y Cancún UTC−5 en junio), y luego todos juntos en una. `esperado` está
 * escrito a mano: sin él, dos ceros iguales pasarían por una comparación. Si esta prueba truena porque cambió una de las funciones de
 * hoy, cambia igual los enunciados de `ventasPorSucursal.ts`.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern ventasPorSucursal --ci
 */

import prisma from '@/utils/prismaClient'
import { getBasicMetricsData, getVentasDelInicio } from '@/services/dashboard/generalStats.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { sumarFilas, ultimaVentaPorSucursal, ventasPorSucursal, type FilaDeVentas } from '@/services/negocios/ventasPorSucursal'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { cuentaDeEncargo } from '../../__helpers__/encargos'

jest.setTimeout(60000)

const ZONAS = ['America/Tijuana', 'America/Cancun'] as const
type Zona = (typeof ZONAS)[number]
const DIA = '2025-06-10'
const HORA = 60 * 60 * 1000
const suffix = `negocios-${Date.now()}`
const cents = (n: number | null | undefined) => (n == null ? n : Math.round(n * 100))

let orgId: string
let seq = 0
const venues: string[] = []
const giftCards: string[] = []
/** En cada zona, una vecina con ventas a las mismas horas: va en todas las lecturas y nunca se mezcla. */
const otra = {} as Record<Zona, Sucursal>

interface Sucursal {
  id: string
  zona: Zona
  desde: Date
  hasta: Date
  /** `n` horas después de las 4:00 del día de negocio (n = 6 ⇒ 10:00 en su zona). */
  a: (n: number) => Date
  tenders: Partial<Record<Medio, string>>
}
type Medio = 'EXCHANGE_CREDIT' | 'RESERVATION_PREPAYMENT'

async function venue(zona: Zona): Promise<Sucursal> {
  seq += 1
  const nombre = `v${seq}-${suffix}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, timezone: zona },
    select: { id: true },
  })
  venues.push(id)
  const desde = inicioDelDiaDeNegocio(DIA, zona)
  return { id, zona, desde, hasta: finDelDiaDeNegocio(DIA, zona), a: n => new Date(desde.getTime() + n * HORA), tenders: {} }
}

async function medio(v: Sucursal, systemKind: Medio): Promise<string> {
  v.tenders[systemKind] ??= (
    await prisma.venueTenderType.create({
      data: {
        venueId: v.id,
        name: systemKind,
        normalizedName: systemKind.toLowerCase(),
        baseMethod: 'OTHER',
        isSystem: true,
        showOnPos: false,
        systemKind,
      },
      select: { id: true },
    })
  ).id
  return v.tenders[systemKind]!
}

type Pago = {
  amount: number
  tip?: number
  type?: 'REGULAR' | 'REFUND' | null
  status?: 'COMPLETED' | 'PENDING' | 'FAILED'
  medio?: Medio
  reopenedAmount?: number
  reopenedTipAmount?: number
  /** Lo escribió la reconciliación de la app de reparto, que en la misma operación baja la cuenta. */
  ajusteDeLaApp?: true
  at?: Date
  clientAt?: Date
}

type Cuenta = {
  subtotal: number
  discount?: number
  serviceCharge?: number
  tax?: number
  contrato?: 'IVA_INCLUIDO' | 'IVA_APARTE'
  status?: 'COMPLETED' | 'CONFIRMED' | 'CANCELLED' | 'DELETED'
  paymentStatus?: 'PAID' | 'PENDING' | 'PARTIAL'
  at?: Date
  clientAt?: Date
  pagos?: Pago[]
}

async function cuenta(v: Sucursal, c: Cuenta): Promise<string> {
  seq += 1
  const at = c.at ?? v.a(6)
  const total = Math.max(0, c.subtotal - (c.discount ?? 0)) + (c.serviceCharge ?? 0) + (c.tax ?? 0)
  const { id } = await prisma.order.create({
    data: {
      venueId: v.id,
      orderNumber: `NEG-${seq}-${suffix}`,
      createdAt: at,
      clientCreatedAt: c.clientAt,
      contratoDePrecio: c.contrato ?? 'IVA_INCLUIDO',
      subtotal: c.subtotal,
      discountAmount: c.discount ?? 0,
      serviceChargeAmount: c.serviceCharge ?? 0,
      taxAmount: c.tax ?? 0,
      total,
      status: c.status ?? 'COMPLETED',
      paymentStatus: c.paymentStatus ?? 'PAID',
    },
    select: { id: true },
  })
  for (const p of c.pagos ?? []) {
    await prisma.payment.create({
      data: {
        venueId: v.id,
        orderId: id,
        amount: p.amount,
        tipAmount: p.tip ?? 0,
        method: p.medio ? 'OTHER' : 'CASH',
        tenderTypeId: p.medio && (await medio(v, p.medio)),
        status: p.status ?? 'COMPLETED',
        type: p.type === undefined ? 'REGULAR' : p.type,
        reopenedAmount: p.reopenedAmount,
        reopenedTipAmount: p.reopenedTipAmount,
        processorData: p.ajusteDeLaApp && { provenance: 'PROVIDER_ADJUSTMENT' },
        feePercentage: 0,
        feeAmount: 0,
        netAmount: p.amount,
        createdAt: p.at ?? at,
        clientCreatedAt: p.clientAt ?? c.clientAt,
      },
    })
  }
  return id
}

/** Un renglón de cortesía de $30: el de Mesas queda en $0; el de «Cobrar» conserva su precio (su descuento va en la cuenta). */
const cortesia = (orderId: string, total: 0 | 30) =>
  prisma.orderItem.create({
    data: { orderId, productName: 'Café', quantity: 1, unitPrice: 30, discountAmount: 30, taxAmount: 0, total, isCortesia: true },
  })

async function ventaDeTarjeta(v: Sucursal, pagos: Pago[]) {
  const orderId = await cuenta(v, { subtotal: 500, pagos })
  seq += 1
  const { id } = await prisma.giftCard.create({
    data: {
      venueId: v.id,
      organizationId: orgId,
      codeHash: `h-${seq}-${suffix}`,
      codeEnc: 'fixture',
      codeLast4: '1234',
      pageToken: `t-${seq}-${suffix}`,
      initialAmount: 500,
      balance: 500,
      termsVersion: 'v1',
      deliveryChannel: 'PRINTED',
    },
    select: { id: true },
  })
  giftCards.push(id)
  await prisma.orderItem.create({
    data: { orderId, productName: 'Tarjeta', quantity: 1, unitPrice: 500, taxAmount: 0, total: 500, giftCardId: id },
  })
}

/** Las cuentas de un encargo: la del trabajo y, si las hay, sus «Adicional». */
async function encargo(v: Sucursal, ...cuentas: Parameters<typeof cuentaDeEncargo>[1][]) {
  seq += 1
  const { id: customerId } = await prisma.customer.create({ data: { venueId: v.id, firstName: 'Cliente' }, select: { id: true } })
  const deEsteEncargo = await prisma.workOrder.create({
    data: {
      venueId: v.id,
      customerId,
      number: seq,
      customerName: 'Cliente',
      altaKey: `a-${seq}-${suffix}`,
      publicToken: `p-${seq}-${suffix}`,
      ivaTratamiento: 'IVA_16',
    },
  })
  for (const c of cuentas) await cuentaDeEncargo(deEsteEncargo, c)
}

type Importes = Omit<FilaDeVentas, 'venueId' | 'cubeta'>
interface Caso {
  nombre: string
  siembra: (v: Sucursal) => Promise<unknown>
  /** En pesos; lo que falta es 0, `netSales` se calcula, sin `salesCount` cada cobro es de una venta distinta y sin `salesAmount` vendió lo que cobró. */
  esperado: Partial<Omit<Importes, 'netSales'>>
}

const CASOS: Caso[] = [
  {
    nombre: 'normal, con propina',
    siembra: v => cuenta(v, { subtotal: 100, pagos: [{ amount: 100, tip: 10 }] }),
    esperado: { grossSales: 100, transactions: 1, charged: 100 },
  },
  {
    // hz:57ef22f9:D5
    nombre: 'una venta pagada en dos cobros, a horas distintas: dos transacciones y una sola venta',
    siembra: v =>
      cuenta(v, {
        subtotal: 1000,
        pagos: [
          { amount: 300, at: v.a(6) },
          { amount: 700, at: v.a(7) },
        ],
      }),
    esperado: { grossSales: 1000, transactions: 2, salesCount: 1, charged: 1000 },
  },
  {
    nombre: 'centavos que en binario no son exactos',
    siembra: async v => {
      for (const [i, n] of [0.1, 0.2, 33.33].entries()) await cuenta(v, { subtotal: n, at: v.a(i), pagos: [{ amount: n }] })
    },
    esperado: { grossSales: 33.63, transactions: 3, charged: 33.63 },
  },
  {
    nombre: 'descuento de cuenta mayor que el subtotal',
    siembra: v => cuenta(v, { subtotal: 100, discount: 130, pagos: [{ amount: 0 }] }),
    esperado: { grossSales: 100, discounts: 100, transactions: 1 },
  },
  {
    nombre: 'promoción de combo',
    siembra: async v => {
      const orderId = await cuenta(v, { subtotal: 80, pagos: [{ amount: 80 }] })
      const { id } = await prisma.promotion.create({
        data: { venueId: v.id, name: 'Combo', type: 'COMBO', pricingMode: 'FIXED_TOTAL' },
        select: { id: true },
      })
      await prisma.orderPromotion.create({
        data: {
          orderId,
          promotionId: id,
          instanceId: `i-${seq}`,
          snapshotJson: {},
          grossCents: 10050,
          discountCents: 2050,
          netCents: 8000,
        },
      })
    },
    esperado: { grossSales: 100.5, discounts: 20.5, transactions: 1, charged: 80 },
  },
  {
    nombre: 'cortesía de Mesas (renglón en $0)',
    siembra: async v => cortesia(await cuenta(v, { subtotal: 50, pagos: [{ amount: 50 }] }), 0),
    esperado: { grossSales: 80, discounts: 30, transactions: 1, charged: 50 },
  },
  {
    nombre: 'cortesía de «Cobrar» (con su OrderDiscount)',
    siembra: async v => {
      const orderId = await cuenta(v, { subtotal: 100, discount: 30, pagos: [{ amount: 70 }] })
      await cortesia(orderId, 30)
      await prisma.orderDiscount.create({ data: { orderId, type: 'COMP', name: 'Cortesía', value: 100, amount: 30, isComp: true } })
    },
    esperado: { grossSales: 100, discounts: 30, transactions: 1, charged: 70 },
  },
  {
    nombre: 'cargo por servicio',
    siembra: v => cuenta(v, { subtotal: 100, serviceCharge: 10, pagos: [{ amount: 110 }] }),
    esperado: { grossSales: 110, transactions: 1, charged: 110 },
  },
  {
    nombre: 'IVA aparte',
    siembra: v => cuenta(v, { subtotal: 100, tax: 16, contrato: 'IVA_APARTE', pagos: [{ amount: 116 }] }),
    esperado: { grossSales: 116, transactions: 1, charged: 116 },
  },
  {
    nombre: 'anticipo de una reserva, y su reverso',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 40, medio: 'RESERVATION_PREPAYMENT' },
          { amount: 60 },
          { amount: -40, type: 'REFUND', medio: 'RESERVATION_PREPAYMENT' },
        ],
      }),
    esperado: { grossSales: 100, transactions: 1, charged: 60 },
  },
  {
    nombre: 'abono devuelto que vuelve a deberse, con su propina',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        status: 'CONFIRMED',
        paymentStatus: 'PARTIAL',
        pagos: [
          { amount: 60, tip: 6 },
          { amount: -60, tip: -6, type: 'REFUND', reopenedAmount: 60, reopenedTipAmount: 6 },
        ],
      }),
    esperado: { unpaid: 100, transactions: 1, charged: 60 },
  },
  {
    nombre: 'reembolso con propina, y uno que sólo en parte vuelve a deberse',
    siembra: async v => {
      await cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 100, tip: 10 },
          { amount: -50, tip: -5, type: 'REFUND' },
        ],
      })
      await cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 100, tip: 10 },
          { amount: -40, tip: -4, type: 'REFUND', reopenedAmount: 25, reopenedTipAmount: 1 },
        ],
      })
    },
    // Sin la propina devuelta: 50 + (40 − 25). La propina no es venta (hz:nube0000:naa0573a).
    esperado: { grossSales: 200, refunds: 65, transactions: 2, charged: 200 },
  },
  {
    nombre: 'devolución de sólo la propina: no baja las ventas',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 100, tip: 10 },
          { amount: 0, tip: -10, type: 'REFUND' },
        ],
      }),
    esperado: { grossSales: 100, transactions: 1, charged: 100 },
  },
  {
    nombre: 'la app de reparto retiró un producto de $20: la cuenta ya bajó a $80 y su reembolso no se resta otra vez; el de la gerente sí',
    siembra: v =>
      cuenta(v, {
        subtotal: 80,
        pagos: [{ amount: 100 }, { amount: -20, type: 'REFUND', ajusteDeLaApp: true }, { amount: -5, type: 'REFUND' }],
      }),
    esperado: { grossSales: 80, refunds: 5, transactions: 1, charged: 100 },
  },
  {
    // hz:89d0c1e8:D2
    nombre: 'cobrada dos veces: devolver un cobro no baja la venta, y devolver $30 más sí baja esos $30',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 100 },
          { amount: 100 },
          { amount: -100, type: 'REFUND', at: v.a(7) },
          { amount: -30, type: 'REFUND', at: v.a(8) },
        ],
      }),
    esperado: { grossSales: 100, refunds: 30, transactions: 2, salesCount: 1, charged: 200 },
  },
  {
    nombre: 'cobrada dos veces con cargo e IVA aparte, y devueltos los dos cobros: $0',
    siembra: v =>
      cuenta(v, {
        subtotal: 120,
        discount: 20,
        serviceCharge: 10,
        tax: 16,
        contrato: 'IVA_APARTE',
        pagos: [
          { amount: 126 },
          { amount: 126 },
          { amount: -126, type: 'REFUND', at: v.a(7) },
          { amount: -126, type: 'REFUND', at: v.a(8) },
        ],
      }),
    esperado: { grossSales: 146, discounts: 20, refunds: 126, transactions: 2, salesCount: 1, charged: 252 },
  },
  {
    nombre: 'anticipo de una reserva que cubre parte, el resto cobrado dos veces y devuelto uno: sigue la venta',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 40, medio: 'RESERVATION_PREPAYMENT' },
          { amount: 60 },
          { amount: 60 },
          { amount: -60, type: 'REFUND', at: v.a(7) },
        ],
      }),
    esperado: { grossSales: 100, transactions: 2, salesCount: 1, charged: 120 },
  },
  {
    nombre: 'ni los reembolsos ni los cobros que no terminaron cuentan (PENDING y FAILED)',
    siembra: v =>
      cuenta(v, {
        subtotal: 100,
        pagos: [
          { amount: 100, status: 'FAILED' },
          { amount: 100, status: 'PENDING' },
          { amount: 100 },
          { amount: -20, type: 'REFUND', status: 'PENDING' },
          { amount: -30, type: 'REFUND', status: 'FAILED' },
        ],
      }),
    esperado: { grossSales: 100, transactions: 1, charged: 100 },
  },
  { nombre: 'venta de una tarjeta de regalo', siembra: v => ventaDeTarjeta(v, [{ amount: 500 }]), esperado: {} },
  {
    nombre: 'reembolso de una tarjeta de regalo',
    siembra: v => ventaDeTarjeta(v, [{ amount: 500 }, { amount: -500, type: 'REFUND' }]),
    esperado: {},
  },
  {
    nombre: 'venta sin internet: cuenta el día en que se hizo, no el que llegó',
    siembra: async v => {
      await cuenta(v, { subtotal: 45, at: v.a(26), clientAt: v.a(20), pagos: [{ amount: 45 }, { amount: -5, type: 'REFUND' }] })
      await cuenta(v, { subtotal: 900, at: v.a(3), clientAt: v.a(-2), pagos: [{ amount: 900 }, { amount: -90, type: 'REFUND' }] })
    },
    esperado: { grossSales: 45, refunds: 5, transactions: 1, charged: 45 },
  },
  {
    nombre: 'cuenta abierta con abono',
    siembra: v => cuenta(v, { subtotal: 200, status: 'CONFIRMED', paymentStatus: 'PARTIAL', pagos: [{ amount: 80, tip: 8 }] }),
    esperado: { unpaid: 120, transactions: 1, charged: 80 },
  },
  {
    nombre: 'cuenta abierta ya cubierta por sus cobros (aunque falte un centavo): es venta y no debe',
    siembra: v => cuenta(v, { subtotal: 90.01, status: 'CONFIRMED', paymentStatus: 'PENDING', pagos: [{ amount: 90 }] }),
    esperado: { grossSales: 90.01, transactions: 1, charged: 90 },
  },
  {
    nombre: 'cancelada',
    siembra: v => cuenta(v, { subtotal: 70, status: 'CANCELLED', pagos: [{ amount: 70 }] }),
    esperado: {},
  },
  {
    nombre: 'reembolso de una cancelada',
    siembra: v => cuenta(v, { subtotal: 70, status: 'CANCELLED', pagos: [{ amount: 70 }, { amount: -70, type: 'REFUND' }] }),
    esperado: {},
  },
  {
    nombre: 'borrada: no es venta ni devolución, pero el Inicio sí cuenta su cobro',
    siembra: v => cuenta(v, { subtotal: 35, status: 'DELETED', pagos: [{ amount: 35 }, { amount: -35, type: 'REFUND' }] }),
    esperado: { transactions: 1, charged: 35 },
  },
  {
    nombre: 'cambio de producto: el crédito no es dinero cobrado',
    siembra: async v => {
      await cuenta(v, { subtotal: 100, pagos: [{ amount: 100 }, { amount: -100, type: 'REFUND', medio: 'EXCHANGE_CREDIT' }] })
      await cuenta(v, { subtotal: 120, at: v.a(7), pagos: [{ amount: 100, medio: 'EXCHANGE_CREDIT' }, { amount: 20 }] })
    },
    esperado: { grossSales: 220, refunds: 100, transactions: 2, charged: 120 },
  },
  {
    nombre: 'cobro viejo sin tipo: es venta, y el Inicio no lo cuenta como cobro',
    siembra: v => cuenta(v, { subtotal: 65, pagos: [{ amount: 65, type: null }] }),
    esperado: { grossSales: 65 },
  },
  {
    nombre: 'abono de un encargo que todavía se debe: su dinero sí, la venta no',
    siembra: v => encargo(v, { total: 1000, abonos: [{ importe: 300, propina: 5, cuando: v.a(6) }] }),
    esperado: { transactions: 1, salesCount: 0, charged: 300, salesAmount: 0 },
  },
  {
    nombre: 'encargo con abono de ayer que se liquida hoy: una venta entera, y sólo el saldo de dinero',
    siembra: v =>
      encargo(v, {
        total: 1000,
        abonos: [
          { importe: 300, cuando: v.a(-20) },
          { importe: 700, cuando: v.a(6) },
        ],
        pagadaEn: v.a(6),
      }),
    esperado: { grossSales: 1000, transactions: 1, charged: 700, salesAmount: 1000 },
  },
  {
    nombre: 'encargo con dos abonos y el saldo hoy: tres cobros y una venta',
    siembra: v => encargo(v, { total: 900, abonos: [5, 6, 7].map(n => ({ importe: 300, cuando: v.a(n) })), pagadaEn: v.a(7) }),
    esperado: { grossSales: 900, transactions: 3, salesCount: 1, charged: 900 },
  },
  {
    nombre: 'encargo al que hoy se le perdona lo que faltaba: es venta sin ningún cobro',
    siembra: v => encargo(v, { total: 400, abonos: [{ importe: 400, cuando: v.a(-20) }], pagadaEn: v.a(9) }),
    esperado: { grossSales: 400, salesCount: 1, salesAmount: 400 },
  },
  {
    nombre: 'encargo con «Adicional»: dos ventas',
    siembra: v =>
      encargo(
        v,
        { total: 1000, abonos: [{ importe: 1000, cuando: v.a(6) }], pagadaEn: v.a(6) },
        { total: 50, abonos: [{ importe: 50, cuando: v.a(8) }], pagadaEn: v.a(8) },
      ),
    esperado: { grossSales: 1050, transactions: 2, charged: 1050 },
  },
  {
    nombre: 'orillas del día: 3:59:59 es de ayer, 4:00:00 y 3:59:59.999 son de hoy',
    siembra: async v => {
      const venta = (subtotal: number, at: Date) => cuenta(v, { subtotal, at, pagos: [{ amount: subtotal }] })
      await venta(1000, new Date(v.desde.getTime() - 1000))
      await venta(1, v.desde)
      await venta(2, v.hasta)
      await venta(2000, new Date(v.hasta.getTime() + 1))
    },
    esperado: { grossSales: 3, transactions: 2, charged: 3 },
  },
]

const enCentavos = (i: Partial<Record<keyof Importes, number | null>>) => ({
  grossSales: cents(i.grossSales ?? 0)!,
  discounts: cents(i.discounts ?? 0)!,
  refunds: cents(i.refunds ?? 0)!,
  netSales: cents(i.netSales ?? 0)!,
  unpaid: cents(i.unpaid ?? 0)!,
  transactions: i.transactions ?? 0,
  salesCount: i.salesCount ?? 0,
  charged: cents(i.charged ?? 0)!,
  salesAmount: cents(i.salesAmount ?? 0)!,
})
const conNeta = (e: Caso['esperado']) => {
  const c = enCentavos({ ...e, salesCount: e.salesCount ?? e.transactions, salesAmount: e.salesAmount ?? e.charged })
  return { ...c, netSales: c.grossSales - c.discounts - c.refunds }
}

const lee = async (v: Sucursal, desde = v.desde, hasta = v.hasta, cubeta: 'hour' | 'day' | 'month' = 'hour') =>
  (await ventasPorSucursal([v.id, otra[v.zona].id], v.zona, desde, hasta, cubeta)).filter(f => f.venueId === v.id)

/** Lo que enseñan HOY el Inicio y el Resumen de esa sucursal en el rango. */
async function deHoy(v: Sucursal, desde = v.desde, hasta = v.hasta) {
  const [fromDate, toDate] = [desde.toISOString(), hasta.toISOString()]
  const { ventas } = await getVentasDelInicio(v.id, { fromDate, toDate })
  const { summary } = await getSalesSummary(v.id, { startDate: fromDate, endDate: toDate, timezone: v.zona })
  const inicio = await getBasicMetricsData(v.id, { fromDate, toDate, responseMode: 'aggregated-v1' }, { diaDeNegocio: true })
  return enCentavos({
    ...ventas!,
    unpaid: summary.unpaidSales,
    transactions: inicio.summary.totalTransactions,
    salesCount: inicio.summary.salesCount,
    charged: inicio.summary.totalAmount,
    salesAmount: inicio.summary.salesAmount,
  })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  for (const zona of ZONAS) {
    otra[zona] = await venue(zona)
    await cuenta(otra[zona], { subtotal: 777.77, pagos: [{ amount: 777.77 }, { amount: -7.77, type: 'REFUND' }] })
  }
})

afterAll(async () => {
  if (!orgId) return
  const deEstas = { venueId: { in: venues } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.orderPromotion.deleteMany({ where: { order: deEstas } })
  await prisma.orderItem.deleteMany({ where: { order: deEstas } })
  await prisma.giftCard.deleteMany({ where: { id: { in: giftCards } } })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.workOrder.deleteMany({ where: deEstas })
  await prisma.customer.deleteMany({ where: deEstas })
  await prisma.promotion.deleteMany({ where: deEstas })
  await prisma.venueTenderType.deleteMany({ where: deEstas })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})
// Aparte: se desconecta aunque la preparación o la limpieza fallen.
afterAll(() => prisma.$disconnect())

describe.each(ZONAS)('%s · iguales al centavo que el Inicio y el Resumen', zona => {
  it.each(CASOS.map(c => [c.nombre, c] as const))('%s', async (_nombre, caso) => {
    const v = await venue(zona)
    await caso.siembra(v)
    const hoy = await deHoy(v)
    expect(hoy).toEqual(conNeta(caso.esperado))
    expect(enCentavos(sumarFilas(await lee(v)))).toEqual(hoy)
  })

  it('todos los casos juntos en una sucursal', async () => {
    const v = await venue(zona)
    for (const caso of CASOS) await caso.siembra(v)
    const hoy = await deHoy(v)
    const suma = CASOS.map(c => conNeta(c.esperado)).reduce((a, b) => {
      for (const k of Object.keys(a) as Array<keyof typeof a>) a[k] += b[k]
      return a
    })
    expect(hoy).toEqual(suma)
    expect(enCentavos(sumarFilas(await lee(v)))).toEqual(hoy)
  })

  it('hora, día y mes suman lo mismo, y la madrugada es del día (y del mes) anterior', async () => {
    const v = await venue(zona)
    const venta = (subtotal: number, at: Date) => cuenta(v, { subtotal, at, pagos: [{ amount: subtotal }] })
    const julio = inicioDelDiaDeNegocio('2025-07-01', zona)
    await venta(100, v.a(6)) // 10-jun, 10:00
    await venta(50, v.a(21.5)) // 11-jun, 1:30 ⇒ día 10
    // Sin internet: hecha el 10 a las 10:30, llegó el 11 a las 6:00.
    await cuenta(v, { subtotal: 7, at: v.a(26), clientAt: v.a(6.5), pagos: [{ amount: 7 }] })
    await venta(25, v.a(24)) // 11-jun, 4:00
    await venta(10, new Date(julio.getTime() - 1)) // 1-jul, 3:59:59.999 ⇒ 30-jun
    await venta(5.5, julio)
    const hasta = finDelDiaDeNegocio('2025-07-01', zona)
    const hoy = await deHoy(v, v.desde, hasta)
    const barras = {
      hour: { '01': 50, '03': 10, '04': 30.5, '10': 107 },
      day: { '2025-06-10': 157, '2025-06-11': 25, '2025-06-30': 10, '2025-07-01': 5.5 },
      month: { '2025-06': 192, '2025-07': 5.5 },
    }
    for (const cubeta of ['hour', 'day', 'month'] as const) {
      const filas = await lee(v, v.desde, hasta, cubeta)
      expect(Object.fromEntries(filas.map(f => [f.cubeta, f.grossSales]))).toEqual(barras[cubeta])
      expect(Object.fromEntries(filas.map(f => [f.cubeta, f.charged]))).toEqual(barras[cubeta])
      expect(enCentavos(sumarFilas(filas))).toEqual(hoy)
    }
  })

  it('un reembolso y una cuenta abierta de la madrugada del cambio de mes son del último día del mes anterior', async () => {
    const v = await venue(zona)
    const julio = inicioDelDiaDeNegocio('2025-07-01', zona)
    const a = (n: number) => new Date(julio.getTime() + n * HORA) // −2.5 ⇒ 1-jul, 1:30, todavía 30-jun
    const conReembolso = (at: Date, reembolso: number, reembolsado: Date) =>
      cuenta(v, { subtotal: 100, at, pagos: [{ amount: 100 }, { amount: -reembolso, type: 'REFUND', at: reembolsado }] })
    const abierta = (subtotal: number, at: Date) => cuenta(v, { subtotal, at, status: 'CONFIRMED', paymentStatus: 'PENDING' })
    await conReembolso(a(-10), 20, a(-2.5))
    await abierta(70, a(-2))
    await conReembolso(a(6), 5, a(7))
    await abierta(9, a(8))
    const hasta = finDelDiaDeNegocio('2025-07-01', zona)
    const hoy = await deHoy(v, v.desde, hasta)
    const [junio, primeroDeJulio] = [
      { grossSales: 100, refunds: 20, netSales: 80, unpaid: 70 },
      { grossSales: 100, refunds: 5, netSales: 95, unpaid: 9 },
    ]
    const barras = {
      day: { '2025-06-30': junio, '2025-07-01': primeroDeJulio },
      month: { '2025-06': junio, '2025-07': primeroDeJulio },
    }
    for (const cubeta of ['day', 'month'] as const) {
      const filas = await lee(v, v.desde, hasta, cubeta)
      const porBarra = filas.map(({ cubeta: c, grossSales, refunds, netSales, unpaid }) => [c, { grossSales, refunds, netSales, unpaid }])
      expect(Object.fromEntries(porBarra)).toEqual(barras[cubeta])
      expect(enCentavos(sumarFilas(filas))).toEqual(hoy)
    }
  })

  it('la venta de un encargo es de la barra en que quedó pagado, aunque su dinero sea de otra', async () => {
    const v = await venue(zona)
    const en = (dia: string) => new Date(inicioDelDiaDeNegocio(dia, zona).getTime() + 6 * HORA)
    // Un abono de enero y otro de febrero: en febrero se perdona el resto.
    await encargo(v, {
      total: 500,
      abonos: [
        { importe: 300, cuando: en('2026-01-26') },
        { importe: 200, cuando: en('2026-02-02') },
      ],
      pagadaEn: en('2026-02-06'),
    })
    const enero = [inicioDelDiaDeNegocio('2026-01-01', zona), finDelDiaDeNegocio('2026-01-31', zona)] as const
    const febrero = [inicioDelDiaDeNegocio('2026-02-01', zona), finDelDiaDeNegocio('2026-02-28', zona)] as const
    const deEnero = { ...enCentavos({ charged: 300, transactions: 1 }) }
    const deFebrero = { ...enCentavos({ charged: 200, transactions: 1, salesCount: 1, grossSales: 500, netSales: 500, salesAmount: 500 }) }
    const juntos = enCentavos({ charged: 500, transactions: 2, salesCount: 1, grossSales: 500, netSales: 500, salesAmount: 500 })
    for (const [[desde, hasta], esperado] of [
      [enero, deEnero],
      [febrero, deFebrero],
      [[enero[0], febrero[1]], juntos],
    ] as const) {
      expect(await deHoy(v, desde, hasta)).toEqual(esperado)
      for (const cubeta of ['hour', 'day', 'month'] as const)
        expect(enCentavos(sumarFilas(await lee(v, desde, hasta, cubeta)))).toEqual(esperado)
    }
    const porDia = await lee(v, enero[0], febrero[1], 'day')
    expect(Object.fromEntries(porDia.map(f => [f.cubeta, [f.charged, f.salesCount]]))).toEqual({
      '2026-01-26': [300, 0],
      '2026-02-02': [200, 0],
      '2026-02-06': [0, 1],
    })
  })

  it('una hora con sólo un reembolso da netSales negativa y el total sigue siendo la suma', async () => {
    const v = await venue(zona)
    await cuenta(v, { subtotal: 100, pagos: [{ amount: 100 }, { amount: -30.25, type: 'REFUND', at: v.a(11) }] })
    const filas = await lee(v)
    expect(Object.fromEntries(filas.map(f => [f.cubeta, f.netSales]))).toEqual({ '10': 100, '15': -30.25 })
    expect(enCentavos(sumarFilas(filas))).toEqual(await deHoy(v))
  })
})

it('dos sucursales en la misma lectura no se mezclan', async () => {
  const [zona] = ZONAS
  const v = await venue(zona)
  await cuenta(v, { subtotal: 12, pagos: [{ amount: 12 }] })
  const filas = await ventasPorSucursal([v.id, otra[zona].id], zona, v.desde, v.hasta, 'day')
  const base = { cubeta: DIA, discounts: 0, unpaid: 0, transactions: 1, salesCount: 1 }
  expect(filas).toHaveLength(2)
  expect(filas).toEqual(
    expect.arrayContaining([
      { ...base, venueId: v.id, grossSales: 12, refunds: 0, netSales: 12, charged: 12, salesAmount: 12 },
      { ...base, venueId: otra[zona].id, grossSales: 777.77, refunds: 7.77, netSales: 770, charged: 777.77, salesAmount: 777.77 },
    ]),
  )
})

it('sin sucursales no consulta y devuelve vacío', async () => {
  const espia = jest.spyOn(prisma, '$queryRawUnsafe')
  try {
    expect(await ventasPorSucursal([], 'America/Cancun', new Date(), new Date(), 'day')).toEqual([])
    expect(await ultimaVentaPorSucursal([])).toEqual(new Map())
    expect(espia).not.toHaveBeenCalled()
    await ultimaVentaPorSucursal([otra['America/Cancun'].id])
    expect(espia).toHaveBeenCalledTimes(1)
  } finally {
    espia.mockRestore()
  }
})

describe('ultimaVentaPorSucursal', () => {
  it('da la hora en que se hizo el último cobro, aunque después haya llegado uno más viejo hecho sin internet', async () => {
    const v = await venue('America/Cancun')
    const sinCobros = await venue('America/Cancun')
    await cuenta(v, { subtotal: 10, at: v.a(8), pagos: [{ amount: 10 }] })
    await cuenta(v, { subtotal: 10, at: v.a(20), clientAt: v.a(2), pagos: [{ amount: 10 }] })
    // Ni una devolución ni un cobro que no terminó son una venta.
    await cuenta(v, {
      subtotal: 10,
      at: v.a(9),
      pagos: [
        { amount: -10, type: 'REFUND', at: v.a(22) },
        { amount: 10, status: 'FAILED' },
      ],
    })
    const vecina = otra['America/Cancun']
    expect(await ultimaVentaPorSucursal([v.id, sinCobros.id, vecina.id])).toEqual(
      new Map([
        [v.id, v.a(8)],
        [vecina.id, vecina.a(6)],
      ]),
    )
  })

  it('un cobro viejo sin tipo también es una venta, y vale su hora del aparato', async () => {
    const v = await venue('America/Tijuana')
    await cuenta(v, { subtotal: 10, at: v.a(30), clientAt: v.a(10), pagos: [{ amount: 10, type: null }] })
    expect(await ultimaVentaPorSucursal([v.id])).toEqual(new Map([[v.id, v.a(10)]]))
  })
})
