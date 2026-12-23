/**
 * Varias cajas (hz:de3ca3e4:D1) contra Postgres REAL: un lote de `/sync/intents` con dos PAY_CASH de cajas distintas pasa por la
 * extensión real de Prisma (`extensionAparatoDelPos` → `conCobroPreparado`) y cada Payment queda con SU caja. Una caja de OTRA sucursal
 * en el payload no se guarda: el cobro queda en la principal.
 *
 * Corre dentro de un contexto de petición (`runWithContext`), como lo abre `requestLogger` en `/sync/intents`.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma, StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { processIntents } from '@/services/mobile/sync.mobile.service'

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

/** Un negocio con turno y caja principal abiertos. Sin limpieza: la base se borra al terminar. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Cajas ${s}`, email: `cajas-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Cajas ${s}`, slug: `cajas-${s}`, seatCapExempt: true } })).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `cajas-${s}@staff.test`, firstName: 'Caja', lastName: 'Varias', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const hace = new Date(Date.now() - 3_600_000)
  const turno = (await prisma.shift.create({ data: { venueId, staffId, startTime: hace, status: 'OPEN' } })).id
  await prisma.cashDrawerSession.create({
    data: {
      venueId,
      shiftId: turno,
      openedByStaffId: staffId,
      openedByName: 'Caja',
      openedAt: hace,
      status: 'OPEN',
      startingAmount: new Prisma.Decimal(0),
    },
  })
  const barra = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  return { venueId, staffId, barra }
}

const cuenta = (venueId: string, staffId: string, total: number) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: `C-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(total),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
      createdById: staffId,
    },
  })

describe('/sync/intents · cada PAY_CASH guarda SU caja (extensión real de Prisma)', () => {
  it('dos cobros de cajas distintas en un lote: uno en la principal y otro en «Barra»; una caja de otra sucursal queda en la principal', async () => {
    const n = await negocio()
    const otra = await negocio()
    const [a, b, c] = await Promise.all([
      cuenta(n.venueId, n.staffId, 50),
      cuenta(n.venueId, n.staffId, 60),
      cuenta(n.venueId, n.staffId, 70),
    ])
    const pay = (seq: number, orderId: string, amountCents: number, cajaDelCobro: string) => ({
      id: randomUUID(),
      seq,
      type: 'PAY_CASH',
      payload: { orderId, amountCents, tipCents: 0, cajaDelCobro },
    })

    const acks = await runWithContext(
      { correlationId: randomUUID(), source: 'http', entrypoint: 'POST /api/v1/mobile/venues/:id/sync/intents' },
      () =>
        processIntents({
          venueId: n.venueId,
          staffId: n.staffId,
          deviceId: `aparato-${n.venueId}`,
          intents: [pay(1, a.id, 5000, 'PRINCIPAL'), pay(2, b.id, 6000, n.barra), pay(3, c.id, 7000, otra.barra)] as any,
          authorizeIntent: () => true,
        }),
    )
    expect(acks.map(x => x.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])

    const pagos = await prisma.payment.findMany({
      where: { venueId: n.venueId, orderId: { in: [a.id, b.id, c.id] } },
      select: { orderId: true, cashRegisterId: true, sinCaja: true, horaDelCobro: true },
    })
    const de = (orderId: string) => pagos.find(p => p.orderId === orderId)
    expect(pagos).toHaveLength(3)
    expect(de(a.id)).toMatchObject({ cashRegisterId: null, sinCaja: false })
    expect(de(b.id)).toMatchObject({ cashRegisterId: n.barra, sinCaja: false })
    expect(de(c.id)).toMatchObject({ cashRegisterId: null, sinCaja: false })
    // Sin aparato conocido no hay hora segura del cobro (la red de seguridad no la usa).
    expect(pagos.every(p => p.horaDelCobro === null)).toBe(true)
  })
})
