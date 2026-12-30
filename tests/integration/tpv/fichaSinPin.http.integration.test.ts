/**
 * 🔴 La ficha de la sucursal que pide la terminal no entrega el PIN de nadie (hz:b18b3ed3:D2), por HTTP y contra Postgres real.
 *
 * Los PIN de aquí son de 10 dígitos a propósito: se buscan en el cuerpo crudo de la respuesta, vengan en el campo que vengan.
 *
 * Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci --testPathPattern fichaSinPin.http
 */
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole, TerminalType } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import prisma from '@/utils/prismaClient'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const PIN = { OWNER: '9173645201', MANAGER: '9173645202', WAITER: '9173645203' } as const
type Puesto = keyof typeof PIN
const PIN_DE_BAJA = '9173645209'
const suf = randomUUID().slice(0, 8)
const serie = `AVQD-SINPIN${suf.toUpperCase()}`
const staffIds: Partial<Record<StaffRole, string>> = {}
let orgId: string | undefined
let venueId: string | undefined
let server: Server

const alta = async (role: StaffRole, pin: string | null, active = true) => {
  const { id } = await prisma.staff.create({
    data: { email: `${role}-${active}-${suf}@staff.test`.toLowerCase(), firstName: role, lastName: 'Prueba', active: true },
  })
  staffIds[role] = id // antes de ligarla: si lo que sigue falla, la limpieza ya sabe a quién borrar
  await prisma.staffVenue.create({ data: { staffId: id, venueId: venueId!, role, pin, active } })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: `Sin PIN ${suf}`, email: `sin-pin-${suf}@example.test`, phone: '5500000000' } })
  ).id
  venueId = (
    await prisma.venue.create({ data: { organizationId: orgId, name: 'Sucursal de prueba', slug: `sin-pin-${suf}`, status: 'ACTIVE' } })
  ).id
  for (const role of Object.keys(PIN) as Puesto[]) await alta(role, PIN[role])
  await alta('CASHIER', null) // sin PIN: ya salía en null
  await alta('KITCHEN', PIN_DE_BAJA, false) // dada de baja: no sale en la ficha
  await prisma.terminal.create({
    data: {
      venueId,
      name: 'Caja 1',
      type: TerminalType.TPV_ANDROID,
      brand: 'PAX',
      serialNumber: serie,
      status: 'ACTIVE',
      activatedAt: new Date(),
    },
  })
  server = app.listen(0)
})

afterAll(async () => {
  await new Promise(listo => (server ? server.close(listo) : listo(undefined)))
  if (!orgId) return
  if (venueId) {
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.venueRolePermission.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: { in: Object.values(staffIds) } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const entrar = (pin: string) => request(server).post(`/api/v1/tpv/venues/${venueId}/auth`).send({ pin, serialNumber: serie })
const ficha = (token: string) => request(server).get(`/api/v1/tpv/venues/${venueId}`).set('Authorization', `Bearer ${token}`)
const sinPinDeNadie = (r: request.Response) => {
  expect(r.status).toBe(200)
  for (const pin of [...Object.values(PIN), PIN_DE_BAJA]) expect(r.text).not.toContain(pin)
  expect(r.body.staff.map((s: { role: string }) => s.role).sort()).toEqual(['CASHIER', 'MANAGER', 'OWNER', 'WAITER'])
  for (const fila of r.body.staff) {
    expect(fila).toEqual({
      id: expect.any(String),
      pin: null, // la llave se queda: no se quitan campos de la API
      role: fila.role,
      active: true,
      staff: {
        id: staffIds[fila.role as StaffRole],
        firstName: fila.role,
        lastName: 'Prueba',
        email: expect.stringContaining('@staff.test'),
        employeeCode: null,
      },
    })
  }
}

describe('la ficha de la sucursal no trae el PIN del personal', () => {
  it.each(Object.keys(PIN) as Puesto[])('🔴 %s entra a la terminal con su PIN y en la ficha no viene el de nadie', async puesto => {
    const sesion = await entrar(PIN[puesto])
    expect(sesion.status).toBe(200)

    sinPinDeNadie(await ficha(sesion.body.accessToken))
  })

  it('🔴 un MESERO con su sesión del panel, sin terminal, tampoco los recibe', async () => {
    // De fábrica no entra al panel (hz:e255fb63:D1): el dueño se lo dio.
    await prisma.venueRolePermission.create({
      data: { venueId: venueId!, role: 'WAITER', modifiedBy: staffIds.OWNER!, ...listaExacta('WAITER', ['panel:access']) },
    })
    sinPinDeNadie(await ficha(generateAccessToken(staffIds.WAITER!, orgId!, venueId!, StaffRole.WAITER)))
  })
})

describe('regresión', () => {
  it('lo que la terminal sí usa sigue llegando: nombre, dirección, ajustes y encabezado del ticket', async () => {
    const { body } = await ficha((await entrar(PIN.WAITER)).body.accessToken)
    expect(body).toMatchObject({ id: venueId, name: 'Sucursal de prueba', receiptInfo: expect.any(Object) })
    for (const llave of ['address', 'city', 'state', 'zipCode', 'logo', 'legalName', 'rfc', 'settings', 'posConnectionStatus'])
      expect(body).toHaveProperty(llave)
  })

  it('el PIN sigue guardado y sigue abriendo la terminal; uno equivocado, no', async () => {
    const fila = await prisma.staffVenue.findFirst({ where: { venueId, staffId: staffIds.WAITER }, select: { pin: true } })
    expect(fila?.pin).toBe(PIN.WAITER)
    expect((await entrar('9173640000')).status).toBe(404)
  })
})
