/** hz:39ee10e9:D9 · `record_manual_payment`: a quién le queda el pago y qué más mueve, dicho antes del «sí». */
import prisma from '@/utils/prismaClient'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  crearMundoComisiones,
  type MundoComisiones,
  orden,
} from '../../commission/_mundoComisiones'

let m: MundoComisiones
let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>

beforeAll(async () => {
  asegurarBaseDePrueba()
  m = await crearMundoComisiones('ensena-pago-manual')
  await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
  await prisma.staffOrganization.create({ data: { staffId: m.owner, organizationId: m.orgId, role: 'OWNER', isPrimary: true } })
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  c = await conectarPorElCatalogo(s => registerPaymentTools(s, scope), scope)
})
afterAll(async () => {
  await c?.close()
  if (m) await prisma.staffOrganization.deleteMany({ where: { organizationId: m.orgId } })
  await borrarMundoComisiones(m)
})

const clienta = (firstName: string) =>
  prisma.customer.create({
    data: { venueId: m.venueId, firstName, lastName: 'Prueba', phone: String(Date.now() + Math.random() * 1e6).slice(-10) },
  })

/** Una cuenta abierta de $`total`, con su dueña si la tiene. */
async function cuenta(total: number, duena?: { id: string }) {
  const id = await orden(m, { subtotal: total })
  const { orderNumber } = await prisma.order.update({
    where: { id },
    data: { customerId: duena?.id, status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: total, completedAt: null },
  })
  if (duena) await prisma.orderCustomer.create({ data: { orderId: id, customerId: duena.id, isPrimary: true } })
  return { id, folio: orderNumber }
}
const pedir = (args: Record<string, unknown>) => ({
  venueId: m.venueId,
  method: 'cash',
  idempotencyKey: `d9-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  ...args,
})
const pago = (orderId: string, amount: number, mas: Record<string, unknown> = {}): Efecto => ({
  tabla: 'Payment',
  es: { orderId, venueId: m.venueId },
  a: { amount, method: 'CASH', status: 'COMPLETED', ...mas },
})

/** Lo que el servicio llena por su cuenta con lo mismo que ya se dijo. */
const interno = {
  Payment: 'cómo se clasifica el pago por dentro; de dónde vino va en `preview.source`',
  PaymentAllocation: 'el mismo pago, repartido a su cuenta',
  VenueTransaction: 'el mismo pago, para el depósito',
  InventoryPosting: 'el vale de existencias de la cuenta',
  PaymentEffect: 'la comisión del cobro, en la fila de pendientes',
  CustomerOrderMetric: 'la misma visita',
  OrderCustomer: 'su nombre en la cuenta',
  'Order.status': 'pagada = terminada',
  'Order.completedAt': 'la hora en que se pagó',
  'Order.loyaltyEligibleAt': 'la hora en que se calcularon los puntos',
  'Order.loyaltyProcessedAt': 'la hora en que se calcularon los puntos',
  'Customer.lastVisitAt': 'la hora de la visita',
  'Customer.firstVisitAt': 'la hora de la visita',
}
const quedaPagada = (id: string, total: number): Efecto => ({
  tabla: 'Order',
  es: { id },
  de: { paymentStatus: 'PENDING', remainingBalance: total, paidAmount: 0 },
  a: { paymentStatus: 'PAID', remainingBalance: 0, paidAmount: total },
})
const comision = (orderId: string): Efecto => ({ tabla: 'PaymentEffect', es: { orderId }, a: { kind: 'COMMISSION' } })
const visita = (id: string, total: number): Efecto => ({
  tabla: 'Customer',
  es: { id },
  de: { totalVisits: 0, totalSpent: 0 },
  a: { totalVisits: 1, totalSpent: total },
})
const vista = (cambios: Record<string, unknown>) => ({
  amount: 100,
  tip: 0,
  method: 'CASH',
  source: 'POS',
  mode: 'attach-to-order',
  externalSource: null,
  customer: null,
  servedBy: null,
  ...cambios,
})

ensena(
  'record_manual_payment',
  'la cuenta ya es de otra persona',
  ['venueId', 'orderId', 'customerId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
    const { id, folio } = await cuenta(100, ana)
    return {
      c,
      interno,
      conocidos: [m.venueId, m.owner],
      pedir: pedir({ orderId: id, customerId: beto.id, amount: 100 }),
      mensaje: [
        { dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${folio} de Ana Prueba.`, guarda: pago(id, 100) },
        {
          dice: 'Pediste ponerlo a nombre de Beto Prueba, pero la cuenta ya es de Ana Prueba y así se queda.',
          sigueIgual: { tabla: 'OrderCustomer', es: { orderId: id, customerId: ana.id, isPrimary: true } },
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(id, 100) },
        {
          dice: 'Cuenta como cualquier cobro para la visita y los puntos de Ana Prueba, el corte, las comisiones y las existencias.',
          guarda: [comision(id), visita(ana.id, 100)],
        },
      ],
      preview: vista({ orderId: id, orderNumber: folio, customer: 'Ana Prueba', requestedCustomer: 'Beto Prueba' }),
      contesta: { ok: true, payment: { amount: 100, orderId: id } },
    }
  },
)

ensena(
  'record_manual_payment',
  'la cuenta no tenía cliente',
  ['venueId', 'orderId', 'customerId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const beto = await clienta('Beto')
    const { id, folio } = await cuenta(100)
    return {
      c,
      interno,
      conocidos: [m.venueId, m.owner],
      pedir: pedir({ orderId: id, customerId: beto.id, amount: 100 }),
      mensaje: [
        {
          dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${folio}, que queda a nombre de Beto Prueba.`,
          guarda: [pago(id, 100), { tabla: 'OrderCustomer', es: { orderId: id }, a: { customerId: beto.id, isPrimary: true } }],
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(id, 100) },
        {
          dice: 'Cuenta como cualquier cobro para la visita y los puntos de Beto Prueba, el corte, las comisiones y las existencias.',
          guarda: [comision(id), visita(beto.id, 100)],
        },
      ],
      preview: vista({ orderId: id, orderNumber: folio, customer: 'Beto Prueba' }),
      contesta: { ok: true },
    }
  },
)

ensena(
  'record_manual_payment',
  'abono con propina y otro mesero en una cuenta que ya existe',
  ['venueId', 'orderId', 'waiterId', 'amount', 'tipAmount', 'method=bank_transfer', 'source=phone', 'reason', 'idempotencyKey'],
  async () => {
    const { id, folio } = await cuenta(300)
    await prisma.order.update({ where: { id }, data: { servedById: m.ana } })
    return {
      c,
      interno,
      conocidos: [m.venueId, m.owner],
      pedir: pedir({
        orderId: id,
        waiterId: m.bea,
        amount: 100,
        tipAmount: 10,
        method: 'bank_transfer',
        source: 'phone',
        reason: 'Lo mandó ayer',
      }),
      mensaje: [
        {
          dice: `Se registra un pago de $100.00 más $10.00 de propina por transferencia en la cuenta ${folio}.`,
          guarda: pago(id, 100, { method: 'BANK_TRANSFER', tipAmount: 10, netAmount: 110 }),
        },
        {
          dice: 'Pediste anotar que atendió bea QA, pero en una cuenta que ya existe eso no cambia.',
          sigueIgual: { tabla: 'Order', es: { id, servedById: m.ana } },
        },
        {
          dice: 'Hoy debe $300.00: con este pago quedarían por pagar $200.00.',
          guarda: {
            tabla: 'Order',
            es: { id },
            // Con la propina adentro: la cuenta pasa a $310 y lleva pagados $110.
            de: { paymentStatus: 'PENDING', remainingBalance: 300, total: 300, paidAmount: 0 },
            a: { paymentStatus: 'PARTIAL', remainingBalance: 200, total: 310, paidAmount: 110 },
          },
        },
        { dice: 'Cuenta como cualquier cobro para el corte, las comisiones y las existencias.', guarda: comision(id) },
      ],
      preview: vista({
        tip: 10,
        method: 'BANK_TRANSFER',
        source: 'PHONE',
        orderId: id,
        orderNumber: folio,
        requestedServedBy: 'bea QA',
      }),
      contesta: { ok: true, payment: { amount: 100, tip: 10 } },
    }
  },
)

ensena(
  'record_manual_payment',
  'venta aparte que entró por otra app',
  ['venueId', 'customerId', 'waiterId', 'amount', 'method=other', 'source=other', 'externalSource', 'idempotencyKey'],
  async () => {
    const beto = await clienta('Beto')
    return {
      c,
      interno: { ...interno, Order: 'la venta que sostiene este pago' },
      conocidos: [m.venueId, m.owner],
      pedir: pedir({ customerId: beto.id, waiterId: m.bea, amount: 100, method: 'other', source: 'other', externalSource: 'Otra app' }),
      mensaje: [
        {
          dice: 'Se registra un pago de $100.00 por otro medio, que entró por Otra app, como venta aparte, a nombre de Beto Prueba y atendida por bea QA.',
          guarda: [
            { tabla: 'Payment', es: { venueId: m.venueId }, a: { amount: 100, method: 'OTHER', externalSource: 'Otra app' } },
            { tabla: 'Order', es: { venueId: m.venueId }, a: { total: 100, customerId: beto.id, servedById: m.bea } },
            { tabla: 'OrderCustomer', es: { customerId: beto.id }, a: { isPrimary: true } },
          ],
        },
        {
          dice: 'Cuenta como cualquier cobro para la visita y los puntos de Beto Prueba, el corte y las comisiones.',
          guarda: [{ tabla: 'PaymentEffect', es: { venueId: m.venueId }, a: { kind: 'COMMISSION' } }, visita(beto.id, 100)],
        },
      ],
      preview: vista({
        method: 'OTHER',
        source: 'OTHER',
        mode: 'standalone-bookkeeping-entry',
        orderId: null,
        orderNumber: null,
        externalSource: 'Otra app',
        customer: 'Beto Prueba',
        servedBy: 'bea QA',
      }),
      contesta: { ok: true },
    }
  },
)

it('dos fichas con el mismo nombre: dice que es otra', async () => {
  const [ana, otraAna] = [await clienta('Ana'), await clienta('Ana')]
  const { id } = await cuenta(100, ana)
  expect((await c.call('record_manual_payment', pedir({ orderId: id, customerId: otraAna.id, amount: 100 }))).message).toContain(
    'Pediste ponerlo a nombre de Ana Prueba (otra ficha con el mismo nombre), pero la cuenta ya es de Ana Prueba y así se queda.',
  )
})

it('la cuenta cambió de persona mientras se leía: no registra nada', async () => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(100, ana)
  await comprobarQueSeDetiene(c, 'record_manual_payment', {
    pedir: pedir({ orderId: id, amount: 100 }),
    entretanto: () => prisma.orderCustomer.updateMany({ where: { orderId: id }, data: { customerId: beto.id } }),
  })
})

it('ya registrado, repetir contesta el mismo pago aunque después la cuenta cambie de persona', async () => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(300, ana)
  const v = await c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  const si = () => c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  const primera = await si()
  await prisma.orderCustomer.updateMany({ where: { orderId: id }, data: { customerId: beto.id } })
  expect(await si()).toEqual(primera)
})

it.each([
  ['se pasa de lo que debe', async () => ({ orderId: (await cuenta(50)).id }), 'El pago excede el saldo pendiente. Pendiente: 50.00'],
  ['no existe la cuenta', async () => ({ orderId: 'no-existe' }), 'No encuentro esa cuenta en esta sucursal.'],
  ['no existe el cliente', async () => ({ customerId: 'no-existe' }), 'El cliente seleccionado no pertenece a esta sucursal'],
  ['no existe el mesero', async () => ({ waiterId: 'no-existe' }), 'El mesero seleccionado no pertenece a esta sucursal'],
])('%s: lo dice en vez de pedir el sí', async (_, args, error) => {
  expect(await c.call('record_manual_payment', pedir({ amount: 100, ...(await args()) }))).toEqual({ ok: false, error })
})

it('una cuenta cancelada: dice la regla, porque todavía no se sabe si puede recibir dinero', async () => {
  const { id } = await cuenta(100)
  await prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } })
  const v = await c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect(v.message).toContain('La cuenta está cancelada: si todavía puede recibir dinero se reabre, y si no, el pago se rechaza.')
  expect(v.message).not.toContain('Hoy debe')
})
