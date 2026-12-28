/**
 * hz:4c6cc82a:D4 · en un celular, el reloj checador pide que alguien activo del negocio haya entrado ahí con su cuenta. Por HTTP y contra
 * Postgres real: el aparato se registra solo al entrar, con los encabezados de la app. Tabletas, computadoras, equipos de mostrador, de mano y
 * los que no se sabe qué son siguen igual.
 */
import type { Server } from 'http'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { venueRateLimiter } from '@/middlewares/pin-login-rate-limit.middleware'
import { hardDeleteTeamMember, removeTeamMember, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { deleteOwnAccount } from '@/services/mobile/auth.mobile.service'
import { removeFromOrganization, removeFromVenue, updateStaff } from '@/services/superadmin/staff.superadmin.service'

import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

jest.setTimeout(60_000)

const CLAVE = 'Prueba-1234'
const PIN_MALO = '000000'
const CHECADOR = ['identify', 'clock-in', 'clock-out', 'break/start', 'break/end']
const AVISO = 'Para usar el reloj checador en este celular, alguien del equipo tiene que entrar con su cuenta.'

let server: Server
let f: FixtureDeDepositos
let hash: string
let n = 0
const creados: string[] = []
const otrosNegocios: string[] = []

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  hash = await bcrypt.hash(CLAVE, 4)
  f = await crearFixtureDeDepositos('CELCH')
  await prisma.venue.updateMany({ where: { id: { in: [f.venueA, f.venueB] } }, data: { status: 'ACTIVE' } })
})

afterAll(async () => {
  if (f?.venueA) {
    await prisma.timeEntry.deleteMany({ where: { venueId: f.venueA } })
    await prisma.terminal.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
    await prisma.staff.deleteMany({ where: { id: { in: creados } } })
    await prisma.venue.deleteMany({ where: { organizationId: { in: otrosNegocios } } })
    await prisma.organization.deleteMany({ where: { id: { in: otrosNegocios } } })
    await f.destruir()
  }
  await new Promise<void>(listo => server.close(() => listo()))
})

beforeEach(() => venueRateLimiter.resetKey(`pin-login:venue:${f.venueA}`))

type Aparato = Record<string, string>
/** Lo que manda ANDROID en cada petición. Un encabezado vacío no viaja. */
const aparato = (clase: string, fabricante = 'samsung', modelo = 'SM-A276U'): Aparato =>
  Object.fromEntries(
    Object.entries({
      'x-device-id': `ap-${++n}-${f.sufijo}`,
      'x-device-platform': 'ANDROID',
      'x-device-manufacturer': fabricante,
      'x-device-model': modelo,
      'x-device-form-factor': clase,
    }).filter(([, valor]) => valor),
  )
const celular = () => aparato('PHONE')
const fila = (ap: Aparato) => ({ venueId_deviceUid: { venueId: f.venueA, deviceUid: ap['x-device-id'] } })

async function persona(role: StaffRole = StaffRole.WAITER) {
  const pin = String(100000 + ++n)
  const s = await prisma.staff.create({
    data: {
      email: `p${++n}-${f.sufijo}@test.mx`.toLowerCase(),
      firstName: 'Persona',
      lastName: 'Prueba',
      emailVerified: true,
      password: hash,
      organizations: { create: { organizationId: f.orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
      venues: { create: { venueId: f.venueA, role, active: true, pin } },
    },
    include: { venues: true },
  })
  creados.push(s.id)
  return { id: s.id, email: s.email, pin, sv: s.venues[0].id }
}
type Persona = Awaited<ReturnType<typeof persona>>

// Cada petición sale de su propia IP: el tope por IP vive en memoria y se mezclaría entre pruebas.
const ip = () => ({ 'X-Forwarded-For': `10.6.${Math.floor(++n / 250) % 250}.${n % 250}` })
async function entrar(quien: Persona, ap: Aparato) {
  const r = await request(server)
    .post('/api/v1/mobile/auth/login')
    .set({ ...ip(), ...ap })
    .send({ email: quien.email, password: CLAVE })
  expect(r.status).toBe(200)
}
const checar = (ruta: string, pin: string, ap: Aparato) =>
  request(server)
    .post(`/api/v1/mobile/venues/${f.venueA}/time-clock/${ruta}`)
    .set({ ...ip(), ...ap })
    .send({ pin })
const desactivar = (quien: Persona) => removeTeamMember(f.venueA, quien.sv, StaffRole.OWNER)
const loQueVe = ({ status, body }: request.Response) => ({ status, code: body.code, message: body.message })
const gastados = async () => (await venueRateLimiter.getKey(`pin-login:venue:${f.venueA}`))?.totalHits ?? 0

/** Alguien entra con su cuenta en el aparato y después lo desactivan; `companero` nunca entró ahí. */
async function soloEntroQuienYaNoEsta(ap: Aparato) {
  const [quien, companero] = [await persona(), await persona()]
  await entrar(quien, ap)
  expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  await desactivar(quien)
  return { quien, companero }
}

async function activoEnOtroNegocio(quien: Persona, role: StaffRole) {
  const clave = `otro${++n}-${f.sufijo}`.toLowerCase()
  const { id, venues } = await prisma.organization.create({
    data: {
      name: clave,
      email: `${clave}@test.mx`,
      phone: '5500000000',
      venues: { create: { name: clave, slug: clave, status: 'ACTIVE' } },
    },
    include: { venues: true },
  })
  otrosNegocios.push(id)
  await prisma.staffVenue.create({ data: { staffId: quien.id, venueId: venues[0].id, role, active: true } })
}

const cerrado = { status: 409, code: 'APARATO_SIN_NADIE_ACTIVO', message: AVISO }

describe('un celular donde ya no queda nadie activo de los que entraron', () => {
  it('🔴 las cinco rutas contestan lo mismo con el PIN bueno y con uno malo, dicen qué hacer y no gastan intentos del negocio', async () => {
    const ap = celular()
    const { companero } = await soloEntroQuienYaNoEsta(ap)
    for (const ruta of CHECADOR) {
      const [bueno, malo] = [loQueVe(await checar(ruta, companero.pin, ap)), loQueVe(await checar(ruta, PIN_MALO, ap))]
      expect([ruta, bueno]).toEqual([ruta, cerrado])
      expect([ruta, malo]).toEqual([ruta, cerrado])
    }
    expect(await gastados()).toBe(0)
    expect(await prisma.timeEntry.count({ where: { staffId: companero.id } })).toBe(0)
  })

  it.each<[string, (p: Persona) => Promise<unknown>]>([
    ['«Activo» apagado en su ficha', p => updateTeamMember(f.venueA, p.sv, { active: false, callerRole: StaffRole.OWNER })],
    ['«Eliminar permanentemente»', p => hardDeleteTeamMember(f.venueA, p.sv, true, f.duena)],
    ['SUPERADMIN: fuera de la sucursal', p => removeFromVenue(p.id, f.venueA, f.ana)],
    ['SUPERADMIN: fuera de la organización', p => removeFromOrganization(p.id, f.orgId, f.ana)],
    ['SUPERADMIN: cuenta inactiva', p => updateStaff(p.id, { active: false }, f.ana)],
    ['«Eliminar mi cuenta» en la app', p => deleteOwnAccount(p.id)],
  ])('🔴 igual con %s', async (_caso, baja) => {
    const ap = celular()
    const [quien, companero] = [await persona(), await persona()]
    await entrar(quien, ap)
    await baja(quien)
    expect(loQueVe(await checar('identify', companero.pin, ap))).toEqual(cerrado)
  })

  it('🔴 que siga activo en otro negocio no cuenta', async () => {
    const ap = celular()
    const { quien, companero } = await soloEntroQuienYaNoEsta(ap)
    await activoEnOtroNegocio(quien, StaffRole.WAITER)
    expect(loQueVe(await checar('identify', companero.pin, ap))).toEqual(cerrado)
  })

  it('vuelve a checar en cuanto alguien del equipo entra con su cuenta', async () => {
    const ap = celular()
    const { companero } = await soloEntroQuienYaNoEsta(ap)
    expect((await checar('clock-in', companero.pin, ap)).status).toBe(409)
    await entrar(companero, ap)
    expect((await checar('clock-in', companero.pin, ap)).status).toBe(201)
  })

  it('vuelve a checar si reactivan a quien entró', async () => {
    const ap = celular()
    const { quien, companero } = await soloEntroQuienYaNoEsta(ap)
    expect((await checar('identify', companero.pin, ap)).status).toBe(409)
    await prisma.staffVenue.update({ where: { id: quien.sv }, data: { active: true } })
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  })
})

describe('sigue igual', () => {
  it.each<[string, () => Aparato]>([
    ['una tableta', () => aparato('TABLET', 'samsung', 'SM-X210')],
    ['la computadora de Windows', () => aparato('TABLET', 'Avoqado', 'Windows 11')],
    ['una computadora que se registró con la ventana chica', () => aparato('PHONE', 'Avoqado', 'Windows 11')],
    ['un equipo de escritorio', () => aparato('DESKTOP', 'Avoqado', 'Windows 11')],
    ['un equipo de mostrador', () => aparato('COUNTERTOP_POS', 'SUNMI', 'D3')],
    ['un equipo de mano', () => aparato('HANDHELD_POS', 'PAX', 'A910S')],
    ['un equipo de mano que la app mandó como celular', () => aparato('PHONE', 'sprd', 'N86')],
    ['una tableta que la app mandó como celular', () => aparato('PHONE', 'samsung', 'SM-X133')],
    ['un celular que no dijo su modelo', () => aparato('PHONE', 'samsung', '')],
    ['uno que no se sabe qué es', () => aparato('', 'marca rara', 'modelo raro')],
  ])('%s donde sólo entró alguien que ya no está activo', async (_caso, cual) => {
    const ap = cual()
    const { companero } = await soloEntroQuienYaNoEsta(ap)
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
    expect((await checar('identify', PIN_MALO, ap)).status).toBe(401)
  })

  it.each([
    ['sin clase guardada', { formFactor: null }],
    ['dado de alta por el negocio con su serie', { selfRegistered: false }],
    ['sin última persona', { lastStaffId: null }],
  ])('un celular %s', async (_caso, data) => {
    const ap = celular()
    const { companero } = await soloEntroQuienYaNoEsta(ap)
    await prisma.terminal.update({ where: fila(ap), data })
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  })

  it('un celular donde antes entró un compañero que sigue activo, aunque la última persona ya no esté', async () => {
    const ap = celular()
    const [companero, quien] = [await persona(), await persona()]
    await entrar(companero, ap)
    await entrar(quien, ap)
    await desactivar(quien)
    expect((await prisma.terminal.findUniqueOrThrow({ where: fila(ap) })).lastStaffId).toBe(quien.id)
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  })

  it('un celular de alguien que sigue activo en otra sucursal del mismo negocio', async () => {
    const ap = celular()
    const { quien, companero } = await soloEntroQuienYaNoEsta(ap)
    await prisma.staffVenue.create({ data: { staffId: quien.id, venueId: f.venueB, role: StaffRole.WAITER, active: true } })
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  })

  it('un celular donde entró un superadmin de Avoqado, que no es del negocio', async () => {
    const ap = celular()
    const { quien, companero } = await soloEntroQuienYaNoEsta(ap)
    await activoEnOtroNegocio(quien, StaffRole.SUPERADMIN)
    expect((await checar('identify', companero.pin, ap)).status).toBe(200)
  })
})
