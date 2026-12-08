/**
 * hz:ddfcd1d0:D5 (rumbo tras r12): «Ventas habilitadas» sólo se apaga en una sucursal QUIETA, contra Postgres de verdad. Cada condición
 * sola da 409 `VENUE_STILL_SELLING` con lo que falta y no cambia nada (tampoco los otros campos del guardado); una sucursal quieta se
 * apaga; prender no pide nada; y apagar mientras se guarda un cobro espera a que termine y luego se niega por ese cobro.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { updateVenue } from '@/services/dashboard/venue.dashboard.service'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

let f: Fixture
let orgId: string

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('quieta')
  orgId = f.fixture
})
afterEach(async () => {
  await prisma.cashDrawerSession.deleteMany({ where: { venueId: f.venueId } })
  await prisma.venue.update({
    where: { id: f.venueId },
    data: { salesEnabled: true, operationalRole: 'STORE', name: f.fixture },
  })
  await prisma.terminal.updateMany({ where: { venueId: f.venueId }, data: { status: 'INACTIVE' } })
  await prisma.terminal.deleteMany({ where: { venueId: f.venueId, type: 'POS_ANDROID' } })
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
})

/** La sucursal sin nada pendiente: la terminal de cobro del fixture, retirada. */
const quieta = () => prisma.terminal.updateMany({ where: { venueId: f.venueId }, data: { status: 'RETIRED' } })
const apagar = (extra: Record<string, unknown> = {}) => updateVenue(orgId, f.venueId, { salesEnabled: false, ...extra })
const sucursal = () =>
  prisma.venue.findUniqueOrThrow({
    where: { id: f.venueId },
    select: { salesEnabled: true, operationalRole: true, name: true, type: true },
  })
const venta = (over: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
  prisma.order.create({
    data: {
      venueId: f.venueId,
      orderNumber: `quieta-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      createdById: f.staffId,
      ...over,
    },
    select: { id: true },
  })
const ventaPagada = () => venta({ status: 'COMPLETED', paymentStatus: 'PAID' })
const datosDeCobro = (orderId: string, over: Partial<Prisma.PaymentUncheckedCreateInput> = {}): Prisma.PaymentUncheckedCreateInput => ({
  venueId: f.venueId,
  orderId,
  amount: new Prisma.Decimal(100),
  tipAmount: new Prisma.Decimal(0),
  method: 'CASH',
  source: 'POS',
  status: 'COMPLETED',
  feePercentage: new Prisma.Decimal(0),
  feeAmount: new Prisma.Decimal(0),
  netAmount: new Prisma.Decimal(100),
  ...over,
})
/** 409 con lo que falta, y la sucursal sigue vendiendo. */
const sigueVendiendo = async (intento: Promise<unknown>, falta: string) => {
  const error = await intento.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AppError)
  expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_STILL_SELLING' })
  expect((error as AppError).message).toContain('No se pueden apagar las ventas: esta sucursal sigue vendiendo. Falta: ')
  expect((error as AppError).message).toContain(falta)
  expect((await sucursal()).salesEnabled).toBe(true)
  return error as AppError
}
const pausa = (ms: number) => new Promise(r => setTimeout(r, ms))
const senal = () => {
  let dar!: () => void
  const llega = new Promise<void>(r => (dar = r))
  return { dar, llega }
}

describe('Apagar las ventas sólo en una sucursal quieta', () => {
  it('una sucursal quieta se apaga', async () => {
    await quieta()
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('(a) con un turno abierto no se apaga', async () => {
    await quieta()
    await prisma.shift.create({ data: { venueId: f.venueId, staffId: f.staffId, startTime: new Date() } })
    const error = await sigueVendiendo(apagar(), 'cerrar la caja')
    expect(error.details).toMatchObject({ cajaAbierta: true, cuentasAbiertas: 0, cobrosRecientes: 0, terminalesSinRetirar: 0 })
  })

  it('(a) con la caja (el cajón) abierta no se apaga', async () => {
    await quieta()
    await prisma.cashDrawerSession.create({
      data: { venueId: f.venueId, openedByStaffId: f.staffId, openedByName: 'Cajero', startingAmount: new Prisma.Decimal(0) },
    })
    await sigueVendiendo(apagar(), 'cerrar la caja')
  })

  it('(b) con cuentas abiertas por cobrar no se apaga, y dice cuántas', async () => {
    await quieta()
    await venta()
    await venta({ paymentStatus: 'PARTIAL' })
    await sigueVendiendo(apagar(), 'cobrar o cancelar 2 cuentas abiertas')
  })

  it('(b) una cuenta cancelada, pagada o de otro sistema no la detiene', async () => {
    await quieta()
    await venta({ status: 'CANCELLED' })
    await ventaPagada()
    await venta({ originSystem: 'DELIVERY_PLATFORM' })
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('(c) con un cobro en las últimas 24 horas no se apaga', async () => {
    await quieta()
    const { id } = await ventaPagada()
    await prisma.payment.create({ data: datosDeCobro(id) })
    await sigueVendiendo(apagar(), 'tuvo cobros en las últimas 24 horas')
  })

  it('(c) un cobro de hace más de 24 horas o una devolución reciente no la detienen', async () => {
    await quieta()
    const { id } = await ventaPagada()
    await prisma.payment.create({ data: datosDeCobro(id, { createdAt: new Date(Date.now() - 25 * 3_600_000) }) })
    await prisma.payment.create({ data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(-100) }) })
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('(d) con una terminal de cobro sin retirar (aunque esté INACTIVE) no se apaga', async () => {
    const error = await sigueVendiendo(apagar(), 'tiene 1 terminal de cobro sin retirar (pide a soporte de Avoqado que la retire)')
    expect(error.details).toMatchObject({ terminalesSinRetirar: 1 })
  })

  it('(d) un POS (no cobra con tarjeta) no la detiene', async () => {
    await quieta()
    await prisma.terminal.create({
      data: { venueId: f.venueId, name: 'POS', serialNumber: `POS-${randomUUID()}`, type: 'POS_ANDROID', status: 'ACTIVE' },
    })
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('dice todo lo que falta junto', async () => {
    await prisma.shift.create({ data: { venueId: f.venueId, staffId: f.staffId, startTime: new Date() } })
    await venta()
    const { id } = await ventaPagada()
    await prisma.payment.create({ data: datosDeCobro(id) })
    const error = await sigueVendiendo(apagar(), 'Falta: cerrar la caja · cobrar o cancelar 1 cuenta abierta · ')
    expect(error.message).toBe(
      'No se pueden apagar las ventas: esta sucursal sigue vendiendo. Falta: cerrar la caja · cobrar o cancelar 1 cuenta abierta · ' +
        'tuvo cobros en las últimas 24 horas · tiene 1 terminal de cobro sin retirar (pide a soporte de Avoqado que la retire).',
    )
  })

  it('el 409 deshace también los otros campos del mismo guardado', async () => {
    await sigueVendiendo(apagar({ name: 'Otro nombre' }), 'terminal de cobro')
    expect((await sucursal()).name).toBe(f.fixture)
  })

  it('volverla almacén también pide que esté quieta, y no cambia su papel', async () => {
    await venta()
    await sigueVendiendo(updateVenue(orgId, f.venueId, { operationalRole: 'CEDIS' }), 'cobrar o cancelar 1 cuenta abierta')
    expect(await sucursal()).toMatchObject({ operationalRole: 'STORE', salesEnabled: true })
  })

  it('prender no pide nada', async () => {
    await venta()
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    await updateVenue(orgId, f.venueId, { salesEnabled: true })
    expect((await sucursal()).salesEnabled).toBe(true)
  })

  it('guardar otro campo de una sucursal ya apagada no pide nada (un almacén con cobros de ayer se puede editar)', async () => {
    const { id } = await ventaPagada()
    await prisma.payment.create({ data: datosDeCobro(id) })
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false, operationalRole: 'CEDIS' } })
    await updateVenue(orgId, f.venueId, { name: 'Almacén norte' })
    expect(await sucursal()).toMatchObject({ name: 'Almacén norte', salesEnabled: false })
  })

  it('apagar mientras se guarda un cobro espera a que termine y luego se niega por ese cobro', async () => {
    await quieta()
    const { id } = await ventaPagada()
    const soltar = senal()
    const insertado = senal()
    const cobro = prisma.$transaction(
      async tx => {
        await tx.payment.create({ data: datosDeCobro(id) })
        insertado.dar()
        await soltar.llega
      },
      { timeout: 20_000 },
    )
    await insertado.llega
    let termino = false
    const apagado = apagar({ name: 'Otro nombre' }).then(
      () => {
        termino = true
        return null
      },
      (e: unknown) => {
        termino = true
        return e
      },
    )
    await pausa(600)
    expect(termino).toBe(false)

    soltar.dar()
    await cobro
    const error = await apagado
    expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_STILL_SELLING' })
    // El aviso rápido de antes no vio el cobro (no estaba confirmado): el «no» y el deshacer son de la revisión dentro de la transacción.
    expect(await sucursal()).toMatchObject({ salesEnabled: true, name: f.fixture })
  })

  /**
   * Codex r13 #4: dos guardados cruzados. `otroGuardado` toma la fila de la sucursal, deja que `updateVenue` arranque con lo de antes
   * (ya leyó la sucursal fuera del candado) y escribe lo suyo como si fuera el otro DUEÑO; al confirmar, `updateVenue` sigue.
   */
  const cruzado = async (enVuelo: () => Promise<unknown>, otroGuardado: Prisma.VenueUncheckedUpdateInput) => {
    const tomada = senal()
    const soltar = senal()
    const otro = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${f.venueId} FOR UPDATE`
        tomada.dar()
        await soltar.llega
        await tx.venue.update({ where: { id: f.venueId }, data: otroGuardado })
      },
      { timeout: 20_000 },
    )
    await tomada.llega
    const resultado = enVuelo().then(
      () => null,
      (e: unknown) => e,
    )
    await pausa(600)
    soltar.dar()
    await otro
    return resultado
  }

  it('r13 #4: prender las ventas mientras otro DUEÑO la vuelve almacén deja un almacén apagado (no un CEDIS vendiendo)', async () => {
    await quieta()
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    const error = await cruzado(() => updateVenue(orgId, f.venueId, { salesEnabled: true }), {
      operationalRole: 'CEDIS',
      type: 'OTHER',
      salesEnabled: false,
    })
    expect(error).toBeNull()
    expect(await sucursal()).toMatchObject({ operationalRole: 'CEDIS', salesEnabled: false, type: 'OTHER' })
  })

  it('r13 #4: volverla almacén mientras otro DUEÑO prende las ventas revisa con lo vigente (sigue vendiendo → 409, nada cambia)', async () => {
    await quieta()
    await venta()
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    const error = await cruzado(() => updateVenue(orgId, f.venueId, { operationalRole: 'CEDIS' }), { salesEnabled: true })
    expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_STILL_SELLING' })
    expect(await sucursal()).toMatchObject({ operationalRole: 'STORE', salesEnabled: true })
  })
})
