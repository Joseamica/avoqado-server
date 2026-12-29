/**
 * Entrada y salida en la terminal: tope de PIN equivocados por persona (hz:4c6cc82a:D15), por HTTP y contra Postgres real.
 * Cada quien entra a la terminal con su PIN y checa con esa sesión, como hace la app. Los casos finos (ventana, en paralelo, reenvíos)
 * van en `tests/unit/routes/tpv.timeEntries.topeDePin.routes.test.ts`.
 *
 * Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci --testPathPattern topeDePinDelChecador
 */
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole, TerminalType } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'

const suf = randomUUID().slice(0, 8)
const serie = (n: string) => `AVQD-TOPE${n}${suf.toUpperCase()}`
const [T1, T2, T_OTRA] = [serie('1'), serie('2'), serie('3')]
const PIN_ANA = '7001'
const PIN_BETO = '7002'
const pinDeTurno = (i: number) => String(7100 + i)
let orgId: string | undefined
let centro: string
let norte: string
let ana: string
let beto: string
const staffIds: string[] = []
const venueIds: string[] = []
let server: Server

const alta = async (nombre: string, pin: string, venues: string[]) => {
  const { id } = await prisma.staff.create({
    data: { email: `${nombre}-${suf}@staff.test`, firstName: nombre, lastName: 'Prueba', active: true },
  })
  staffIds.push(id) // antes de ligarla: si lo que sigue falla, la limpieza ya sabe a quién borrar
  for (const venueId of venues)
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role: StaffRole.WAITER, pin, active: true } })
  return id
}
const sucursal = async (nombre: string) => {
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId!, name: nombre, slug: `tope-${nombre}-${suf}`, status: 'ACTIVE' },
  })
  venueIds.push(id)
  return id
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `Tope ${suf}`, email: `tope-${suf}@example.test`, phone: '5500000000' } })).id
  centro = await sucursal('centro')
  norte = await sucursal('norte')
  ana = await alta('ana', PIN_ANA, [centro, norte])
  beto = await alta('beto', PIN_BETO, [centro])
  for (let i = 0; i < 20; i++) await alta(`turno${i}`, pinDeTurno(i), [centro])
  for (const [venueId, serialNumber] of [
    [centro, T1],
    [centro, T2],
    [norte, T_OTRA],
  ])
    await prisma.terminal.create({
      data: {
        venueId,
        name: serialNumber,
        type: TerminalType.TPV_ANDROID,
        brand: 'PAX',
        serialNumber,
        status: 'ACTIVE',
        activatedAt: new Date(),
      },
    })
  server = app.listen(0)
})

afterAll(async () => {
  await new Promise(listo => (server ? server.close(listo) : listo(undefined)))
  if (!orgId) return
  const suyas = { where: { venueId: { in: venueIds } } }
  await prisma.activityLog.deleteMany(suyas)
  await prisma.timeEntry.deleteMany(suyas)
  await prisma.terminal.deleteMany(suyas)
  await prisma.staffVenue.deleteMany(suyas)
  await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const entrar = (venueId: string, serialNumber: string, pin: string) =>
  request(server).post(`/api/v1/tpv/venues/${venueId}/auth`).send({ pin, serialNumber })
const sesion = async (venueId: string, serialNumber: string, pin: string) => {
  const r = await entrar(venueId, serialNumber, pin)
  expect(r.status).toBe(200)
  return { token: r.body.accessToken as string, staffId: r.body.staffId as string }
}
const checar = (token: string, venueId: string, staffId: string, pin: string, ruta = 'clock-in') =>
  request(server).post(`/api/v1/tpv/venues/${venueId}/time-entries/${ruta}`).set('Authorization', `Bearer ${token}`).send({ staffId, pin })
const checadas = (staffId: string) => prisma.timeEntry.count({ where: { staffId } })

it('🔴 al agotar los 10 ya no pasa ni el PIN bueno, en ninguna terminal ni sucursal; a los demás no los frena', async () => {
  const deAna = await sesion(centro, T1, PIN_ANA)
  for (let i = 0; i < 10; i++) {
    const r = await checar(deAna.token, centro, beto, String(8000 + i), i % 2 ? 'clock-out' : 'clock-in')
    expect([r.status, r.body.message]).toEqual([401, 'PIN inválido'])
  }

  // Con el PIN bueno de Beto contesta el aviso y no guarda nada.
  const frenada = await checar(deAna.token, centro, beto, PIN_BETO)
  expect(frenada.status).toBe(429)
  expect(frenada.body.code).toBe('RATE_LIMIT_EXCEEDED')
  expect(frenada.body.message).toBe(
    'No quedó registrada la entrada o salida: hubo demasiados PIN equivocados. Vuelve a intentar en 24 horas o pídele a tu gerente que la registre.',
  )
  expect(await checadas(beto)).toBe(0)

  // Entrar por PIN sigue funcionando para ella; checar no, ni con sesión nueva en otra terminal ni en su otra sucursal.
  const otraSesion = await sesion(centro, T2, PIN_ANA)
  expect((await checar(otraSesion.token, centro, ana, PIN_ANA)).status).toBe(429)
  const enNorte = await sesion(norte, T_OTRA, PIN_ANA)
  expect((await checar(enNorte.token, norte, ana, PIN_ANA, 'clock-out')).status).toBe(429)
  expect(await checadas(ana)).toBe(0)

  // A Beto no lo frena: entra y sale, también en la terminal de ella.
  const deBeto = await sesion(centro, T1, PIN_BETO)
  expect((await checar(deBeto.token, centro, beto, PIN_BETO)).status).toBe(201)
  expect((await checar(deBeto.token, centro, beto, PIN_BETO, 'clock-out')).status).toBe(200)
  expect(await checadas(beto)).toBe(1)
})

it('20 personas checan su entrada seguidas en una terminal y su salida en otra', async () => {
  for (let i = 0; i < 20; i++) {
    const suya = await sesion(centro, T1, pinDeTurno(i))
    expect((await checar(suya.token, centro, suya.staffId, pinDeTurno(i))).status).toBe(201)
    // La segunda vez «ya tiene entrada»: no gasta.
    expect((await checar(suya.token, centro, suya.staffId, pinDeTurno(i))).status).toBe(400)
  }
  for (let i = 0; i < 20; i++) {
    const suya = await sesion(centro, T2, pinDeTurno(i))
    expect((await checar(suya.token, centro, suya.staffId, pinDeTurno(i), 'clock-out')).status).toBe(200)
  }
})
