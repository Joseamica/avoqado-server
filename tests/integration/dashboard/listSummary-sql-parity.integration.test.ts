/**
 * Integration (REAL PostgreSQL): el resumen SQL de /payments y /orders dice EXACTAMENTE
 * lo mismo que el `where` de Prisma del listado.
 *
 * 2026-09-01 (incidente del query-guard): el dashboard bajaba 10,000 filas para contar
 * pestañas y sumar tarjetas. Ahora el servidor agrega con `GROUP BY`, y su `WHERE` es un
 * ESPEJO escrito a mano de `buildPaymentsWhereClause` / `buildOrdersWhereClause` — Prisma
 * no puede expresar `amount + tipAmount` entre dos valores, así que el resumen no puede
 * reusar el objeto `where` tal cual. Este archivo es lo que vuelve seguro ese espejo:
 *
 *  1. PARIDAD: para una matriz de filtros, `prisma.count({ where })` === `summary.total`.
 *     Un predicado que diverja (ILIKE contra contains, un IN contra un igual, el bind de
 *     fecha, la búsqueda por nombre del mesero…) sale aquí.
 *  2. BORDES: hay un pago exactamente en `from` y otro exactamente en `to` (±1 ms fuera),
 *     que es lo único que fija el `>=`/`<=` y el corrimiento de 6 h de un bind pelón.
 *  3. DOMINIO: los grupos y las sumas se comprueban contra números sembrados a mano
 *     (un golden viejo-contra-nuevo no ve un defecto presente en los dos).
 *  4. CLIENTE: los filtros que antes aplicaba el navegador (subtotal/propina/total,
 *     internacional, marca) se comprueban contra una réplica en Node de esa lógica.
 *
 * Run with:
 *   export TEST_DATABASE_URL='postgresql://…/av-db-25-test'
 *   npx jest --selectProjects integration --testPathPattern listSummary-sql-parity
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  buildPaymentsWhereClause,
  conAparatosResueltos,
  countPaymentsForExport,
  fetchPaymentsForExport,
  getPaymentsData,
  PaymentFilters,
  SIN_APARATO,
} from '@/services/dashboard/payment.dashboard.service'
import { cobros, COBROS_COLUMNAS } from '@/services/exports/exportadores/cobros.exportador'
import { ordenes } from '@/services/exports/exportadores/ordenes.exportador'
import { registerPaymentTools } from '@/mcp/tools/payments'
import type { McpScope } from '@/mcp/scope'
import { findPaymentsByAmount } from '@/services/dashboard/paymentByAmount.dashboard.service'
import { buildOrdersWhereClause, fetchOrdersForExport, getOrders, OrderFilters } from '@/services/dashboard/order.dashboard.service'
import {
  getPaymentsSummary,
  getPaymentFilterOptions,
  PaymentClientFilters,
  paymentRowPassesClientFilters,
  paymentsSqlScope,
} from '@/services/dashboard/paymentSummary.dashboard.service'
import {
  getOrdersSummary,
  getOrderFilterOptions,
  OrderClientFilters,
  ordersSqlScope,
} from '@/services/dashboard/orderSummary.dashboard.service'
import { passesAmountFilter } from '@/services/dashboard/listSummary.shared'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

const suffix = `ls-${Date.now()}`
const round2 = (n: number): number => Math.round(n * 100) / 100

const FROM = new Date('2025-05-10T06:00:00.000Z')
const TO = new Date('2025-05-12T05:59:59.999Z')
const INSIDE = new Date('2025-05-11T18:00:00.000Z')
const FROM_MINUS_1MS = new Date(FROM.getTime() - 1)
const TO_PLUS_1MS = new Date(TO.getTime() + 1)

let orgId: string
let venueId: string
let otherVenueId: string
let ana: string
let bruno: string
let merchantA: string
let merchantB: string
let mesa: string
let providerId: string
// Filtro «Aparato» (30-nov): una TPV, un POS (por su uid) y una TPV ya trasladada al OTRO venue.
let tpv1: string
let pos1: string
let trasladada: string
const UID_POS = `uid-pos-${suffix}`
const UID_HUERFANO = `uid-borrado-${suffix}` // un POS que ya no tiene su Terminal en este venue

const paymentIds: string[] = []
const pagoDe: Record<string, string> = {}
const orderIds: string[] = []
const ordenDe: Record<string, string> = {}
let unida: string

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `ListSummary Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgId = org.id
  const venue = await prisma.venue.create({
    data: { organizationId: orgId, name: `ls-${suffix}`, slug: `ls-${suffix}`, timezone: 'America/Mexico_City' },
    select: { id: true },
  })
  venueId = venue.id
  const other = await prisma.venue.create({
    data: { organizationId: orgId, name: `ls-other-${suffix}`, slug: `ls-other-${suffix}`, timezone: 'America/Mexico_City' },
    select: { id: true },
  })
  otherVenueId = other.id

  ana = (
    await prisma.staff.create({ data: { email: `ana-${suffix}@example.test`, firstName: 'Ana', lastName: 'López' }, select: { id: true } })
  ).id
  bruno = (
    await prisma.staff.create({
      data: { email: `bruno-${suffix}@example.test`, firstName: 'Bruno', lastName: 'Martínez' },
      select: { id: true },
    })
  ).id

  const provider = await prisma.paymentProvider.create({
    data: { code: `LS_${suffix}`, name: 'Proveedor LS', type: 'PAYMENT_PROCESSOR' },
    select: { id: true },
  })
  providerId = provider.id
  merchantA = (
    await prisma.merchantAccount.create({
      data: { providerId, externalMerchantId: `ma-a-${suffix}`, displayName: 'Cuenta A', credentialsEncrypted: {} },
      select: { id: true },
    })
  ).id
  merchantB = (
    await prisma.merchantAccount.create({
      data: { providerId, externalMerchantId: `ma-b-${suffix}`, displayName: null, credentialsEncrypted: {} },
      select: { id: true },
    })
  ).id
  tpv1 = (await prisma.terminal.create({ data: { venueId, name: 'TPV 1', type: 'TPV_ANDROID' }, select: { id: true } })).id
  pos1 = (
    await prisma.terminal.create({ data: { venueId, name: 'Caja POS', type: 'POS_ANDROID', deviceUid: UID_POS }, select: { id: true } })
  ).id
  // Trasladada al otro venue, que además tiene un aparato con el MISMO uid que el POS de aquí (no debe mezclarse).
  trasladada = (
    await prisma.terminal.create({
      data: { venueId: otherVenueId, name: 'Terminal de allá', type: 'TPV_ANDROID', deviceUid: UID_POS },
      select: { id: true },
    })
  ).id
  mesa = (await prisma.table.create({ data: { venueId, number: '7', capacity: 4, qrCode: `qr7-${suffix}` }, select: { id: true } })).id

  const cliente = await prisma.customer.create({
    data: { venueId, firstName: 'Carla', lastName: 'Ortiz', phone: `55-${suffix.slice(-6)}` },
    select: { id: true },
  })

  // ── Órdenes (cada una con su pago) ────────────────────────────────────────
  type Seed = {
    key: string
    at: Date
    order: {
      status: string
      type?: string
      total: number
      tip: number
      number: string
      table?: boolean
      servedBy?: string
      withCustomer?: boolean
    }
    payment?: {
      status: string
      type?: string
      method: string
      source?: string
      amount: number
      tip: number
      merchant?: string
      staff?: string
      brand?: string | null
      processorData?: unknown
      maskedPan?: string
      ref?: string
      auth?: string
      terminal?: () => string
      uid?: string
    }
    venue?: string
  }
  const seeds: Seed[] = [
    // borde exacto: entra (>= from)
    {
      key: 'from',
      at: FROM,
      order: { status: 'COMPLETED', total: 1, tip: 0, number: `B-FROM-${suffix}` },
      payment: { status: 'COMPLETED', method: 'CASH', amount: 1, tip: 0, staff: ana },
    },
    // borde exacto: entra (<= to)
    {
      key: 'to',
      at: TO,
      order: { status: 'COMPLETED', total: 2, tip: 0, number: `B-TO-${suffix}` },
      payment: { status: 'COMPLETED', method: 'CASH', amount: 2, tip: 0, staff: ana },
    },
    // 1 ms fuera por cada lado: NO entran
    {
      key: 'from-1',
      at: FROM_MINUS_1MS,
      order: { status: 'COMPLETED', total: 4, tip: 0, number: `B-OUT1-${suffix}` },
      payment: { status: 'COMPLETED', method: 'CASH', amount: 4, tip: 0, staff: ana },
    },
    {
      key: 'to+1',
      at: TO_PLUS_1MS,
      order: { status: 'COMPLETED', total: 8, tip: 0, number: `B-OUT2-${suffix}` },
      payment: { status: 'COMPLETED', method: 'CASH', amount: 8, tip: 0, staff: ana },
    },
    // completados con tarjeta, marcas y banderas de internacional en las 3 formas
    {
      key: 'visa-intl-bool',
      at: INSIDE,
      order: {
        status: 'COMPLETED',
        type: 'DINE_IN',
        total: 150,
        tip: 15,
        number: `ORD-150-${suffix}`,
        table: true,
        servedBy: ana,
        withCustomer: true,
      },
      payment: {
        status: 'COMPLETED',
        method: 'CREDIT_CARD',
        source: 'TPV',
        amount: 150,
        tip: 15,
        merchant: merchantA,
        staff: ana,
        brand: 'VISA',
        processorData: { isInternational: true },
        maskedPan: `411111******4242`,
        ref: 'REF-777',
        auth: 'AUTH-1',
        terminal: () => tpv1,
      },
    },
    {
      key: 'mc-intl-string',
      at: INSIDE,
      order: { status: 'COMPLETED', type: 'TAKEOUT', total: 300, tip: 30, number: `ORD-300-${suffix}`, servedBy: bruno },
      payment: {
        status: 'COMPLETED',
        method: 'DEBIT_CARD',
        source: 'TPV',
        amount: 300,
        tip: 30,
        merchant: merchantB,
        staff: bruno,
        brand: 'MASTERCARD',
        processorData: { isInternational: 'true' },
        maskedPan: `555555******5555`,
        terminal: () => trasladada,
      },
    },
    {
      key: 'amex-fallback-brand',
      at: INSIDE,
      order: { status: 'COMPLETED', type: 'DINE_IN', total: 99.99, tip: 0, number: `ORD-99-${suffix}`, servedBy: ana },
      // sin cardBrand en la columna: el cliente cae a processorData.cardBrand (y lo pone en mayúsculas)
      payment: {
        status: 'COMPLETED',
        method: 'CREDIT_CARD',
        source: 'QR',
        amount: 99.99,
        tip: 0,
        merchant: merchantA,
        staff: ana,
        brand: null,
        processorData: { cardBrand: 'american_express', isInternational: false },
        // trae las DOS marcas: manda la TPV (no debe caer también en el POS)
        terminal: () => tpv1,
        uid: UID_POS,
      },
    },
    // efectivo sin marca, sin processorData
    {
      key: 'cash',
      at: INSIDE,
      order: { status: 'COMPLETED', type: 'DINE_IN', total: 100.5, tip: 10.25, number: `ORD-100-${suffix}`, table: true, servedBy: ana },
      payment: { status: 'COMPLETED', method: 'CASH', source: 'POS', amount: 100.5, tip: 10.25, staff: ana, uid: UID_POS },
    },
    // reembolso moderno: COMPLETED + type REFUND, monto negativo
    {
      key: 'refund-modern',
      at: INSIDE,
      order: { status: 'COMPLETED', total: 50, tip: 0, number: `ORD-R1-${suffix}` },
      payment: { status: 'COMPLETED', type: 'REFUND', method: 'CASH', source: 'POS', amount: -50, tip: 0, staff: bruno, uid: UID_HUERFANO },
    },
    // reembolso legacy: status REFUNDED
    {
      key: 'refund-legacy',
      at: INSIDE,
      order: { status: 'COMPLETED', total: 70, tip: 0, number: `ORD-R2-${suffix}` },
      payment: {
        status: 'REFUNDED',
        method: 'CREDIT_CARD',
        source: 'TPV',
        amount: 70,
        tip: 0,
        merchant: merchantA,
        staff: ana,
        brand: 'VISA',
      },
    },
    // PROCESSING (cuenta en «pendientes»), FAILED (cuenta en «todos», en ninguna pestaña), PENDING (el listado lo excluye)
    {
      key: 'processing',
      at: INSIDE,
      order: { status: 'CONFIRMED', total: 20, tip: 0, number: `ORD-P-${suffix}` },
      payment: { status: 'PROCESSING', method: 'CREDIT_CARD', amount: 20, tip: 0, staff: bruno },
    },
    {
      key: 'failed',
      at: INSIDE,
      order: { status: 'CONFIRMED', total: 30, tip: 0, number: `ORD-F-${suffix}` },
      payment: { status: 'FAILED', method: 'CREDIT_CARD', amount: 30, tip: 0, staff: bruno },
    },
    {
      key: 'pending',
      at: INSIDE,
      order: { status: 'PENDING', total: 40, tip: 0, number: `ORD-PEND-${suffix}` },
      payment: { status: 'PENDING', method: 'CREDIT_CARD', amount: 40, tip: 0 },
    },
    // órdenes en estados que el listado excluye por default, y una FAST
    { key: 'cancelled', at: INSIDE, order: { status: 'CANCELLED', total: 60, tip: 0, number: `ORD-C-${suffix}` } },
    { key: 'deleted', at: INSIDE, order: { status: 'DELETED', total: 61, tip: 0, number: `ORD-D-${suffix}` } },
    { key: 'fast', at: INSIDE, order: { status: 'COMPLETED', type: 'TAKEOUT', total: 25, tip: 2, number: `FAST-${suffix}` } },
    {
      key: 'ready',
      at: INSIDE,
      order: { status: 'READY', type: 'DELIVERY', total: 80, tip: 8, number: `ORD-RD-${suffix}`, servedBy: bruno },
    },
    // otro venue: NUNCA cuenta
    {
      key: 'other-venue',
      at: INSIDE,
      venue: 'other',
      order: { status: 'COMPLETED', total: 999, tip: 99, number: `ORD-OTHER-${suffix}` },
      payment: { status: 'COMPLETED', method: 'CASH', amount: 999, tip: 99, staff: ana },
    },
  ]

  for (const s of seeds) {
    const vid = s.venue === 'other' ? otherVenueId : venueId
    const order = await prisma.order.create({
      data: {
        venueId: vid,
        orderNumber: s.order.number,
        type: (s.order.type ?? 'DINE_IN') as any,
        status: s.order.status as any,
        createdAt: s.at,
        subtotal: s.order.total,
        taxAmount: 0,
        tipAmount: s.order.tip,
        total: s.order.total,
        tableId: s.order.table ? mesa : undefined,
        servedById: s.order.servedBy,
        ...(s.order.withCustomer ? { orderCustomers: { create: [{ customerId: cliente.id }] } } : {}),
      },
      select: { id: true },
    })
    orderIds.push(order.id)
    ordenDe[s.key] = order.id
    if (s.payment) {
      const p = s.payment
      const pay = await prisma.payment.create({
        data: {
          venueId: vid,
          orderId: order.id,
          createdAt: s.at,
          status: p.status as any,
          type: (p.type ?? 'REGULAR') as any,
          method: p.method as any,
          source: (p.source ?? 'OTHER') as any,
          amount: p.amount,
          tipAmount: p.tip,
          feePercentage: 0,
          feeAmount: 0,
          netAmount: p.amount,
          merchantAccountId: p.merchant,
          processedById: p.staff,
          cardBrand: (p.brand ?? undefined) as any,
          processorData: p.processorData as any,
          maskedPan: p.maskedPan,
          referenceNumber: p.ref,
          authorizationNumber: p.auth,
          terminalId: p.terminal?.(),
          createdByDeviceUid: p.uid ?? null,
        },
        select: { id: true },
      })
      paymentIds.push(pay.id)
      pagoDe[s.key] = pay.id
    }
  }

  // hz:e9a77248:D5: una cuenta UNIDA a la READY (cancelada en $0, con su marca de unión, como la deja `mergeOrdersInTransaction`).
  // No es una cancelación: junto a la cancelada de verdad (ORD-C), «Cancelados» debe contar 1.
  unida = (
    await prisma.order.create({
      data: {
        venueId,
        orderNumber: `ORD-U-${suffix}`,
        type: 'DINE_IN',
        status: 'CANCELLED',
        createdAt: INSIDE,
        subtotal: 0,
        taxAmount: 0,
        tipAmount: 0,
        total: 0,
        specialRequests: `Fusionada en ORD-RD-${suffix}`,
        mergedIntoOrderId: ordenDe.ready,
      },
      select: { id: true },
    })
  ).id
  orderIds.push(unida)
})

afterAll(async () => {
  await prisma.payment.deleteMany({ where: { id: { in: paymentIds } } })
  await prisma.orderCustomer.deleteMany({ where: { orderId: { in: orderIds } } })
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } })
  await prisma.customer.deleteMany({ where: { venueId: { in: [venueId, otherVenueId] } } })
  await prisma.table.deleteMany({ where: { venueId: { in: [venueId, otherVenueId] } } })
  await prisma.merchantAccount.deleteMany({ where: { id: { in: [merchantA, merchantB] } } })
  await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
  await prisma.terminal.deleteMany({ where: { id: { in: [tpv1, pos1, trasladada] } } })
  await prisma.staff.deleteMany({ where: { id: { in: [ana, bruno] } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otherVenueId] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

const RANGE = { startDate: FROM.toISOString(), endDate: TO.toISOString() }

// ─── 1. Paridad: el espejo SQL cuenta lo mismo que el where de Prisma ─────────
describe('paridad pagos: summary.total === prisma.payment.count({ where: buildPaymentsWhereClause })', () => {
  const matriz: Array<[string, PaymentFilters]> = [
    ['sin filtros', {}],
    ['rango', RANGE],
    ['rango + efectivo', { ...RANGE, methods: ['CASH'] as any }],
    ['rango + tarjetas', { ...RANGE, methods: ['CREDIT_CARD', 'DEBIT_CARD'] as any }],
    ['método de UN valor (legacy)', { ...RANGE, method: 'CREDIT_CARD' as any }],
    ['sources TPV+POS', { ...RANGE, sources: ['TPV', 'POS'] }],
    ['source de UN valor', { ...RANGE, source: 'QR' }],
    ['merchant A', { ...RANGE, merchantAccountIds: [] as string[] }], // se completa abajo
    ['staff Ana', { ...RANGE, staffIds: [] as string[] }],
    ['staff de UN valor', { ...RANGE, staffId: '' }],
    ['búsqueda por nombre (ana)', { ...RANGE, search: 'ana' }],
    ['búsqueda por apellido con acento (lópez)', { ...RANGE, search: 'LÓPEZ' }],
    ['búsqueda numérica 150', { ...RANGE, search: '150' }],
    ['búsqueda numérica 15 (casa propina 15)', { ...RANGE, search: '15' }],
    ['búsqueda numérica con centavos 99.9 (amount en [99.9, 100.9))', { ...RANGE, search: '99.9' }],
    ['búsqueda numérica exacta 99.99', { ...RANGE, search: '99.99' }],
    ['búsqueda numérica 0.5 (no casa 0.25 ni 1)', { ...RANGE, search: '0.5' }],
    ['búsqueda numérica 100.5', { ...RANGE, search: '100.5' }],
    ['búsqueda por últimos 4 (4242)', { ...RANGE, search: '4242' }],
    ['búsqueda por referencia', { ...RANGE, search: 'ref-7' }],
    ['búsqueda por autorización', { ...RANGE, search: 'auth' }],
    ['búsqueda con espacios', { ...RANGE, search: '  bruno  ' }],
    ['búsqueda con comodín de SQL (%)', { ...RANGE, search: '%' }],
    ['búsqueda con guión bajo (_)', { ...RANGE, search: 'REF_7' }],
    ['búsqueda sin resultados', { ...RANGE, search: 'zzz-nadie' }],
    ['todo junto', { ...RANGE, methods: ['CREDIT_CARD'] as any, sources: ['TPV'], search: 'a' }],
    ['sólo startDate', { startDate: FROM.toISOString() }],
    ['sólo endDate', { endDate: TO.toISOString() }],
  ]

  it.each(matriz)('%s', async (_nombre, base) => {
    const filters: PaymentFilters = { ...base }
    if ('merchantAccountIds' in filters) filters.merchantAccountIds = [merchantA]
    if ('staffIds' in filters) filters.staffIds = [ana]
    if ('staffId' in filters) filters.staffId = bruno

    const esperado = await prisma.payment.count({ where: buildPaymentsWhereClause(venueId, filters) })
    const summary = await getPaymentsSummary(venueId, filters)
    expect(summary.total).toBe(esperado)
    // No sólo el CONTEO: el MISMO conjunto de filas. Un espejo que casa la fila A donde Prisma
    // casa la B daría el mismo total y seguiría mintiendo.
    const idsPrisma = (
      await prisma.payment.findMany({ where: buildPaymentsWhereClause(venueId, filters), select: { id: true }, take: 1000 })
    )
      .map(r => r.id)
      .sort()
    const idsSql = (
      await prisma.$queryRaw<Array<{ id: string }>>`SELECT p."id" FROM "Payment" p WHERE ${paymentsSqlScope(venueId, filters)}`
    )
      .map(r => r.id)
      .sort()
    expect(idsSql).toEqual(idsPrisma)
    // Sin filtros del cliente, los dos juegos de grupos son el mismo.
    expect(summary.filteredGroups).toEqual(summary.groups)
    expect(summary.filteredTotal).toBe(esperado)
  })

  it('merchant de UN valor (legacy) — paridad', async () => {
    const filters: PaymentFilters = { ...RANGE, merchantAccountId: merchantB }
    const esperado = await prisma.payment.count({ where: buildPaymentsWhereClause(venueId, filters) })
    expect((await getPaymentsSummary(venueId, filters)).total).toBe(esperado)
    expect(esperado).toBe(1)
  })
})

describe('paridad órdenes: summary.total === prisma.order.count({ where: buildOrdersWhereClause })', () => {
  const matriz: Array<[string, OrderFilters]> = [
    ['sin filtros (excluye PENDING/CANCELLED/DELETED)', {}],
    ['rango', RANGE],
    ['statuses CANCELLED (anula la exclusión)', { ...RANGE, statuses: ['CANCELLED'] }],
    ['statuses PENDING+DELETED', { ...RANGE, statuses: ['PENDING', 'DELETED'] }],
    ['types DINE_IN', { ...RANGE, types: ['DINE_IN'] }],
    ['types DELIVERY+TAKEOUT', { ...RANGE, types: ['DELIVERY', 'TAKEOUT'] }],
    ['types FAST («Venta sin productos»: prefijo del número, no un OrderType)', { ...RANGE, types: ['FAST'] }],
    ['types FAST + DINE_IN', { ...RANGE, types: ['FAST', 'DINE_IN'] }],
    ['types FAST + búsqueda (el OR de la búsqueda no se pisa)', { ...RANGE, types: ['FAST'], search: 'fast' }],
    ['types FAST + búsqueda sin resultados', { ...RANGE, types: ['FAST'], search: 'zzz-nadie' }],
    ['tableIds', { ...RANGE, tableIds: [] as string[] }],
    ['staffIds (servedBy)', { ...RANGE, staffIds: [] as string[] }],
    ['búsqueda FAST', { ...RANGE, search: 'fast' }],
    ['búsqueda por número de orden', { ...RANGE, search: 'ORD-300' }],
    ['búsqueda numérica 100 (total en [100,101))', { ...RANGE, search: '100' }],
    ['búsqueda numérica con centavos 99.9', { ...RANGE, search: '99.9' }],
    ['búsqueda numérica exacta 100.5', { ...RANGE, search: '100.5' }],
    ['búsqueda por cliente (carla)', { ...RANGE, search: 'carla' }],
    ['búsqueda por nombre completo (Carla Ortiz, D2)', { ...RANGE, search: 'Carla Ortiz' }],
    ['búsqueda por nombre completo al revés (ortiz carla)', { ...RANGE, search: '  ortiz   carla ' }],
    ['búsqueda por nombre completo sin resultados (carla nadie)', { ...RANGE, search: 'carla nadie' }],
    ['búsqueda por teléfono del cliente', { ...RANGE, search: suffix.slice(-6) }],
    ['búsqueda sin resultados', { ...RANGE, search: 'zzz-nadie' }],
    ['búsqueda con comodín (%)', { ...RANGE, search: '%' }],
    ['todo junto', { ...RANGE, types: ['DINE_IN'], staffIds: [] as string[], search: 'ord' }],
    ['importe > 100 (hz:0dc01bdd:D7)', { ...RANGE, total: { operator: 'gt', value: 100 } }],
    ['importe = 99.99 (decimal exacto)', { ...RANGE, total: { operator: 'eq', value: 99.99 } }],
    [
      'importe + propina + búsqueda por importe',
      { ...RANGE, total: { operator: 'lt', value: 200 }, tip: { operator: 'gt' }, search: '100' },
    ],
  ]

  it.each(matriz)('%s', async (_nombre, base) => {
    const filters: OrderFilters = { ...base }
    if ('tableIds' in filters) filters.tableIds = [mesa]
    if ('staffIds' in filters) filters.staffIds = [ana]

    const esperado = await prisma.order.count({ where: buildOrdersWhereClause(venueId, filters) })
    const summary = await getOrdersSummary(venueId, filters)
    expect(summary.total).toBe(esperado)
    const idsPrisma = (await prisma.order.findMany({ where: buildOrdersWhereClause(venueId, filters), select: { id: true }, take: 1000 }))
      .map(r => r.id)
      .sort()
    const idsSql = (await prisma.$queryRaw<Array<{ id: string }>>`SELECT o."id" FROM "Order" o WHERE ${ordersSqlScope(venueId, filters)}`)
      .map(r => r.id)
      .sort()
    expect(idsSql).toEqual(idsPrisma)
    expect(summary.filteredGroups).toEqual(summary.groups)
  })
})

// ─── hz:e9a77248:D5: una cuenta unida a otra no es una cancelación ────────────
describe('una cuenta unida a otra no es una cancelación (hz:e9a77248:D5)', () => {
  const CANCELADOS: OrderFilters = { ...RANGE, statuses: ['CANCELLED'] }

  it('«Cancelados»: el listado, su conteo, el resumen y el SQL cuentan sólo la cancelada de verdad', async () => {
    expect(await prisma.order.count({ where: buildOrdersWhereClause(venueId, CANCELADOS) })).toBe(1)
    const lista = await getOrders(venueId, 1, 10, CANCELADOS)
    expect(lista.meta.total).toBe(1)
    expect(lista.data.map((o: any) => o.orderNumber)).toEqual([`ORD-C-${suffix}`])
    const resumen = await getOrdersSummary(venueId, CANCELADOS)
    expect(resumen.total).toBe(1)
    expect(resumen.groups).toEqual([{ status: 'CANCELLED', count: 1, total: 60, tipAmount: 0 }])
    const idsSql = await prisma.$queryRaw<Array<{ id: string }>>`SELECT o."id" FROM "Order" o WHERE ${ordersSqlScope(venueId, CANCELADOS)}`
    expect(idsSql.map(r => r.id)).toEqual([ordenDe.cancelled])
  })

  it('la unida sigue en la base con su marca y su texto (las apps la siguen viendo)', async () => {
    const fila = await prisma.order.findUnique({
      where: { id: unida },
      select: { status: true, mergedIntoOrderId: true, specialRequests: true },
    })
    expect(fila).toEqual({ status: 'CANCELLED', mergedIntoOrderId: ordenDe.ready, specialRequests: `Fusionada en ORD-RD-${suffix}` })
  })

  it('si la unida revive con dinero (deja de estar cancelada), vuelve a verse: nunca se esconde una venta', async () => {
    await prisma.order.update({ where: { id: unida }, data: { status: 'COMPLETED' } })
    try {
      const filtros: OrderFilters = { ...RANGE, search: `ORD-U-${suffix}` }
      expect(await prisma.order.count({ where: buildOrdersWhereClause(venueId, filtros) })).toBe(1)
      expect((await getOrdersSummary(venueId, filtros)).total).toBe(1)
    } finally {
      await prisma.order.update({ where: { id: unida }, data: { status: 'CANCELLED' } })
    }
  })
})

// ─── C2 de la B (soporte por WhatsApp): «¿entró un cobro de $X?» lee el MISMO alcance que el listado ───
describe('findPaymentsByAmount: el alcance de buildPaymentsWhereClause, con el monto o el monto + propina exactos', () => {
  /** La réplica en Node: las filas del listado en ese rango (más recientes primero) cuyo importe, o importe + propina, es `amount`. */
  const replica = async (amount: Prisma.Decimal, windows: { from: Date; to: Date }[]) =>
    (
      await prisma.payment.findMany({
        where: buildPaymentsWhereClause(venueId, RANGE),
        select: { amount: true, tipAmount: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 1000,
      })
    ).filter(
      r =>
        windows.some(w => r.createdAt >= w.from && r.createdAt <= w.to) &&
        (r.amount.equals(amount) || r.amount.plus(r.tipAmount).equals(amount)),
    )
  const shape = (rows: { amount: Prisma.Decimal; tipAmount: Prisma.Decimal; createdAt: Date }[]) =>
    rows.map(r => [r.createdAt.toISOString(), r.amount.toFixed(2), r.tipAmount.toFixed(2)])

  // 1 y 2 en los bordes exactos; 4 y 8 a 1 ms fuera; 165 y 330 con propina; 40 PENDING; 999 y 1098 de otro venue; 70 REFUNDED; 30 FAILED
  it.each(['1', '2', '4', '8', '150', '165', '300', '330', '99.99', '100.5', '110.75', '70', '20', '30', '40', '999', '1098', '0.5'])(
    'findPaymentsByAmount: its total equals the rows of buildPaymentsWhereClause that match the amount or the amount plus tip (%s)',
    async raw => {
      const amount = new Prisma.Decimal(raw)
      const windows = [{ from: FROM, to: TO }]
      const expected = await replica(amount, windows)
      const found = await findPaymentsByAmount(venueId, { amount, windows, take: 50 })
      expect(found.total).toBe(expected.length)
      expect(shape(found.rows)).toEqual(shape(expected))
    },
  )

  it('two windows: only what falls inside one of them, and the take caps the rows but not the total', async () => {
    const windows = [
      { from: FROM, to: new Date(FROM.getTime() + 60_000) },
      { from: new Date(INSIDE.getTime() - 60_000), to: new Date(INSIDE.getTime() + 60_000) },
    ]
    for (const raw of ['1', '2', '150', '165']) {
      const amount = new Prisma.Decimal(raw)
      const expected = await replica(amount, windows)
      expect((await findPaymentsByAmount(venueId, { amount, windows, take: 50 })).total).toBe(expected.length)
    }
    // 1 (en FROM) entra; 2 (en TO) queda fuera de las dos ventanas
    expect((await findPaymentsByAmount(venueId, { amount: new Prisma.Decimal('1'), windows, take: 5 })).total).toBe(1)
    expect((await findPaymentsByAmount(venueId, { amount: new Prisma.Decimal('2'), windows, take: 5 })).total).toBe(0)
    const capped = await findPaymentsByAmount(venueId, { amount: new Prisma.Decimal('150'), windows: [{ from: FROM, to: TO }], take: 0 })
    expect([capped.total, capped.rows.length]).toEqual([1, 1]) // un take de 0 cae a 1: nunca una lista vacía con total
  })
})

// D2 (28-oct): «Carla Ortiz» no cabe entero ni en el nombre ni en el apellido; antes no encontraba nada.
describe('búsqueda por nombre completo del cliente (D2)', () => {
  it('«Carla Ortiz» y «ortiz carla» encuentran las mismas ventas que «carla»', async () => {
    const porNombre = await prisma.order.count({ where: buildOrdersWhereClause(venueId, { ...RANGE, search: 'carla' }) })
    expect(porNombre).toBeGreaterThan(0)
    for (const search of ['Carla Ortiz', 'ortiz carla']) {
      expect(await prisma.order.count({ where: buildOrdersWhereClause(venueId, { ...RANGE, search }) })).toBe(porNombre)
      expect((await getOrdersSummary(venueId, { ...RANGE, search })).total).toBe(porNombre)
    }
  })
})

// hz:77a5490e:D1: la mesa del POS guarda a su clienta en `Order.customerId`, sin fila en `OrderCustomer`.
describe('búsqueda por la clienta de la cabecera (mesa del POS)', () => {
  it('se encuentra por nombre, nombre completo y teléfono, igual en el listado y en su resumen, y la fila dice quién es', async () => {
    const telefono = `tel-${suffix.slice(-6)}` // sin empezar en número: «99-…» también casa por monto
    const dora = await prisma.customer.create({
      data: { venueId, firstName: 'Dorotea', lastName: 'Quiroz', phone: telefono },
      select: { id: true },
    })
    await prisma.order.update({ where: { id: ordenDe.cash }, data: { customerId: dora.id } })
    try {
      for (const search of ['dorotea', 'QUIROZ', 'Dorotea Quiroz', 'quiroz dorotea', telefono]) {
        const filtros: OrderFilters = { ...RANGE, search }
        const lista = await getOrders(venueId, 1, 10, filtros)
        expect({ search, ids: lista.data.map((o: any) => o.id), total: lista.meta.total }).toEqual({
          search,
          ids: [ordenDe.cash],
          total: 1,
        })
        expect((await getOrdersSummary(venueId, filtros)).total).toBe(1)
        expect((lista.data[0] as any).customer).toEqual({ id: dora.id, firstName: 'Dorotea', lastName: 'Quiroz' })
      }
      // Cada palabra en la MISMA persona: el nombre de una y el apellido de otra no encuentran nada.
      const cruzada: OrderFilters = { ...RANGE, search: 'Dorotea Ortiz' }
      expect((await getOrders(venueId, 1, 10, cruzada)).meta.total).toBe(0)
      expect((await getOrdersSummary(venueId, cruzada)).total).toBe(0)
    } finally {
      await prisma.order.update({ where: { id: ordenDe.cash }, data: { customerId: null } })
      await prisma.customer.delete({ where: { id: dora.id } })
    }
  })
})

// ─── 2. Bordes exactos del rango ───────────────────────────────────────────────
describe('bordes del rango (fija >= / <= y el bind utcTs)', () => {
  it('el pago de exactamente `from` y el de exactamente `to` entran; ±1 ms quedan fuera', async () => {
    const s = await getPaymentsSummary(venueId, { ...RANGE, methods: ['CASH'] as any, staffIds: [ana] })
    // from(1) + to(2) + cash(100.5) — los de ±1 ms (4 y 8) no.
    const cash = s.groups.find(g => g.status === 'COMPLETED' && g.type === 'REGULAR')!
    expect(cash.count).toBe(3)
    expect(round2(cash.amount)).toBe(103.5)
  })

  it('órdenes: mismo borde', async () => {
    const s = await getOrdersSummary(venueId, { ...RANGE, search: 'B-' })
    expect(s.total).toBe(2)
    expect(round2(s.groups[0].total)).toBe(3)
  })
})

// ─── 3. Dominio: grupos y sumas contra lo sembrado ────────────────────────────
describe('grupos de pagos (dominio)', () => {
  it('estado×tipo con conteos y sumas exactas; los reembolsos van con su signo', async () => {
    const s = await getPaymentsSummary(venueId, RANGE)
    const g = (status: string, type: string) => s.groups.find(x => x.status === status && x.type === type)
    // from 1 + to 2 + visa 150 + mc 300 + amex 99.99 + cash 100.5 = 653.49; propinas 15+30+10.25 = 55.25
    expect(g('COMPLETED', 'REGULAR')).toMatchObject({ count: 6 })
    expect(round2(g('COMPLETED', 'REGULAR')!.amount)).toBe(653.49)
    expect(round2(g('COMPLETED', 'REGULAR')!.tipAmount)).toBe(55.25)
    expect(g('COMPLETED', 'REFUND')).toMatchObject({ count: 1, amount: -50, tipAmount: 0 })
    expect(g('REFUNDED', 'REGULAR')).toMatchObject({ count: 1, amount: 70 })
    expect(g('PROCESSING', 'REGULAR')).toMatchObject({ count: 1, amount: 20 })
    expect(g('FAILED', 'REGULAR')).toMatchObject({ count: 1, amount: 30 })
    // PENDING excluido, otro venue excluido
    expect(s.groups.find(x => x.status === 'PENDING')).toBeUndefined()
    expect(s.total).toBe(10)
  })

  it('un venue sin pagos devuelve grupos vacíos y total 0', async () => {
    const s = await getPaymentsSummary(otherVenueId, { ...RANGE, methods: ['CRYPTOCURRENCY'] as any })
    expect(s).toEqual({ groups: [], filteredGroups: [], total: 0, filteredTotal: 0 })
  })
})

describe('el filtro «Venta sin productos» (types=FAST) — cerrado el 2026-09-01', () => {
  it('el listado ya NO revienta y devuelve sólo las órdenes FAST-…', async () => {
    const r = await getOrders(venueId, 1, 10, { ...RANGE, types: ['FAST'] })
    expect(r.meta.total).toBe(1)
    expect(r.data[0].orderNumber).toBe(`FAST-${suffix}`)
  })

  it('FAST junto a un tipo real es un OR: las FAST más las de ese tipo', async () => {
    const r = await getOrdersSummary(venueId, { ...RANGE, types: ['FAST', 'DELIVERY'] })
    expect(r.total).toBe(2) // FAST-… + la READY de tipo DELIVERY
    const soloDelivery = await getOrdersSummary(venueId, { ...RANGE, types: ['DELIVERY'] })
    expect(soloDelivery.total).toBe(1)
  })

  // hz:0dc01bdd:D2 (Codex r1 #2): un pago rápido se guarda TAKEOUT, pero la lista le dice «Venta sin productos».
  it('«Para llevar» no trae los pagos rápidos, ni en la lista ni en las tarjetas', async () => {
    const lista = await getOrders(venueId, 1, 50, { ...RANGE, types: ['TAKEOUT'] })
    expect(lista.data.map((o: { orderNumber: string }) => o.orderNumber)).not.toContain(`FAST-${suffix}`)
    expect((await getOrdersSummary(venueId, { ...RANGE, types: ['TAKEOUT'] })).total).toBe(lista.meta.total)
    const conAmbos = await getOrdersSummary(venueId, { ...RANGE, types: ['FAST', 'TAKEOUT'] })
    expect(conAmbos.total).toBe(lista.meta.total + 1)
  })
})

describe('grupos de órdenes (dominio)', () => {
  it('por estado, sin PENDING/CANCELLED/DELETED, sin el otro venue', async () => {
    const s = await getOrdersSummary(venueId, RANGE)
    const g = (status: string) => s.groups.find(x => x.status === status)
    // COMPLETED: from 1, to 2, 150, 300, 99.99, 100.5, R1 50, R2 70, fast 25 = 798.49; tips 15+30+10.25+2 = 57.25
    expect(g('COMPLETED')).toMatchObject({ count: 9 })
    expect(round2(g('COMPLETED')!.total)).toBe(798.49)
    expect(round2(g('COMPLETED')!.tipAmount)).toBe(57.25)
    expect(g('CONFIRMED')).toMatchObject({ count: 2, total: 50 })
    expect(g('READY')).toMatchObject({ count: 1, total: 80, tipAmount: 8 })
    expect(g('PENDING')).toBeUndefined()
    expect(g('CANCELLED')).toBeUndefined()
    expect(s.total).toBe(12)
  })
})

// ─── 4. Los filtros que antes aplicaba el navegador ──────────────────────────
describe('filtros del cliente en SQL == réplica en Node sobre las filas', () => {
  const casos: Array<[string, PaymentClientFilters]> = [
    ['subtotal > 100', { subtotal: { operator: 'gt', value: 100 } }],
    ['subtotal < 100', { subtotal: { operator: 'lt', value: 100 } }],
    ['subtotal = 99.99 (decimal exacto, no float)', { subtotal: { operator: 'eq', value: 99.99 } }],
    ['subtotal > 99.99 (borde con centavos: 99.99 NO pasa)', { subtotal: { operator: 'gt', value: 99.99 } }],
    ['subtotal < 100.5 (borde: 100.5 NO pasa)', { subtotal: { operator: 'lt', value: 100.5 } }],
    ['propina = 10.25', { tip: { operator: 'eq', value: 10.25 } }],
    ['subtotal between 1..2 (inclusivo)', { subtotal: { operator: 'between', value: 1, value2: 2 } }],
    ['gt sin valor (cuenta como 0: deja fuera al reembolso negativo)', { subtotal: { operator: 'gt' } }],
    ['propina between 10..15', { tip: { operator: 'between', value: 10, value2: 15 } }],
    ['propina = 0', { tip: { operator: 'eq', value: 0 } }],
    ['total (monto+propina) < 120', { total: { operator: 'lt', value: 120 } }],
    ['total between 110.75..165 (casa 110.75 y 165 exactos)', { total: { operator: 'between', value: 110.75, value2: 165 } }],
    ['internacional sí (boolean y cadena "true")', { international: ['yes'] }],
    ['internacional no (false, null y sin processorData)', { international: ['no'] }],
    ['internacional sí+no = sin filtro', { international: ['yes', 'no'] }],
    ['marca VISA (columna)', { cardBrands: ['VISA'] }],
    ['marca AMEX sólo en processorData, en minúsculas', { cardBrands: ['AMERICAN_EXPRESS'] }],
    ['marcas VISA+MASTERCARD', { cardBrands: ['VISA', 'MASTERCARD'] }],
    ['marca en minúsculas desde el cliente', { cardBrands: ['visa'] }],
    [
      'combinado',
      {
        subtotal: { operator: 'gt', value: 50 },
        total: { operator: 'lt', value: 500 },
        international: ['no'],
        cardBrands: ['MASTERCARD', 'VISA'],
      },
    ],
  ]

  it.each(casos)('%s', async (_nombre, client) => {
    const rows = await prisma.payment.findMany({
      where: buildPaymentsWhereClause(venueId, RANGE),
      select: { amount: true, tipAmount: true, cardBrand: true, processorData: true, status: true, type: true },
      take: 1000,
    })
    expect(rows.length).toBeLessThan(1000) // el oráculo tiene que ver TODAS las filas
    const esperadas = rows.filter(r => paymentRowPassesClientFilters(r, client))
    const summary = await getPaymentsSummary(venueId, RANGE, client)
    expect(summary.filteredTotal).toBe(esperadas.length)
    // Y las sumas también, no sólo el conteo.
    const sumaEsperada = round2(esperadas.reduce((s, r) => s + Number(r.amount), 0))
    expect(round2(summary.filteredGroups.reduce((s, g) => s + g.amount, 0))).toBe(sumaEsperada)
    // Los grupos SIN filtros del cliente no se tocan.
    expect(summary.total).toBe(rows.length)
  })

  it('un grupo que el filtro del cliente vacía desaparece de filteredGroups (como un GROUP BY del subconjunto)', async () => {
    const s = await getPaymentsSummary(venueId, RANGE, { subtotal: { operator: 'gt', value: 100 } })
    expect(s.groups.some(g => g.status === 'PROCESSING')).toBe(true)
    expect(s.filteredGroups.some(g => g.status === 'PROCESSING')).toBe(false) // el de $20 no pasa
    expect(s.filteredGroups.every(g => g.count > 0)).toBe(true)
  })

  it('la réplica en Node de passesAmountFilter es la de Payments.tsx', () => {
    expect(passesAmountFilter(5, { operator: 'gt', value: 5 })).toBe(false)
    expect(passesAmountFilter(5, { operator: 'between', value: 5, value2: 5 })).toBe(true)
    expect(passesAmountFilter(-50, { operator: 'gt' })).toBe(false)
    expect(passesAmountFilter(0, { operator: 'lt', value: 1 })).toBe(true)
    expect(passesAmountFilter(7, undefined)).toBe(true)
  })

  it('órdenes: total y propina', async () => {
    const casosO: OrderClientFilters[] = [
      { total: { operator: 'gt', value: 100 } },
      { total: { operator: 'between', value: 50, value2: 100 } },
      { total: { operator: 'eq', value: 99.99 } },
      { tip: { operator: 'gt', value: 0 } },
      { tip: { operator: 'lt', value: 5 } },
      { total: { operator: 'gt', value: 100 }, tip: { operator: 'gt', value: 0 } },
    ]
    const rows = await prisma.order.findMany({
      where: buildOrdersWhereClause(venueId, RANGE),
      select: { total: true, tipAmount: true },
      take: 1000,
    })
    for (const client of casosO) {
      const esperadas = rows.filter(
        r => passesAmountFilter(Number(r.total) || 0, client.total) && passesAmountFilter(Number(r.tipAmount) || 0, client.tip),
      )
      const s = await getOrdersSummary(venueId, RANGE, client)
      expect(s.filteredTotal).toBe(esperadas.length)
      expect(round2(s.filteredGroups.reduce((a, g) => a + g.total, 0))).toBe(round2(esperadas.reduce((a, r) => a + Number(r.total), 0)))

      // hz:0dc01bdd:D7: la lista y los dos exportes traen esas mismas ventas (antes el importe sólo filtraba en el navegador).
      expect(esperadas.length).toBeGreaterThan(0)
      const filtros = { ...RANGE, ...client }
      expect((await getOrders(venueId, 1, 100, filtros)).meta.total).toBe(esperadas.length)
      expect(await fetchOrdersForExport(venueId, filtros, 100)).toHaveLength(esperadas.length)
      expect(await ordenes.contar(venueId, ordenes.parsearFiltros(filtros), new Date())).toBe(esperadas.length)
      expect(await ordenes.pagina(venueId, ordenes.parsearFiltros(filtros), new Date(), null, 100)).toHaveLength(esperadas.length)
    }
  })
})

// ─── hz:fe08a09c:D1: la tabla, su total y el archivo traen los MISMOS pagos que cuentan las tarjetas ───
describe('pagos: lista, total y exportes aplican importe, internacional, marca y pestaña (hz:fe08a09c:D1)', () => {
  // [nombre, filtros como los manda el panel, el mismo filtro escrito a mano en SQL, cuántos de lo sembrado]. Cuatro datos en todas.
  const casos: Array<[string, Record<string, unknown>, string, number]> = [
    ['subtotal > 100', { subtotalOp: 'gt', subtotalValue: 100 }, `p."amount" > 100`, 3],
    ['subtotal = 99.99 (decimal exacto)', { subtotalOp: 'eq', subtotalValue: '99.99' }, `p."amount" = 99.99`, 1],
    ['subtotal entre 99.99 y 99.99', { subtotalOp: 'between', subtotalValue: 99.99, subtotalValue2: '99.99' }, `p."amount" = 99.99`, 1],
    ['total = 99.99', { totalOp: 'eq', totalValue: 99.99 }, `p."amount" + p."tipAmount" = 99.99`, 1],
    ['total entre 99.98 y 99.99', { totalOp: 'between', totalValue: 99.98, totalValue2: 99.99 }, `p."amount" + p."tipAmount" = 99.99`, 1],
    ['subtotal < 0 (la devolución)', { subtotalOp: 'lt', subtotalValue: 0 }, `p."amount" < 0`, 1],
    ['propina = 0', { tipOp: 'eq', tipValue: 0 }, `p."tipAmount" = 0`, 7],
    ['propina > sin valor (cuenta como 0)', { tipOp: 'gt' }, `p."tipAmount" > 0`, 3],
    [
      'total entre 110.75 y 165 (los dos extremos)',
      { totalOp: 'between', totalValue: 110.75, totalValue2: 165 },
      `p."amount" + p."tipAmount" BETWEEN 110.75 AND 165`,
      2,
    ],
    [
      'total entre 165 y 110.75 (al revés: ninguno)',
      { totalOp: 'between', totalValue: 165, totalValue2: 110.75 },
      `p."amount" + p."tipAmount" BETWEEN 165 AND 110.75`,
      0,
    ],
    ['internacional sí', { international: 'yes' }, `p."processorData"->>'isInternational' = 'true'`, 2],
    ['internacional no', { international: 'no' }, `(p."processorData"->>'isInternational') IS DISTINCT FROM 'true'`, 8],
    ['marca VISA', { cardBrands: 'VISA' }, `p."cardBrand"::text = 'VISA'`, 2],
    ['marca que sólo está en processorData', { cardBrands: 'AMERICAN_EXPRESS' }, `p."processorData"->>'cardBrand' = 'american_express'`, 1],
    [
      'pestaña «Completados» (sin las devoluciones)',
      { statusTab: 'completed' },
      `p."status" = 'COMPLETED' AND p."type" IS DISTINCT FROM 'REFUND'`,
      6,
    ],
    ['pestaña «Pendientes»', { statusTab: 'pending' }, `p."status" = 'PROCESSING'`, 1],
    ['pestaña «Reembolsados» (la nueva y la vieja)', { statusTab: 'refunded' }, `p."type" = 'REFUND' OR p."status" = 'REFUNDED'`, 2],
    [
      'pestaña + importe + marca + método + persona + búsqueda',
      {
        statusTab: 'completed',
        totalOp: 'gt',
        totalValue: 100,
        cardBrands: 'VISA',
        methods: 'CREDIT_CARD',
        staffIds: 'ANA',
        search: 'ana',
      },
      `p."id" = 'VISA_INTL'`,
      1,
    ],
    ['aparato + internacional no', { deviceIds: 'TPV1', international: 'no' }, `p."id" = 'AMEX'`, 1],
  ]

  const ids = (filas: Array<{ id: string }>) => filas.map(f => f.id)
  /** Lo que pide el panel, con los ids de la siembra (no existen todavía cuando se arma la tabla). */
  const armar = (crudo: Record<string, unknown>) =>
    cobros.parsearFiltros({
      ...RANGE,
      ...crudo,
      ...(crudo.staffIds ? { staffIds: ana } : {}),
      ...(crudo.deviceIds ? { deviceIds: tpv1 } : {}),
    })
  const enSql = async (condicion: string) =>
    ids(
      await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT p."id" FROM "Payment" p
         WHERE p."venueId" = $1 AND p."status" <> 'PENDING'
           AND p."createdAt" BETWEEN '2025-05-10 06:00:00.000' AND '2025-05-12 05:59:59.999'
           AND (${condicion.replace('VISA_INTL', pagoDe['visa-intl-bool']).replace('AMEX', pagoDe['amex-fallback-brand'])})
         ORDER BY p."createdAt" DESC, p."id" DESC`,
        venueId,
      ),
    )
  async function todasLasPaginas(filtros: PaymentFilters, tamano: number) {
    const vistos: string[] = []
    for (let pagina = 1; pagina <= 10; pagina++) {
      const { data } = await getPaymentsData(venueId, pagina, tamano, filtros)
      vistos.push(...ids(data as any))
      if (data.length < tamano) break
    }
    return vistos
  }
  async function porCursor(filtros: PaymentFilters, corte: Date, tamano: number) {
    const vistos: string[] = []
    for (let cursor = null as ReturnType<typeof cobros.cursorDe> | null; ; ) {
      const filas = await cobros.pagina(venueId, filtros, corte, cursor, tamano)
      vistos.push(...ids(filas))
      if (filas.length < tamano) return vistos
      cursor = cobros.cursorDe(filas[filas.length - 1])
    }
  }

  it.each(casos)('%s', async (_nombre, crudo, condicion, cuantos) => {
    const filtros = armar(crudo)
    const esperados = await enSql(condicion)
    expect(esperados).toHaveLength(cuantos)

    const lista = await getPaymentsData(venueId, 1, 100, filtros)
    expect(ids(lista.data as any)).toEqual(esperados)
    expect(lista.meta.total).toBe(cuantos)
    expect(await todasLasPaginas(filtros, 2)).toEqual(esperados)

    const corte = new Date()
    expect(await cobros.contar(venueId, filtros, corte)).toBe(cuantos)
    expect(await porCursor(filtros, corte, 2)).toEqual(esperados)
    expect(await countPaymentsForExport(venueId, filtros)).toBe(cuantos)
    expect(ids(await fetchPaymentsForExport(venueId, filtros, 100))).toEqual(esperados)
  })

  it('las tarjetas cuentan esos mismos pagos, y el número de cada pestaña sigue saliendo sin ella', async () => {
    const { statusTab, ...cliente } = armar({ totalOp: 'lt', totalValue: 120, statusTab: 'refunded' })
    const base = armar({})
    const resumen = await getPaymentsSummary(venueId, base, cliente)
    const deLaPestana = resumen.filteredGroups.filter(g => g.type === 'REFUND' || g.status === 'REFUNDED')
    const lista = await getPaymentsData(venueId, 1, 100, { ...base, ...cliente, statusTab })
    expect(lista.meta.total).toBe(deLaPestana.reduce((s, g) => s + g.count, 0))
    expect(lista.meta.total).toBe(2)
    expect(resumen.total).toBe(10)
  })

  it('el corte del exporte: lo creado después no entra, tampoco con estos filtros', async () => {
    const filtros = armar({ tipOp: 'eq', tipValue: 0 })
    const antesDeTodoLoDemas = new Date(INSIDE.getTime() - 1)
    expect(await cobros.contar(venueId, filtros, antesDeTodoLoDemas)).toBe(1)
    expect(await porCursor(filtros, antesDeTodoLoDemas, 2)).toEqual([pagoDe.from])
    expect(await cobros.contar(venueId, armar({ tipOp: 'gt' }), antesDeTodoLoDemas)).toBe(0)
  })

  // Un `Number` suelto Prisma lo manda corrido: 9.71 → 9.710000000000001, 69.85 → 69.84999999999999. Buscar «9.71» no lo encontraba.
  it('buscar un importe con centavos trae en la lista y en el archivo los mismos pagos que cuentan las tarjetas', async () => {
    const at = new Date('2025-07-10T18:00:00.000Z')
    const dia = { startDate: at.toISOString(), endDate: at.toISOString() }
    const creados: Record<string, string> = {}
    for (const [llave, amount, tipAmount] of [
      ['monto', 9.71, 0],
      ['propina', 500, 9.71],
      ['menos', 9.7, 0],
      ['tope', 10.71, 0],
      ['pesoCatorce', 1.14, 0],
    ] as const) {
      const pago = await prisma.payment.create({
        data: {
          venueId,
          orderId: orderIds[0],
          createdAt: at,
          status: 'COMPLETED',
          method: 'CASH',
          amount: new Prisma.Decimal(amount),
          tipAmount: new Prisma.Decimal(tipAmount),
          feePercentage: 0,
          feeAmount: 0,
          netAmount: new Prisma.Decimal(amount),
        },
        select: { id: true },
      })
      creados[llave] = pago.id
    }
    try {
      const filtros = cobros.parsearFiltros({ ...dia, search: '9.71' })
      const esperados = [creados.monto, creados.propina].sort()
      expect((await getPaymentsSummary(venueId, filtros)).total).toBe(2)
      expect(ids((await getPaymentsData(venueId, 1, 100, filtros)).data as any).sort()).toEqual(esperados)
      expect(ids(await fetchPaymentsForExport(venueId, filtros, 100)).sort()).toEqual(esperados)
      expect(await cobros.contar(venueId, filtros, new Date())).toBe(2)
      // 0.14 + 1 en flotante es 1.1400000000000001: el pago de 1.14 queda fuera en los dos lados.
      const chico = cobros.parsearFiltros({ ...dia, search: '0.14' })
      expect((await getPaymentsData(venueId, 1, 100, chico)).meta.total).toBe(0)
      expect((await getPaymentsSummary(venueId, chico)).total).toBe(0)
      // Y los rangos nuevos, con ese mismo importe.
      const igual = cobros.parsearFiltros({ ...dia, subtotalOp: 'eq', subtotalValue: '9.71' })
      const entre = cobros.parsearFiltros({ ...dia, totalOp: 'between', totalValue: '9.71', totalValue2: '10.71' })
      expect(ids((await getPaymentsData(venueId, 1, 100, igual)).data as any)).toEqual([creados.monto])
      expect(ids((await getPaymentsData(venueId, 1, 100, entre)).data as any).sort()).toEqual([creados.monto, creados.tope].sort())
    } finally {
      await prisma.payment.deleteMany({ where: { id: { in: Object.values(creados) } } })
    }
  })

  it('un negocio nunca ve los pagos de otro', async () => {
    const filtros = armar({ totalOp: 'gt', totalValue: 500 })
    expect((await getPaymentsData(venueId, 1, 100, filtros)).meta.total).toBe(0)
    expect(ids((await getPaymentsData(otherVenueId, 1, 100, filtros)).data as any)).toEqual([pagoDe['other-venue']])
  })
})

// ─── Opciones de los filtros ───────────────────────────────────────────────────
describe('filter-options: valores distintos del venue, mismo alcance base que el listado', () => {
  it('pagos: cuentas, métodos, orígenes, meseros y marcas (con el fallback de processorData)', async () => {
    const o = await getPaymentFilterOptions(venueId)
    expect(o.merchantAccounts.map(m => m.id).sort()).toEqual([merchantA, merchantB].sort())
    expect(o.methods).toEqual(['CASH', 'CREDIT_CARD', 'DEBIT_CARD'])
    expect(o.sources.sort()).toEqual(['OTHER', 'POS', 'QR', 'TPV'])
    expect(o.waiters.map(w => w.id).sort()).toEqual([ana, bruno].sort())
    expect(o.cardBrands).toEqual(['AMERICAN_EXPRESS', 'MASTERCARD', 'VISA'])
  })

  it('órdenes: estados (sin PENDING/CANCELLED/DELETED), tipos, FAST, mesas y meseros', async () => {
    const o = await getOrderFilterOptions(venueId)
    expect(o.statuses).toEqual(['COMPLETED', 'CONFIRMED', 'READY'])
    expect(o.types).toEqual(['DELIVERY', 'DINE_IN', 'TAKEOUT'])
    expect(o.hasFastSales).toBe(true)
    expect(o.tables.map(t => t.id)).toEqual([mesa])
    expect(o.waiters.map(w => w.id).sort()).toEqual([ana, bruno].sort())
  })

  // hz:0dc01bdd:D2 (Codex r2 #1): las canceladas no cuentan para las opciones. Sin el tipo del pago rápido, «Para llevar» no salía y una
  // venta «Para llevar» cancelada no se podía filtrar.
  it('un pago rápido deja «Para llevar» entre las opciones', async () => {
    const rapida = await prisma.order.create({
      data: {
        venueId: otherVenueId,
        orderNumber: `FAST-B-${suffix}`,
        type: 'TAKEOUT',
        status: 'COMPLETED',
        subtotal: 1,
        taxAmount: 0,
        total: 1,
      },
      select: { id: true },
    })
    try {
      expect(await getOrderFilterOptions(otherVenueId)).toMatchObject({ types: ['DINE_IN', 'TAKEOUT'], hasFastSales: true })
    } finally {
      await prisma.order.delete({ where: { id: rapida.id } })
    }
  })

  it('un venue sin órdenes: todo vacío y sin FAST', async () => {
    const o = await getOrderFilterOptions(otherVenueId)
    expect(o).toEqual({ statuses: ['COMPLETED'], types: ['DINE_IN'], hasFastSales: false, tables: [], waiters: [] })
  })
})

// ─── Filtro «Aparato» (30-nov-2026) ────────────────────────────────────────────
describe('filtro «Aparato»: a qué aparato cae cada cobro, y la lista, el resumen y el SQL dicen lo mismo', () => {
  // Llaves de la siembra dentro de RANGE (las ±1 ms quedan fuera; PENDING y el otro venue nunca entran).
  const SIN = ['from', 'to', 'refund-modern', 'refund-legacy', 'processing', 'failed']
  // Cuatro datos en TODAS las filas: con tres, Jest toma el cuarto parámetro como `done` y espera para siempre.
  const casos: Array<[string, () => string[], string[], Partial<PaymentFilters>]> = [
    ['la TPV 1 (también el cobro que trae TPV y uid de POS)', () => [tpv1], ['visa-intl-bool', 'amex-fallback-brand'], {}],
    ['el POS por su uid (sin el que trae TPV)', () => [pos1], ['cash'], {}],
    ['una TPV ya trasladada: sus cobros de AQUÍ siguen siendo suyos', () => [trasladada], ['mc-intl-string'], {}],
    ['«Sin aparato»: sin terminal y sin uid, o con el uid de un POS que ya no está', () => [SIN_APARATO], SIN, {}],
    ['el POS + «Sin aparato»', () => [pos1, SIN_APARATO], ['cash', ...SIN], {}],
    ['un id que no existe: nada (no «todo»)', () => ['c000000000000000000nadie01'], [], {}],
    [
      'la TPV 1 + búsqueda (el OR de la búsqueda no se come al del aparato)',
      () => [tpv1],
      ['visa-intl-bool', 'amex-fallback-brand'],
      {
        search: 'ana',
      },
    ],
    ['la TPV 1 + método', () => [tpv1], ['amex-fallback-brand', 'visa-intl-bool'], { methods: ['CREDIT_CARD'] as any }],
  ]

  it.each(casos)('%s', async (_n, ids, llaves, extra) => {
    const crudo: PaymentFilters = { ...RANGE, ...extra, deviceIds: ids() }
    const filtros = await conAparatosResueltos(venueId, crudo)
    const esperados = llaves.map(k => pagoDe[k]).sort()

    const idsPrisma = (
      await prisma.payment.findMany({ where: buildPaymentsWhereClause(venueId, filtros), select: { id: true }, take: 1000 })
    )
      .map(r => r.id)
      .sort()
    const idsSql = (
      await prisma.$queryRaw<Array<{ id: string }>>`SELECT p."id" FROM "Payment" p WHERE ${paymentsSqlScope(venueId, filtros)}`
    )
      .map(r => r.id)
      .sort()
    expect(idsPrisma).toEqual(esperados)
    expect(idsSql).toEqual(esperados)
    // El resumen recibe el filtro CRUDO y lo resuelve solo; la lista igual.
    expect((await getPaymentsSummary(venueId, crudo)).total).toBe(esperados.length)
    const lista = await getPaymentsData(venueId, 1, 100, crudo)
    expect(lista.meta.total).toBe(esperados.length)
    expect((lista.data as unknown as Array<{ id: string }>).map(r => r.id).sort()).toEqual(esperados)
  })

  it('armar el where con deviceIds SIN resolver truena (no ignora el filtro en silencio)', () => {
    expect(() => buildPaymentsWhereClause(venueId, { deviceIds: [tpv1] })).toThrow(/sin resolver/)
    expect(() => paymentsSqlScope(venueId, { deviceIds: [tpv1] })).toThrow(/sin resolver/)
  })

  it('la columna: cada fila dice su aparato; la trasladada sale sin el nombre que tiene allá', async () => {
    const lista = await getPaymentsData(venueId, 1, 100, RANGE)
    const de = (k: string) => (lista.data as unknown as Array<{ id: string; device: unknown }>).find(r => r.id === pagoDe[k])?.device
    expect(de('visa-intl-bool')).toEqual({ id: tpv1, name: 'TPV 1' })
    expect(de('amex-fallback-brand')).toEqual({ id: tpv1, name: 'TPV 1' })
    expect(de('cash')).toEqual({ id: pos1, name: 'Caja POS' })
    expect(de('mc-intl-string')).toEqual({ id: trasladada, name: null })
    expect(de('refund-modern')).toBeNull()
    expect(de('from')).toBeNull()
    expect((lista.data as unknown as Array<Record<string, unknown>>).every(r => !('terminal' in r))).toBe(true)
  })

  it('las opciones: los aparatos que aparecen en los cobros (el POS por su uid de AQUÍ), la trasladada sin nombre', async () => {
    const o = await getPaymentFilterOptions(venueId)
    expect([...o.devices].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: tpv1, name: 'TPV 1' },
        { id: pos1, name: 'Caja POS' },
        { id: trasladada, name: null },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    )
  })

  it('dos aparatos con el MISMO nombre se distinguen por la cola de su id (columna, opciones y archivo)', async () => {
    const gemela = (await prisma.terminal.create({ data: { venueId, name: 'TPV 1', type: 'TPV_ANDROID' }, select: { id: true } })).id
    try {
      const lista = await getPaymentsData(venueId, 1, 100, RANGE)
      const visa = (lista.data as unknown as Array<{ id: string; device: unknown }>).find(r => r.id === pagoDe['visa-intl-bool'])
      expect(visa?.device).toEqual({ id: tpv1, name: `TPV 1 · ${tpv1.slice(-4)}` })
      const o = await getPaymentFilterOptions(venueId)
      expect(o.devices.find(d => d.id === tpv1)?.name).toBe(`TPV 1 · ${tpv1.slice(-4)}`)
      const filas = await cobros.pagina(venueId, cobros.parsearFiltros({ ...RANGE, deviceIds: [tpv1] }), new Date(), null, 100)
      expect(COBROS_COLUMNAS.find(c => c.id === 'device')!.value(filas[0] as never)).toBe(`TPV 1 · ${tpv1.slice(-4)}`)
    } finally {
      await prisma.terminal.delete({ where: { id: gemela } })
    }
  })

  it('si la etiqueta corta choca con el nombre de otro aparato, va el id completo (nunca se repite)', async () => {
    const gemela = (await prisma.terminal.create({ data: { venueId, name: 'TPV 1', type: 'TPV_ANDROID' }, select: { id: true } })).id
    const tramposa = (
      await prisma.terminal.create({ data: { venueId, name: `TPV 1 · ${tpv1.slice(-4)}`, type: 'TPV_ANDROID' }, select: { id: true } })
    ).id
    try {
      const o = await getPaymentFilterOptions(venueId)
      expect(o.devices.find(d => d.id === tpv1)?.name).toBe(`TPV 1 · ${tpv1}`)
    } finally {
      await prisma.terminal.deleteMany({ where: { id: { in: [gemela, tramposa] } } })
    }
  })

  it('payments_by_device (MCP): lo cobrado y lo devuelto por aparato, con la misma regla', async () => {
    const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
    const scope: McpScope = {
      staffId: ana,
      activeOrg: orgId,
      scopes: ['mcp:read'],
      allowedVenueIds: [venueId],
      perVenueAccess: new Map([[venueId, { corePermissions: ['payments:read'] } as never]]),
    }
    registerPaymentTools({ tool: (...args: any[]) => handlers.set(args[0], args[args.length - 1]) } as never, scope)
    const r = JSON.parse(
      (await handlers.get('payments_by_device')!({ venueId, fromDate: '2025-05-10', toDate: '2025-05-11' }, {})).content[0].text,
    )
    const de = (id: string) => r.devices.find((d: { deviceId: string }) => d.deviceId === id)
    // TPV 1: visa 150+15 y amex 99.99
    expect(de(tpv1).byTab.all).toEqual({ count: 2, totalCollected: 264.99, netSales: 249.99 })
    expect(de(tpv1).byTab.completed).toEqual({ count: 2, totalCollected: 264.99, netSales: 249.99 })
    expect(de(pos1).byTab.all).toEqual({ count: 1, totalCollected: 110.75, netSales: 100.5 })
    expect(de(trasladada)).toMatchObject({ name: null, movedToAnotherVenue: true, byTab: { all: { count: 1, totalCollected: 330 } } })
    // El MCP lee días de NEGOCIO (hz:117e7d39:D6): el «10 al 11 de mayo» va de las 4:00 del 10 (FROM + 4 h) a las 3:59:59.999 del 12
    // (TO + 4 h). Por eso el borde `from` (a medianoche) queda fuera y `to+1` (6:00 del 12) queda dentro.
    // Sin aparato, como las tarjetas del DASHBOARD en cada pestaña: «Todos» = 2 + 8 − 50 + 70 + 20. El FAILED de 30 se cuenta, no suma
    // (hz:2949dded:D4).
    expect(r.noDevice.all).toEqual({ count: 6, totalCollected: 50, netSales: 50 })
    expect(r.noDevice.completed).toEqual({ count: 2, totalCollected: 10, netSales: 10 })
    expect(r.noDevice.pending).toEqual({ count: 1, totalCollected: 20, netSales: 20 })
    expect(r.noDevice.refunded).toEqual({ count: 2, totalCollected: 20, netSales: 20 })
    // …y cuadra con el resumen de la página filtrada por «Sin aparato» (pestaña «Todos»).
    const CUATRO_HORAS = 4 * 3_600_000
    const s = await getPaymentsSummary(venueId, {
      startDate: new Date(FROM.getTime() + CUATRO_HORAS).toISOString(),
      endDate: new Date(TO.getTime() + CUATRO_HORAS).toISOString(),
      deviceIds: [SIN_APARATO],
    })
    expect(s.filteredTotal).toBe(r.noDevice.all.count)
    expect(round2(s.filteredGroups.filter(g => g.status !== 'FAILED').reduce((a, g) => a + g.amount + g.tipAmount, 0))).toBe(
      r.noDevice.all.totalCollected,
    )
  })

  it('los dos exportes aplican la MISMA selección que la lista (y la columna dice el aparato)', async () => {
    const crudo = { ...RANGE, deviceIds: [pos1, SIN_APARATO] }
    const esperados = ['cash', ...['from', 'to', 'refund-modern', 'refund-legacy', 'processing', 'failed']].map(k => pagoDe[k]).sort()
    const filtros = cobros.parsearFiltros(crudo)
    expect(await cobros.contar(venueId, filtros, new Date())).toBe(esperados.length)
    const filas = await cobros.pagina(venueId, filtros, new Date(), null, 100)
    expect(filas.map(f => f.id).sort()).toEqual(esperados)
    const viejo = await fetchPaymentsForExport(venueId, crudo, 100)
    expect(viejo.map(f => f.id).sort()).toEqual(esperados)
    const col = COBROS_COLUMNAS.find(c => c.id === 'device')!
    expect(col.value(filas.find(f => f.id === pagoDe.cash)! as never)).toBe('Caja POS')
    expect(col.value(filas.find(f => f.id === pagoDe.from)! as never)).toBe('')
  })
})

// ─── «Con productos anulados» (`withVoids`, hz:e9a77248:A): el espejo SQL y el where de Prisma dicen lo mismo ───
// Venue DESECHABLE propio (no el de arriba): sus conteos y sumas dependen de las ventas que ya siembra el archivo.
describe('withVoids: cuentas con al menos un producto anulado (paridad Prisma ↔ SQL)', () => {
  let vvVenueId: string | undefined
  const vvOrders: Record<string, string> = {}

  beforeAll(async () => {
    vvVenueId = (
      await prisma.venue.create({
        data: { organizationId: orgId, name: `ls-voids-${suffix}`, slug: `ls-voids-${suffix}`, timezone: 'America/Mexico_City' },
        select: { id: true },
      })
    ).id
    // [clave, estado, acciones sembradas]: la que tiene dos VOID prueba que el EXISTS no duplica la cuenta (un JOIN la contaría dos veces).
    const siembra: Array<[string, string, string[]]> = [
      ['completada-con-void', 'COMPLETED', ['VOID', 'VOID', 'COMP']],
      ['completada-con-cortesia', 'COMPLETED', ['COMP']],
      ['completada-sin-acciones', 'COMPLETED', []],
      ['abierta-con-void', 'PENDING', ['VOID']],
      ['cancelada-con-void', 'CANCELLED', ['VOID']],
    ]
    for (const [key, status, acciones] of siembra) {
      const order = await prisma.order.create({
        data: {
          venueId: vvVenueId,
          orderNumber: `VV-${key}-${suffix}`,
          type: 'DINE_IN',
          status: status as any,
          createdAt: INSIDE,
          subtotal: 10,
          taxAmount: 0,
          tipAmount: 0,
          total: 10,
        },
        select: { id: true },
      })
      vvOrders[key] = order.id
      for (const actionType of acciones) {
        await prisma.orderAction.create({ data: { orderId: order.id, actionType: actionType as any, performedById: ana } })
      }
    }
  })

  afterAll(async () => {
    if (!vvVenueId) return
    const ids = Object.values(vvOrders)
    await prisma.orderAction.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { id: { in: ids } } })
    await prisma.venue.deleteMany({ where: { id: vvVenueId } })
  })

  const ids = (...keys: string[]) => keys.map(k => vvOrders[k]).sort()

  /** Las cuatro lecturas del MISMO filtro: el where de Prisma, el espejo SQL, el listado y el resumen. */
  async function lecturas(filters: OrderFilters) {
    const prismaIds = (await prisma.order.findMany({ where: buildOrdersWhereClause(vvVenueId!, filters), select: { id: true } }))
      .map(r => r.id)
      .sort()
    const sqlIds = (
      await prisma.$queryRaw<Array<{ id: string }>>`SELECT o."id" FROM "Order" o WHERE ${ordersSqlScope(vvVenueId!, filters)}`
    )
      .map(r => r.id)
      .sort()
    const listado = await getOrders(vvVenueId!, 1, 50, filters)
    const resumen = await getOrdersSummary(vvVenueId!, filters)
    return { prismaIds, sqlIds, listadoIds: listado.data.map((o: any) => o.id).sort(), listadoTotal: listado.meta.total, resumen }
  }

  it('withVoids: la completada con VOID y la ABIERTA con VOID (2 cuentas); la cortesía, la limpia y la cancelada no', async () => {
    const r = await lecturas({ withVoids: true })
    const esperadas = ids('completada-con-void', 'abierta-con-void')
    expect(r.prismaIds).toEqual(esperadas)
    expect(r.sqlIds).toEqual(esperadas)
    expect(r.listadoIds).toEqual(esperadas)
    expect(r.listadoTotal).toBe(2)
    expect(r.resumen.total).toBe(2) // la de dos VOID cuenta UNA vez
    // el orden de los grupos es el del enum de Postgres (no el alfabético): se compara sin depender de él
    expect(r.resumen.groups.map(g => [g.status, g.count]).sort()).toEqual([
      ['COMPLETED', 1],
      ['PENDING', 1],
    ])
    expect(r.resumen.withVoids).toBe(true)
  })

  it('withVoids + statuses CANCELLED: manda lo elegido (1 cuenta, la cancelada con VOID)', async () => {
    const r = await lecturas({ statuses: ['CANCELLED'], withVoids: true })
    const esperadas = ids('cancelada-con-void')
    expect([r.prismaIds, r.sqlIds, r.listadoIds]).toEqual([esperadas, esperadas, esperadas])
    expect(r.resumen.total).toBe(1)
    expect(r.resumen.withVoids).toBe(true)
  })

  it('withVoids + statuses COMPLETED: sólo la completada con VOID', async () => {
    const r = await lecturas({ statuses: ['COMPLETED'], withVoids: true })
    const esperadas = ids('completada-con-void')
    expect([r.prismaIds, r.sqlIds, r.listadoIds]).toEqual([esperadas, esperadas, esperadas])
    expect(r.resumen.total).toBe(1)
  })

  it('sin el filtro: como siempre (3 completadas; sin PENDING ni CANCELLED) y el resumen no trae `withVoids`', async () => {
    for (const filters of [{}, { withVoids: false }] as OrderFilters[]) {
      const r = await lecturas(filters)
      const esperadas = ids('completada-con-void', 'completada-con-cortesia', 'completada-sin-acciones')
      expect([r.prismaIds, r.sqlIds, r.listadoIds]).toEqual([esperadas, esperadas, esperadas])
      expect(r.resumen.total).toBe(3)
      expect('withVoids' in r.resumen).toBe(false)
    }
  })

  it('withVoids + búsqueda por folio: el filtro se compone con el resto (no lo pisa el OR de la búsqueda)', async () => {
    const r = await lecturas({ withVoids: true, search: 'VV-abierta' })
    const esperadas = ids('abierta-con-void')
    expect([r.prismaIds, r.sqlIds, r.listadoIds]).toEqual([esperadas, esperadas, esperadas])
    expect(r.resumen.total).toBe(1)
  })
})

describe('la cuenta de un encargo no sale en Ventas hasta quedar pagada (paridad Prisma ↔ SQL)', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  afterAll(limpiar)
  const nombres = new Map<string, string>()
  let v = ''

  beforeAll(async () => {
    v = await sucursal()
    const customerId = await cliente(v, { firstName: 'Ramona' })
    const staffId = await persona()
    const deEncargo = async (nombre: string, cuenta: Parameters<typeof cuentaDeEncargo>[1]) => {
      const { id } = await crearEncargo(v, alta(customerId), { staffId, verCostos: false, verLiga: false })
      const encargo = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      nombres.set((await cuentaDeEncargo(encargo, cuenta)).id, nombre)
    }
    const abonos = [{ importe: 40, cuando: INSIDE }]
    await deEncargo('en curso', { total: 100, abonos })
    await deEncargo('fiada', { total: 100, abonos, fiada: true })
    await deEncargo('pagada', { total: 40, abonos, pagadaEn: INSIDE })
    const { id } = await prisma.order.create({
      data: {
        venueId: v,
        orderNumber: 'FAST-1',
        type: 'TAKEOUT',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotal: 40,
        taxAmount: 0,
        total: 40,
        createdAt: INSIDE,
        orderCustomers: { create: { customerId } },
      },
    })
    nombres.set(id, 'pago rápido')
  })

  // «Venta sin productos» y la búsqueda se escriben cada una en su lugar del filtro (`AND` y `OR`): ninguna borra el del encargo.
  it.each<[string, OrderFilters | undefined, string[]]>([
    ['sin filtros', undefined, ['pagada', 'pago rápido']],
    ['rango', RANGE, ['pagada', 'pago rápido']],
    ['las confirmadas', { statuses: ['CONFIRMED'] }, []],
    ['las de captura manual', { types: ['MANUAL_ENTRY'] }, ['pagada']],
    ['búsqueda por folio', { search: 'E-' }, ['pagada']],
    ['búsqueda por cliente', { search: 'ramona' }, ['pagada', 'pago rápido']],
    ['«Venta sin productos»', { types: ['FAST'] }, ['pago rápido']],
    ['«Venta sin productos» y captura manual', { types: ['FAST', 'MANUAL_ENTRY'] }, ['pagada', 'pago rápido']],
    ['las dos y búsqueda por folio', { types: ['FAST', 'MANUAL_ENTRY'], search: 'E-' }, ['pagada']],
    ['las dos y búsqueda por cliente', { types: ['FAST', 'MANUAL_ENTRY'], search: 'ramona' }, ['pagada', 'pago rápido']],
  ])('%s', async (_nombre, filters, esperadas) => {
    const son = (filas: { id: string }[]) => filas.map(f => nombres.get(f.id)).sort()
    const lista = await getOrders(v, 1, 50, filters)
    const enSql = await prisma.$queryRaw<{ id: string }[]>`SELECT o.id FROM "Order" o WHERE ${ordersSqlScope(v, filters)}`
    const resumen = await getOrdersSummary(v, filters)
    expect([son(lista.data as { id: string }[]), son(enSql)]).toEqual([esperadas, esperadas])
    expect([lista.meta.total, resumen.total]).toEqual([esperadas.length, esperadas.length])
  })
})
