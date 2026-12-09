/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11, ⚠️ de su revisión): la suma cruda de `efectivoDeHoyDelAparato` contra Postgres REAL.
 * Es el aviso de media jornada («hoy ya cobró $X en efectivo en la caja que deja»): si la consulta truena, el escritor la traga con
 * un `logger.warn` y el aviso sale vacío para siempre. Aquí corre de verdad:
 *  - cuenta el efectivo de HOY de ese aparato (por su terminal o por su `deviceUid`) en la caja que deja;
 *  - no cuenta el de otro aparato, el de otro día, el de otra caja ni una tarjeta;
 *  - con la caja cerrada no hay nada que avisar (0).
 *
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { efectivoDeHoyDelAparato } from '@/services/shared/setCajaDelAparato'

jest.setTimeout(60_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const s = `efe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const UID = `uid-${randomUUID().slice(0, 8)}`
let organizationId: string
let venueId: string
let staffId: string
let barraId: string
let aparato: { id: string; deviceUid: string | null }
let otro: { id: string }
let orderId: string

const cobro = (extra: Partial<Prisma.PaymentUncheckedCreateInput>): Prisma.PaymentUncheckedCreateInput => ({
  venueId,
  orderId,
  amount: new Prisma.Decimal(100),
  tipAmount: new Prisma.Decimal(0),
  method: 'CASH',
  status: 'COMPLETED',
  source: 'APP',
  processedById: staffId,
  feePercentage: new Prisma.Decimal(0),
  feeAmount: new Prisma.Decimal(0),
  netAmount: new Prisma.Decimal(100),
  cashRegisterId: null,
  sinCaja: false,
  ...extra,
})

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: s, email: `${s}@example.test`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: s, slug: s, seatCapExempt: true } })).id
  staffId = (await prisma.staff.create({ data: { email: `${s}@staff.test`, firstName: 'Caja', lastName: 'Efectivo' } })).id
  barraId = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  const terminal = (type: 'POS_ANDROID', deviceUid: string) =>
    prisma.terminal.create({
      data: { venueId, name: `${type} ${randomUUID().slice(0, 6)}`, serialNumber: `EFE-${randomUUID().slice(0, 12)}`, type, deviceUid },
      select: { id: true, deviceUid: true },
    })
  aparato = await terminal('POS_ANDROID', UID)
  otro = await terminal('POS_ANDROID', `uid-${randomUUID().slice(0, 8)}`)
  orderId = (
    await prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID(),
        source: 'APP',
        createdById: staffId,
        subtotal: new Prisma.Decimal(1000),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(1000),
        remainingBalance: new Prisma.Decimal(0),
      },
    })
  ).id
  // La principal abierta (la caja que deja el aparato).
  await prisma.cashDrawerSession.create({
    data: { venueId, openedByStaffId: staffId, openedByName: 'Caja', status: 'OPEN', startingAmount: new Prisma.Decimal(500) },
  })

  const haceDosDias = new Date(Date.now() - 2 * 24 * 60 * 60_000)
  await prisma.payment.createMany({
    data: [
      cobro({ terminalId: aparato.id, amount: new Prisma.Decimal(100), tipAmount: new Prisma.Decimal(10) }), // ✅ 110 por su terminal
      cobro({ createdByDeviceUid: UID, amount: new Prisma.Decimal(50.5) }), // ✅ 50.50 por su deviceUid (el POS que lo creó)
      cobro({ terminalId: otro.id, amount: new Prisma.Decimal(999) }), // ✗ otro aparato
      cobro({ terminalId: aparato.id, amount: new Prisma.Decimal(777), createdAt: haceDosDias }), // ✗ otro día
      cobro({ terminalId: aparato.id, amount: new Prisma.Decimal(555), cashRegisterId: barraId }), // ✗ otra caja
      cobro({ terminalId: aparato.id, amount: new Prisma.Decimal(333), method: 'CREDIT_CARD' }), // ✗ tarjeta
    ],
  })
})

afterAll(async () => {
  if (venueId) {
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.cashDrawerSession.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.cashRegister.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
})

it('suma sólo el efectivo de hoy de ESE aparato en la caja que deja (por terminal o por deviceUid)', async () => {
  expect(await efectivoDeHoyDelAparato(venueId, { tipo: 'PRINCIPAL' }, aparato)).toBe(16050) // 110 + 50.50 = $160.50
})

it('sin deviceUid sólo cuenta por su terminal', async () => {
  expect(await efectivoDeHoyDelAparato(venueId, { tipo: 'PRINCIPAL' }, { id: aparato.id, deviceUid: null })).toBe(11000)
})

it('una caja sin sesión abierta (Barra) y «Ninguna» dan 0: su corte ya se hizo o no hay corte', async () => {
  expect(await efectivoDeHoyDelAparato(venueId, { tipo: 'EXTRA', id: barraId }, aparato)).toBe(0)
  expect(await efectivoDeHoyDelAparato(venueId, { tipo: 'NINGUNA' }, aparato)).toBe(0)
})
