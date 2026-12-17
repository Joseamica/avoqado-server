/**
 * hz:d9cc7052:D2 (bloque 3), contra Postgres real: lo que el plano dice que falta (`openOrders[].saldo`) es lo MISMO que dice la cuenta
 * al abrirla (`getOrder`: `amount_left` y `tarjeta`), y los pagos salen en UNA consulta más, no en una por cuenta.
 *   TEST_DATABASE_URL='postgresql://…/avoqado_saldoplano_test_20261215' \
 *     npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/tpv/saldoDeLaCuentaEnElPlano.integration.test.ts
 * Sin limpieza a propósito: venue único en una base desechable.
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/tpv/order.tpv.service'
import { getTablesWithStatus } from '@/services/tpv/table.tpv.service'

jest.mock('@/utils/prismaClient', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client')
  return {
    __esModule: true,
    default: new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL, log: [{ emit: 'event', level: 'query' }] }),
  }
})
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

const target = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(target.hostname) || !/^\/avoqado_(?:[a-z0-9]+|cambio_r5)_test_/.test(target.pathname)) {
  throw new Error('Exige una base de prueba local y desechable (p. ej. avoqado_saldoplano_test_20261215).')
}

// El cliente de la app va extendido y no deja escuchar las consultas: aquí uno sin extender, sólo para contarlas.
let lecturasDePagos: string[] = []
;(prisma as unknown as { $on(evento: 'query', cb: (e: { query: string }) => void): void }).$on('query', e => {
  if (/FROM "[^"]+"\."Payment"/.test(e.query)) lecturasDePagos.push(e.query)
})

let venueId = ''

beforeEach(async () => {
  venueId = `saldo-plano-${randomUUID()}`
  await prisma.organization.create({ data: { id: venueId, name: 'Saldo org', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Saldo', slug: venueId } })
})

afterAll(() => prisma.$disconnect())

type Pago = Partial<Prisma.PaymentUncheckedCreateInput> & { amount: number }

async function cuentaEnMesa(numero: string, orden: Partial<Prisma.OrderUncheckedCreateInput>, pagos: Pago[] = []) {
  const mesa = await prisma.table.create({ data: { venueId, number: numero, capacity: 4, qrCode: randomUUID(), status: 'OCCUPIED' } })
  const o = await prisma.order.create({
    data: { venueId, tableId: mesa.id, orderNumber: randomUUID(), status: 'CONFIRMED', subtotal: 199, taxAmount: 0, total: 199, ...orden },
  })
  await prisma.table.update({ where: { id: mesa.id }, data: { currentOrderId: o.id } })
  for (const p of pagos) {
    await prisma.payment.create({
      data: { venueId, orderId: o.id, method: 'CASH', status: 'COMPLETED', feePercentage: 0, feeAmount: 0, netAmount: p.amount, ...p },
    })
  }
  return o.id
}

it('cada cuenta dice en el plano lo mismo que al abrirla', async () => {
  const casos = {
    sinAbono: await cuentaEnMesa('1', {}),
    conAbono: await cuentaEnMesa('2', { paymentStatus: 'PARTIAL' }, [{ amount: 160 }]),
    conPropina: await cuentaEnMesa('3', { paymentStatus: 'PARTIAL', tipAmount: 10, total: 209 }, [{ amount: 100, tipAmount: 10 }]),
    conDevolucion: await cuentaEnMesa('4', { paymentStatus: 'PARTIAL' }, [
      { amount: 160 },
      { amount: -60, type: 'REFUND', reopenedAmount: 60 },
    ]),
    conDescuentoYCargo: await cuentaEnMesa('5', { discountAmount: 20, serviceChargeAmount: 15, total: 194 }, [{ amount: 50 }]),
    ivaAparte: await cuentaEnMesa('6', { contratoDePrecio: 'IVA_APARTE', taxAmount: 31.84, total: 230.84 }, [{ amount: 30.84 }]),
    enCurso: await cuentaEnMesa('7', {}, [{ amount: 40, status: 'PENDING' }]),
    conUnCobroFallido: await cuentaEnMesa('10', { paymentStatus: 'PARTIAL' }, [{ amount: 60 }, { amount: 139, status: 'FAILED' }]),
    regalada: await cuentaEnMesa('8', { discountAmount: 199, total: 0 }),
    deOtroSistema: await cuentaEnMesa('9', { originSystem: 'POS_SOFTRESTAURANT' }),
  }
  const enElPlano = new Map((await getTablesWithStatus(venueId)).flatMap(m => m.openOrders ?? []).map(o => [o.id, o.saldo]))

  for (const [caso, id] of Object.entries(casos)) {
    const cuenta = (await getOrder(venueId, id)) as any
    const esperado = cuenta.tarjeta && { total: cuenta.tarjeta.total, pagado: cuenta.tarjeta.pagado, restante: cuenta.amount_left }
    expect({ caso, saldo: enElPlano.get(id) }).toEqual({ caso, saldo: esperado })
  }
  expect(enElPlano.get(casos.conAbono)).toEqual({ total: 199, pagado: 160, restante: 39 })
  expect(enElPlano.get(casos.deOtroSistema)).toBeNull()
})

it('una cuenta aparte dice de cuál nació: la terminal sabe si su efectivo en cola va a caer ahí', async () => {
  const original = await cuentaEnMesa('1', { status: 'COMPLETED', paymentStatus: 'PAID' })
  const aparte = await cuentaEnMesa('2', { rondaTardiaDeId: original, rondaTardiaAparato: 'TPV-1' })
  const normal = await cuentaEnMesa('3', {})

  const deCual = new Map((await getTablesWithStatus(venueId)).flatMap(m => m.openOrders ?? []).map(o => [o.id, o.cuentaAparteDe]))
  expect(deCual.get(aparte)).toBe(original)
  expect(deCual.get(normal)).toBeNull()
})

it('60 cuentas con 3 abonos cada una: los pagos salen en UNA consulta', async () => {
  for (let i = 1; i <= 60; i++)
    await cuentaEnMesa(String(i), { paymentStatus: 'PARTIAL' }, [{ amount: 10 }, { amount: 20 }, { amount: 30 }])
  lecturasDePagos = []

  const inicio = performance.now()
  const mesas = await getTablesWithStatus(venueId)
  const ms = performance.now() - inicio
  await new Promise(resolve => setTimeout(resolve, 100)) // los avisos de consulta llegan aparte

  const saldos = mesas.flatMap(m => m.openOrders ?? []).map(o => o.saldo)
  expect(saldos).toHaveLength(60)
  expect(saldos.every(s => s?.restante === 139)).toBe(true)
  expect(lecturasDePagos).toHaveLength(1)
  console.log(`plano con 60 cuentas y 180 pagos: ${ms.toFixed(1)} ms`)
  expect(ms).toBeLessThan(2000)
})
