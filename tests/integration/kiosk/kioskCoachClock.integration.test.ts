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
import { clockOut as salidaPos } from '@/services/mobile/time-entry.mobile.service'
import { aparcarLaSiguienteTransaccion, aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const PIN = String(100000 + Math.floor(Math.random() * 899999))
const PIN_MARTA = String(Number(PIN) + 1)
let orgId: string
let venueId: string
let staffId: string
let martaId: string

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
  martaId = (
    await prisma.staff.create({
      data: {
        email: `coach2-${sufijo}@example.test`,
        firstName: 'Marta',
        lastName: 'Coach',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: [{ venueId, role: 'HOST', active: true, pin: PIN_MARTA }] },
      },
    })
  ).id
})

beforeEach(async () => {
  if (!staffId || !martaId || !venueId) throw new Error('La preparación no creó a las personas de prueba')
  await prisma.timeEntry.deleteMany({ where: { staffId: { in: [staffId, martaId] } } })
  await prisma.kioskCoachAction.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  if (!orgId || !venueId || !staffId) return
  await prisma.timeEntry.deleteMany({ where: { staffId: { in: [staffId, martaId].filter(Boolean) } } })
  await prisma.kioskCoachAction.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: [staffId, martaId].filter(Boolean) } } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('una checada que el gerente agregó a mano y que terminó hace un minuto no cuenta como «ya checaste» (hz:47a60776:D3)', async () => {
  const hace = (min: number) => new Date(Date.now() - min * 60_000)
  const base = { staffId, venueId, clockInTime: hace(60), clockOutTime: hace(1), status: 'CLOCKED_OUT' as const }
  const agregada = await prisma.timeEntry.create({ data: { ...base, agregadaAMano: true } })
  expect(await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() })).toMatchObject({ result: 'CLOCKED_IN' })
  expect(await prisma.timeEntry.count({ where: { staffId, clockOutTime: null } })).toBe(1)

  // Sin la marca es la salida que ella acaba de checar: el segundo toque no abre otro turno.
  await prisma.timeEntry.deleteMany({ where: { staffId, id: { not: agregada.id } } })
  await prisma.timeEntry.update({ where: { id: agregada.id }, data: { agregadaAMano: false } })
  expect(await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() })).toMatchObject({ result: 'CLOCKED_OUT' })
  expect(await prisma.timeEntry.count({ where: { staffId, clockOutTime: null } })).toBe(0)
})

it('entrada, el reintento con el mismo actionId contesta lo mismo sin escribir, y el siguiente toque es la salida', async () => {
  const primerToque = randomUUID()
  const entrada = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: primerToque })
  expect(entrada).toMatchObject({ result: 'CLOCKED_IN', firstName: 'Lucía' })

  // Respuesta perdida: la D3 reintenta con el MISMO actionId.
  await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: primerToque })).resolves.toEqual({ ...entrada, replayed: true })
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)

  // Más de 5 min después (antes, la regla de checada repetida contestaría la misma entrada).
  const despues = new Date(Date.now() + 6 * 60_000)
  const salida = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: () => despues })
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
  // El mismo cuerpo; la que llegó después sale de lo guardado y lo dice (r3 #25).
  const sinMarca = ({ replayed: _marca, ...cuerpo }: { replayed?: boolean } & Record<string, unknown>) => cuerpo
  expect(sinMarca(a)).toEqual(sinMarca(b))
  expect([a.replayed, b.replayed].filter(Boolean)).toHaveLength(1)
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

it('r1 #2: el reenvío del MISMO PIN malo no gasta otro intento, y la checada ya hecha se contesta aunque la sucursal llegue al tope', async () => {
  const hecha = randomUUID()
  const entrada = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: hecha })

  const mismoToque = randomUUID()
  for (let i = 0; i < 3; i++) {
    await expect(checarCoachEnKiosco({ venueId, pin: '0000', actionId: mismoToque })).rejects.toMatchObject({ statusCode: 422 })
  }
  const contados = await prisma.kioskCheckInAttempt.aggregate({ where: { venueId, scope: 'coach-pin-fail' }, _sum: { count: true } })
  expect(contados._sum.count).toBe(1)

  // La sucursal llega al tope con otros PIN malos.
  for (let i = 0; i < TOPE_PIN_MALOS - 1; i++) {
    await checarCoachEnKiosco({ venueId, pin: '0000', actionId: randomUUID() }).catch(() => {})
  }
  await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() })).rejects.toMatchObject({ statusCode: 429 })
  // El reintento de la checada que sí se hizo contesta lo mismo.
  await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: hecha })).resolves.toEqual({ ...entrada, replayed: true })
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)
})

it('la llave es (actionId, persona): el mismo actionId con el PIN de OTRA coach registra la suya', async () => {
  const pendiente = randomUUID()
  const deLucia = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: pendiente })
  // La D3 reusa el actionId pendiente en el siguiente «Registrar», y quien teclea es otra coach.
  const deMarta = await checarCoachEnKiosco({ venueId, pin: PIN_MARTA, actionId: pendiente })

  expect(deLucia).toMatchObject({ result: 'CLOCKED_IN', firstName: 'Lucía' })
  expect(deMarta).toMatchObject({ result: 'CLOCKED_IN', firstName: 'Marta' })
  expect(await prisma.timeEntry.count({ where: { staffId: martaId, status: 'CLOCKED_IN' } })).toBe(1)
  // Y el reintento de cada una contesta lo suyo.
  await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: pendiente })).resolves.toEqual({ ...deLucia, replayed: true })
  await expect(checarCoachEnKiosco({ venueId, pin: PIN_MARTA, actionId: pendiente })).resolves.toEqual({ ...deMarta, replayed: true })
})

it('r2 #2: las huellas de PIN malo son un CONJUNTO por actionId (base real: varias filas sin persona con el mismo actionId)', async () => {
  const toque = randomUUID()
  await expect(checarCoachEnKiosco({ venueId, pin: '0000', actionId: toque })).rejects.toMatchObject({ statusCode: 422 })
  await expect(checarCoachEnKiosco({ venueId, pin: '0001', actionId: toque })).rejects.toMatchObject({ statusCode: 422 })
  // Llega tarde el reenvío del primero.
  await expect(checarCoachEnKiosco({ venueId, pin: '0000', actionId: toque })).rejects.toMatchObject({ statusCode: 422 })

  const contados = await prisma.kioskCheckInAttempt.aggregate({ where: { venueId, scope: 'coach-pin-fail' }, _sum: { count: true } })
  expect(contados._sum.count).toBe(2)
  expect(await prisma.kioskCoachAction.count({ where: { actionId: toque, staffId: null } })).toBe(2)
})

describe('checada repetida (r4: como los relojes checadores; r5 #30: 5 min)', () => {
  const base = new Date()
  const a = (seg: number) => () => new Date(base.getTime() + seg * 1000)

  it('entrada; a los 30 s, con otra llave (respuesta perdida) y con otra coach en medio → la MISMA entrada; a los 5 min 1 s → salida', async () => {
    const entrada = await checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: a(0) })
    expect(entrada).toMatchObject({ result: 'CLOCKED_IN', at: base.toISOString() })

    // Otra coach checa en medio.
    await expect(checarCoachEnKiosco({ venueId, pin: PIN_MARTA, actionId: randomUUID(), reloj: a(10) })).resolves.toMatchObject({
      result: 'CLOCKED_IN',
      firstName: 'Marta',
    })

    // La respuesta de la primera se perdió: la coach vuelve a poner su PIN (llave nueva) a los 30 s.
    await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: a(30) })).resolves.toEqual({
      result: 'CLOCKED_IN',
      firstName: 'Lucía',
      at: base.toISOString(),
      replayed: true,
    })
    expect(await prisma.timeEntry.count({ where: { staffId, status: 'CLOCKED_IN' } })).toBe(1)

    // A los 4 min 59 s todavía es la misma entrada.
    await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: a(299) })).resolves.toMatchObject({
      result: 'CLOCKED_IN',
      replayed: true,
    })
    // A los 5 min 1 s ya es su salida.
    await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: a(301) })).resolves.toMatchObject({
      result: 'CLOCKED_OUT',
    })
    // Y otro toque a los 30 s de esa salida contesta la misma salida, sin abrir otra entrada.
    await expect(checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID(), reloj: a(331) })).resolves.toMatchObject({
      result: 'CLOCKED_OUT',
      replayed: true,
    })
    expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)
  })
})

it('🔴 r5 #34: la salida del POS toma el candado de la persona: el kiosco la espera y contesta esa salida, sin abrir otro turno', async () => {
  // La coach tiene su entrada de hace 1 h.
  await prisma.timeEntry.create({
    data: { staffId, venueId, clockInTime: new Date(Date.now() - 3_600_000), status: 'CLOCKED_IN' },
  })
  // El orden de Codex: el POS guarda la salida mientras el kiosco decide. Se aparca la transacción del POS con sus candados.
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  let pos: Promise<unknown> | undefined
  let kiosco: Promise<unknown> | undefined
  try {
    pos = salidaPos({ venueId, pin: PIN })
    const pidPos = await aTiempo(aparcada.pid, 10_000, 'la salida del POS no llegó a su candado')

    kiosco = checarCoachEnKiosco({ venueId, pin: PIN, actionId: randomUUID() })
    // El kiosco espera el candado de la persona que tiene el POS.
    const espera = await esperarBloqueado(prisma, { bloqueadoPor: [pidPos], consulta: /pg_advisory_xact_lock/ })
    expect(espera).not.toBeNull()
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
  }

  const [rPos, rKiosco] = await Promise.allSettled([pos!, kiosco!])
  expect(rPos.status).toBe('fulfilled')
  expect(rKiosco).toMatchObject({ status: 'fulfilled', value: { result: 'CLOCKED_OUT', replayed: true } })
  expect(await prisma.timeEntry.count({ where: { staffId } })).toBe(1)
  expect(await prisma.timeEntry.count({ where: { staffId, clockOutTime: null } })).toBe(0)
})
