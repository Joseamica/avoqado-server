/**
 * hz:20bf198f:D8, contra Postgres real: de quién es ESTE cobro, para mandarle su ticket desde la terminal. En una cuenta dividida no se propone a nadie:
 * el ticket de lo que pagó Beto no se le manda a Ana.
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { clienteDelCobro } from '@/services/tpv/clienteDelCobro.service'

const venueId = `cobro-de-${randomUUID()}`
const ids: Record<string, string> = {}
let ultimaCuenta = ''
let ultimoCobro = ''

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: 'Org', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Estética', slug: venueId } })
  for (const firstName of ['Ana', 'Beto']) {
    ids[firstName] = (await prisma.customer.create({ data: { venueId, firstName, email: `${firstName}-${randomUUID()}@example.test` } })).id
  }
})
afterAll(async () => {
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** La cuenta, y el nombre que se propone para el ticket de su ÚLTIMO cobro. */
async function deQuien(cuenta: Partial<Prisma.OrderUncheckedCreateInput>, ...cobros: Array<Partial<Prisma.PaymentUncheckedCreateInput>>) {
  const { id: orderId } = await prisma.order.create({
    data: { venueId, orderNumber: randomUUID(), subtotal: 100, taxAmount: 0, total: 100, paymentStatus: 'PAID', ...cuenta },
  })
  let ultimo = ''
  for (const cobro of cobros) {
    const base = {
      venueId,
      orderId,
      method: 'CASH' as const,
      status: 'COMPLETED' as const,
      amount: 100,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 100,
    }
    ultimo = (await prisma.payment.create({ data: { ...base, ...cobro } })).id
  }
  ultimaCuenta = orderId
  ultimoCobro = ultimo
  return (await clienteDelCobro(venueId, ultimo))?.firstName ?? null
}
const ligas = (...de: Array<[string, boolean]>) => ({
  orderCustomers: { create: de.map(([quien, isPrimary]) => ({ customerId: ids[quien], isPrimary })) },
})

it('🔴 la cita y la mesa guardan a la clienta en la cuenta, sin ligarla: también se propone', async () => {
  expect(await deQuien({ customerId: ids.Ana }, {})).toBe('Ana')
})
it('con varias ligadas manda la principal; con una sin marcar o ninguna, nadie', async () => {
  expect(await deQuien({ ...ligas(['Beto', false], ['Ana', true]), customerId: ids.Beto } as never, {})).toBe('Ana')
  expect(await deQuien(ligas(['Beto', false]) as never, {})).toBeNull()
  expect(await deQuien({}, {})).toBeNull()
})
it('🔴 cuenta dividida: ni el primer cobro ni el último proponen a la clienta de la cuenta', async () => {
  expect(await deQuien({ customerId: ids.Ana, paymentStatus: 'PARTIAL' }, { amount: 50 })).toBeNull()
  expect(await deQuien({ customerId: ids.Ana }, { amount: 50 }, { amount: 50 })).toBeNull()
})
it('🔴 separaron la cuenta mientras se registraba una parte: aunque hoy la cuadre sola, sigue siendo una parte (Codex r2 #1)', async () => {
  for (const splitType of ['EQUALPARTS', 'PERPRODUCT', 'CUSTOMAMOUNT'] as const) {
    expect(await deQuien({ customerId: ids.Ana }, { splitType })).toBeNull()
  }
})
it('🔴 la tablet manda una parte como si fuera completa y otra mesera separó antes: en una cuenta separada, nadie (Codex r3)', async () => {
  expect(await deQuien({ customerId: ids.Ana }, {})).toBe('Ana')
  const separada = { venueId, entity: 'Order', entityId: ultimaCuenta }
  const { id } = await prisma.activityLog.create({ data: { ...separada, action: 'ORDER_SPLIT' } })
  expect(await clienteDelCobro(venueId, ultimoCobro)).toBeNull()
  await prisma.activityLog.delete({ where: { id } })
})
it('un intento que falló o una devolución no cuentan como otra persona pagando', async () => {
  expect(await deQuien({ customerId: ids.Ana }, { status: 'FAILED' }, {})).toBe('Ana')
  expect(await deQuien({ customerId: ids.Ana }, { amount: -10, type: 'REFUND' }, {})).toBe('Ana')
})
it('una devolución no propone a nadie, y el cobro de otra sucursal no existe', async () => {
  expect(await deQuien({ customerId: ids.Ana }, { amount: -100, type: 'REFUND' })).toBeNull()
  const deAqui = await prisma.payment.findFirstOrThrow({ where: { venueId } })
  await expect(clienteDelCobro('otra-sucursal', deAqui.id)).rejects.toThrow('No encontramos este cobro')
})
