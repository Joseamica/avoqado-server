/**
 * Botón «Coach» del kiosco contra Postgres real (30-nov): los candados consultivos de verdad (con su `::text`), la llave única
 * del `actionId`, el resultado guardado en JSON y el tope de PIN malos de la sucursal.
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   npx jest --selectProjects=integration --testPathPattern "kiosk/kioskCoachClock" --detectOpenHandles=false --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { checarCoachEnKiosco, TOPE_PIN_MALOS } from '@/services/mobile/kioskCoachClock.service'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const PIN = String(100000 + Math.floor(Math.random() * 899999))
let orgId: string
let venueId: string
let staffId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: `Coach ${sufijo}`, email: `coach-${sufijo}@example.test`, phone: '5500000000' } })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Coach ${sufijo}`, slug: `coach-${sufijo}` } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: `coach-${sufijo}@example.test`,
        firstName: 'Lucía',
        lastName: 'Coach',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: [{ venueId, role: 'HOST', active: true, pin: PIN }] },
      },
    })
  ).id
})

beforeEach(async () => {
  if (!staffId || !venueId) throw new Error('La preparación no creó a la persona de prueba')
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.kioskCoachAction.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  if (!orgId || !venueId || !staffId) return
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.kioskCoachAction.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('entrada, el reintento con el mismo actionId contesta lo mismo sin escribir, y el siguiente toque es la salida', async () => {
  const primerToque = randomUUID()
  const entrada = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: primerToque })
  expect(entrada).toMatchObject({ result: 'CLOCKED_IN', firstName: 'Lucía' })

  // Respuesta perdida: la D3 reintenta con el MISMO actionId.
  await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: primerToque })).resolves.toEqual(entrada)
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)

  const salida = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() })
  expect(salida.result).toBe('CLOCKED_OUT')
  const checadas = await prisma.timeEntry.findMany({ where: { staffId }, take: 5 })
  expect(checadas).toHaveLength(1)
  expect(checadas[0].status).toBe('CLOCKED_OUT')
  expect(await prisma.kioskCoachAction.count({ where: { venueId } })).toBe(2)
})

it('dos toques a la vez con el mismo actionId: una sola entrada y el mismo cuerpo para los dos', async () => {
  const toque = randomUUID()
  const [a, b] = await Promise.all([
    checarCoachEnKiosco({ venueId, pin: PIN, actionId: toque }),
    checarCoachEnKiosco({ venueId, pin: PIN, actionId: toque }),
  ])
  expect(a).toEqual(b)
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)
})

it(`PIN malo: 422 y cuenta; con ${TOPE_PIN_MALOS} fallos en la sucursal, el PIN bueno también recibe 429`, async () => {
  for (let i = 0; i < TOPE_PIN_MALOS; i++) {
    await expect(checarCoachEnKiosco({ venueId, pin: '0000', actionId: randomUUID() })).rejects.toMatchObject({
      statusCode: 422,
      code: 'PIN_INCORRECTO',
    })
  }
  const err = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() }).catch(e => e)
  expect(err).toMatchObject({ statusCode: 429, code: 'DEMASIADOS_INTENTOS' })
  expect(err.retryAfterSeconds).toBeGreaterThan(0)
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(0)
})
