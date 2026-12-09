/**
 * Bandeja de casos de dinero (hz:38974bf4:D2) contra Postgres de verdad: todo caso nace con negocio, responsable y plazo SIN que
 * su escritor lo mande. Lo ponen el disparador `money_anomaly_fill_venue` y los defaults de la migración `casos_de_dinero`, así
 * que los 11 escritores de hoy (y los de mañana) quedan cubiertos sin tocarlos.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { exigirBaseDesechable } from '../payments/webhookCheckpoint.fixture'

const fixture = `casonace-${randomUUID()}`
const venueId = fixture
const otraSucursal = `${fixture}-otra`
let reservationId = ''
const TRES_DIAS = 3 * 24 * 3_600_000
const llave = (n: string) => `${fixture}:${n}`

beforeAll(async () => {
  exigirBaseDesechable()
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  for (const id of [venueId, otraSucursal]) {
    await prisma.venue.create({
      data: { id, organizationId: fixture, name: id, slug: id, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
  }
  const inicio = new Date(Date.now() + 86_400_000)
  const fin = new Date(inicio.getTime() + 3_600_000)
  const r = await prisma.reservation.create({
    data: { venueId, confirmationCode: fixture.slice(-10), startsAt: inicio, endsAt: fin, duration: 60, blockedEndsAt: fin },
  })
  reservationId = r.id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { startsWith: fixture } } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otraSucursal] } } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
  await prisma.$disconnect()
})

const nace = (n: string, data: Record<string, unknown>) =>
  prisma.moneyAnomaly.create({
    data: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave(n), expectedState: {}, observedState: {}, ...data },
  })

describe('Un caso de dinero nace con negocio, responsable y plazo', () => {
  it('toma el negocio del estado esperado', async () => {
    const c = await nace('esperado', { expectedState: { venueId } })
    expect(c.venueId).toBe(venueId)
  })

  it('toma el negocio del estado observado si el esperado no lo trae', async () => {
    const c = await nace('observado', { observedState: { venueId } })
    expect(c.venueId).toBe(venueId)
  })

  it('toma el negocio de la reserva si ningún estado lo trae', async () => {
    const c = await nace('reserva', { reservationId })
    expect(c.venueId).toBe(venueId)
  })

  it('el negocio que manda el escritor gana', async () => {
    const c = await nace('explicito', { venueId: otraSucursal, expectedState: { venueId } })
    expect(c.venueId).toBe(otraSucursal)
  })

  it('sin negocio en ningún lado queda vacío, sin fallar', async () => {
    const c = await nace('sin-negocio', { reservationId: 'no-existe' })
    expect(c.venueId).toBeNull()
  })

  it('el responsable es Avoqado y vence en 3 días (UTC), con la sesión en UTC y en Ciudad de México', async () => {
    for (const zona of ['UTC', 'America/Mexico_City']) {
      const [c] = await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zona}'`)
        const creado = await tx.moneyAnomaly.create({
          data: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave(`zona-${zona}`), expectedState: {}, observedState: {} },
        })
        return [creado]
      })
      expect(c.owner).toBe('Avoqado')
      expect(c.dueAt).not.toBeNull()
      expect(Math.abs(c.dueAt!.getTime() - (Date.now() + TRES_DIAS))).toBeLessThan(5 * 60_000)
    }
  })

  it('un upsert sobre una llave que ya existe conserva la fila (negocio y plazo no cambian)', async () => {
    const primero = await nace('upsert', { expectedState: { venueId } })
    const segundo = await prisma.moneyAnomaly.upsert({
      where: { stripeEventId_category: { stripeEventId: llave('upsert'), category: 'PRUEBA_CASO_NACE' } },
      create: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave('upsert'), expectedState: { venueId: otraSucursal }, observedState: {} },
      update: {},
    })
    expect(segundo.id).toBe(primero.id)
    expect(segundo.venueId).toBe(venueId)
    expect(segundo.dueAt?.getTime()).toBe(primero.dueAt?.getTime())
  })

  it('createMany con skipDuplicates también llena el negocio (el camino de casi todos los escritores)', async () => {
    const { count } = await prisma.moneyAnomaly.createMany({
      data: [{ category: 'PRUEBA_CASO_NACE', stripeEventId: llave('createMany'), expectedState: {}, observedState: { venueId } }],
      skipDuplicates: true,
    })
    expect(count).toBe(1)
    const fila = await prisma.moneyAnomaly.findUnique({
      where: { stripeEventId_category: { stripeEventId: llave('createMany'), category: 'PRUEBA_CASO_NACE' } },
    })
    expect(fila?.venueId).toBe(venueId)
    expect(fila?.owner).toBe('Avoqado')
  })
})
