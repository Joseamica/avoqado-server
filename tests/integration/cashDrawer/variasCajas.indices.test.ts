/**
 * Varias cajas por sucursal (spec 2026-12-03, D-M1…D-M3), contra Postgres de verdad: la «Caja principal» es `cashRegisterId = null`
 * y cada caja EXTRA tiene su propio «una abierta a la vez». Los dos únicos de la principal conservan nombre y columnas, así que
 * `UNICO_CAJA_ABIERTA`, `UNICO_TURNO_ABIERTO` y `cashDrawerIndexesReady` siguen reconociéndolos sin cambio.
 */
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { cashDrawerIndexesReady } from '@/services/dashboard/cashDrawerWho.dashboard.service'
import {
  UNICO_CAJA_ABIERTA,
  UNICO_CAJA_ABIERTA_EXTRA,
  UNICO_TURNO_ABIERTO,
  UNICO_TURNO_ABIERTO_EXTRA,
  esChoqueDelUnico,
} from '@/services/shared/turnoDeCaja'

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base desechable propia de avq-verify, nunca av-db-25.')
}

async function fixture() {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: `VC ${key}`, email: `${key}@example.com`, phone: '5555555555' } })
  const venue = await prisma.venue.create({ data: { name: `VC ${key}`, slug: `vc-${key}`, organizationId: org.id } })
  const staff = await prisma.staff.create({ data: { firstName: 'Caja', lastName: 'Prueba', email: `${key}@staff.test`, active: true } })
  const barra = await prisma.cashRegister.create({ data: { venueId: venue.id, name: 'Barra' } })
  return { key, venueId: venue.id, staffId: staff.id, barraId: barra.id }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const abrirSesion = (f: Fixture, cashRegisterId: string | null) =>
  prisma.cashDrawerSession.create({
    data: {
      venueId: f.venueId,
      openedByStaffId: f.staffId,
      openedByName: 'Caja Prueba',
      startingAmount: new Prisma.Decimal(500),
      cashRegisterId,
    },
  })

const abrirTurno = (f: Fixture, cashRegisterId: string | null) =>
  prisma.shift.create({ data: { venueId: f.venueId, staffId: f.staffId, startTime: new Date(), cashRegisterId } })

/** El error de la promesa; falla la prueba si no truena. */
async function errorDe(p: Promise<unknown>): Promise<unknown> {
  try {
    await p
  } catch (e) {
    return e
  }
  throw new Error('se esperaba un choque y la escritura pasó')
}

describe('varias cajas: una abierta por caja (CashDrawerSession)', () => {
  it('permite una sesión abierta en la principal y otra en una caja extra de la misma sucursal', async () => {
    const f = await fixture()
    await abrirSesion(f, null)
    await abrirSesion(f, f.barraId)
    expect(await prisma.cashDrawerSession.count({ where: { venueId: f.venueId, status: 'OPEN' } })).toBe(2)
  })

  it('rechaza dos abiertas en la principal', async () => {
    const f = await fixture()
    await abrirSesion(f, null)
    const e = await errorDe(abrirSesion(f, null))
    expect(esChoqueDelUnico(e, UNICO_CAJA_ABIERTA)).toBe(true)
    expect(esChoqueDelUnico(e, UNICO_CAJA_ABIERTA_EXTRA)).toBe(false)
  })

  it('rechaza dos abiertas en la misma caja extra', async () => {
    const f = await fixture()
    await abrirSesion(f, f.barraId)
    const e = await errorDe(abrirSesion(f, f.barraId))
    expect(esChoqueDelUnico(e, UNICO_CAJA_ABIERTA_EXTRA)).toBe(true)
    expect(esChoqueDelUnico(e, UNICO_CAJA_ABIERTA)).toBe(false)
  })

  it('una cerrada no estorba (regresión: el único sigue siendo parcial sobre OPEN)', async () => {
    const f = await fixture()
    const a = await abrirSesion(f, f.barraId)
    await prisma.cashDrawerSession.update({ where: { id: a.id }, data: { status: 'CLOSED', closedAt: new Date() } })
    await abrirSesion(f, f.barraId)
  })
})

describe('varias cajas: un turno abierto por caja (Shift)', () => {
  it('permite un turno abierto en la principal y otro en una caja extra de la misma sucursal', async () => {
    const f = await fixture()
    await abrirTurno(f, null)
    await abrirTurno(f, f.barraId)
    expect(await prisma.shift.count({ where: { venueId: f.venueId, status: 'OPEN' } })).toBe(2)
  })

  it('rechaza dos abiertos en la principal', async () => {
    const f = await fixture()
    await abrirTurno(f, null)
    const e = await errorDe(abrirTurno(f, null))
    expect(esChoqueDelUnico(e, UNICO_TURNO_ABIERTO)).toBe(true)
    expect(esChoqueDelUnico(e, UNICO_TURNO_ABIERTO_EXTRA)).toBe(false)
  })

  it('rechaza dos abiertos en la misma caja extra', async () => {
    const f = await fixture()
    await abrirTurno(f, f.barraId)
    const e = await errorDe(abrirTurno(f, f.barraId))
    expect(esChoqueDelUnico(e, UNICO_TURNO_ABIERTO_EXTRA)).toBe(true)
    expect(esChoqueDelUnico(e, UNICO_TURNO_ABIERTO)).toBe(false)
  })
})

describe('varias cajas: índices y CHECK', () => {
  it('cashDrawerIndexesReady() sigue contando los 3 índices por nombre', async () => {
    expect(await cashDrawerIndexesReady()).toBe(true)
  })

  it('Terminal con sinCaja y una caja a la vez falla el CHECK', async () => {
    const f = await fixture()
    const e = await errorDe(
      prisma.terminal.create({
        data: { venueId: f.venueId, name: 'VC', type: 'TPV_ANDROID', sinCaja: true, cashRegisterId: f.barraId },
      }),
    )
    expect(String((e as Error).message)).toMatch(/Terminal_sinCaja_sin_caja_check/)
  })

  it('Terminal en «Ninguna» o en una caja, por separado, sí se guarda', async () => {
    const f = await fixture()
    await prisma.terminal.create({ data: { venueId: f.venueId, name: 'VC ninguna', type: 'TPV_ANDROID', sinCaja: true } })
    await prisma.terminal.create({ data: { venueId: f.venueId, name: 'VC barra', type: 'TPV_ANDROID', cashRegisterId: f.barraId } })
  })
})
