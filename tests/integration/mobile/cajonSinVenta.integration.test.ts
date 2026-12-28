/**
 * «Abrir cajón» sin una venta (hz:e255fb63:D1), por las RUTAS reales y contra Postgres REAL.
 *
 * El POS lo guarda en su disco, manda la orden y sube quién fue cuando hay red. Aquí se prueba lo que ve el dueño: una fila por apertura, de
 * quien la hizo, con quién la autorizó, aunque suba dos veces, con otra persona adentro o después de perder el permiso.
 *
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand \
 *     --testPathPattern "mobile/cajonSinVenta" --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120000)

const s = randomUUID().slice(0, 8)
const APARATO = `caja-${s}`
const PIN = String(100000 + Math.floor(Math.random() * 899999))
const PERMISO = 'cash-drawer:open-no-sale'

let server: Server
let orgId: string
let venueId: string
let otraId: string
type Persona = { id: string; sv: string; token: string }
let cajera: Persona
let gerente: Persona
let mesero: Persona
let deOtra: Persona
const ids: string[] = []

const persona = async (nombre: string, role: 'CASHIER' | 'MANAGER' | 'WAITER', venue = venueId, pin?: string): Promise<Persona> => {
  const p = await prisma.staff.create({
    data: {
      email: `cajon-${nombre}-${s}@example.test`,
      firstName: nombre,
      lastName: 'Prueba',
      organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
      venues: { create: { venueId: venue, role, active: true, pin } },
    },
    include: { venues: true },
  })
  ids.push(p.id)
  const token = jwt.sign({ sub: p.id, orgId, venueId: venue, role, origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET!, {
    issuer: 'avoqado-api',
    audience: 'avoqado-clients',
    expiresIn: '1h',
  })
  return { id: p.id, sv: p.venues[0].id, token }
}

const abrir = (quien: Persona, cuerpo: Record<string, unknown> = {}, venue = venueId) =>
  request(server)
    .post(`/api/v1/mobile/venues/${venue}/cash-drawer/no-sale-opens`)
    .set({ Authorization: `Bearer ${quien.token}`, 'X-Device-ID': APARATO, 'X-Device-Time': String(Date.now()) })
    .send({ localId: randomUUID(), openedAt: new Date().toISOString(), result: 'SENT', ...cuerpo })
const ver = (quien: Persona, query = '') =>
  request(server).get(`/api/v1/dashboard/venues/${venueId}/cash-drawer/no-sale-opens${query}`).set('Authorization', `Bearer ${quien.token}`)
const pedirPin = (quien: Persona, operationKey: string) =>
  request(server)
    .post(`/api/v1/mobile/venues/${venueId}/permission-overrides`)
    .set('Authorization', `Bearer ${quien.token}`)
    .send({ pin: PIN, permission: PERMISO, operationKey })
const filas = () => prisma.cashDrawerNoSaleOpen.findMany({ where: { venueId }, orderBy: { openedAt: 'desc' } })

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `Cajón ${s}`, email: `cajon-${s}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Cajón ${s}`, slug: `cajon-${s}` } })).id
  otraId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Cajón B ${s}`, slug: `cajon-b-${s}` } })).id
  cajera = await persona('Cajera', 'CASHIER')
  gerente = await persona('Gerente', 'MANAGER', venueId, PIN)
  mesero = await persona('Mesero', 'WAITER')
  deOtra = await persona('Ajena', 'MANAGER', otraId)
  await prisma.terminal.create({ data: { venueId, name: 'Caja 1', type: 'POS_ANDROID', deviceUid: APARATO, status: 'ACTIVE' } })
  await prisma.venueSettings.upsert({
    where: { venueId },
    update: { managerPinOverrideEnabled: true },
    create: { venueId, managerPinOverrideEnabled: true },
  })
  server = app.listen(0)
})

beforeEach(async () => {
  if (!venueId) throw new Error('La preparación no creó la sucursal')
  jest.mocked(logAction).mockClear()
  await prisma.cashDrawerNoSaleOpen.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  server?.close()
  if (!orgId || !venueId || !otraId) return
  const venues = { in: [venueId, otraId] }
  await prisma.permissionOverride.deleteMany({ where: { venueId: venues } })
  await prisma.terminal.deleteMany({ where: { venueId: venues } })
  await prisma.venueSettings.deleteMany({ where: { venueId: venues } })
  await prisma.staffVenue.deleteMany({ where: { venueId: venues } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: ids } } })
  await prisma.venue.deleteMany({ where: { id: venues } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('subir una apertura', () => {
  it('queda de quien la hizo, con su aparato y la hora del toque', async () => {
    const hace = new Date(Date.now() - 3 * 60 * 60_000)
    const r = await abrir(cajera, { openedAt: hace.toISOString() })
    expect(r.status).toBe(201)
    const [f] = await filas()
    expect(f).toMatchObject({ staffId: cajera.id, staffName: 'Cajera Prueba', deviceUid: APARATO, result: 'SENT', uploadedByStaffId: null })
    expect(f.authorizedByName).toBeNull()
    expect(Math.abs(f.openedAt.getTime() - hace.getTime())).toBeLessThan(3000)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'CASH_DRAWER_OPENED_NO_SALE', staffId: cajera.id }))
  })

  it('la misma apertura cinco veces a la vez es una sola fila y un solo renglón de bitácora', async () => {
    const localId = randomUUID()
    const rs = await Promise.all(Array.from({ length: 5 }, () => abrir(cajera, { localId })))
    expect(rs.map(r => r.status).sort()).toEqual([200, 200, 200, 200, 201])
    expect(await filas()).toHaveLength(1)
    expect(logAction).toHaveBeenCalledTimes(1)
  })

  it('un mesero sin el permiso también deja su registro: el cajón ya se abrió', async () => {
    expect((await abrir(mesero, { result: 'UNKNOWN' })).status).toBe(201)
    expect((await filas())[0]).toMatchObject({ staffId: mesero.id, result: 'UNKNOWN', authorizedByName: null })
  })

  it('sube con otra persona adentro: queda de quien la hizo y dice quién la subió', async () => {
    expect((await abrir(gerente, { staffId: cajera.id })).status).toBe(201)
    expect((await filas())[0]).toMatchObject({ staffId: cajera.id, uploadedByStaffId: gerente.id, uploadedByName: 'Gerente Prueba' })
  })

  it('de alguien sin ficha aquí (la eliminaron, o es de otra sucursal): no se le carga a quien la subió ni se dice su nombre', async () => {
    expect((await abrir(cajera, { staffId: deOtra.id })).status).toBe(201)
    expect((await filas())[0]).toMatchObject({
      staffName: 'Alguien que ya no está en el equipo',
      uploadedByStaffId: cajera.id,
      uploadedByName: 'Cajera Prueba',
    })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ staffId: null }))
  })

  it('ocho días sin internet conserva su día; un reloj reiniciado queda con la hora de llegada y lo dice', async () => {
    const hace8 = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    await abrir(cajera, { openedAt: hace8.toISOString() })
    const [f] = await filas()
    expect(Math.abs(f.openedAt.getTime() - hace8.getTime())).toBeLessThan(3000)
    expect(f.openedAtIsArrival).toBe(false)
    await abrir(cajera, { openedAt: '1970-01-01T00:10:00.000Z' })
    const [g] = await filas()
    expect(g.openedAtIsArrival).toBe(true)
    expect(Date.now() - g.openedAt.getTime()).toBeLessThan(10_000)
    const enBitacora = (logAction as jest.Mock).mock.calls.map(([x]) => Object.keys(x.data))
    expect(enBitacora).toEqual([expect.arrayContaining(['openedAt']), expect.arrayContaining(['receivedAt'])])
    expect(enBitacora[1]).not.toContain('openedAt')
    // El nombre va siempre: si después eliminan su ficha, la bitácora no dice «Sistema» (Codex r3 #4).
    expect(enBitacora.every(k => k.includes('staffName'))).toBe(true)
  })

  it('quien no es de la sucursal no escribe, y un cuerpo malo se rechaza', async () => {
    expect((await abrir(deOtra)).status).toBe(403)
    expect((await abrir(cajera, { localId: 'x' })).status).toBe(400)
    expect((await abrir(cajera, { result: 'ABIERTO' })).status).toBe(400)
    expect(await filas()).toHaveLength(0)
  })
})

describe('con el PIN de un gerente', () => {
  it('el registro dice quién autorizó, sacado de la autorización y no del aparato', async () => {
    const localId = randomUUID()
    expect((await pedirPin(mesero, `cajon:${localId}`)).status).toBe(201)
    await abrir(mesero, { localId, authorizedByName: 'Inventado' })
    expect((await filas())[0]).toMatchObject({ authorizedByStaffVenueId: gerente.sv, authorizedByName: 'Gerente Prueba' })
  })

  it('si eliminaron la ficha de quien autorizó antes de que subiera, se nota que alguien autorizó', async () => {
    const otro = await persona('Fugaz', 'MANAGER')
    const localId = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId,
        permission: PERMISO,
        operationKey: `cajon:${localId}`,
        authorizedById: otro.sv,
        requestedById: mesero.sv,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await prisma.staffVenue.delete({ where: { id: otro.sv } })
    await abrir(mesero, { localId })
    expect((await filas())[0].authorizedByName).toBe('Alguien que ya no está en el equipo')
  })

  it('la autorización de una apertura no aparece en otra', async () => {
    await pedirPin(mesero, `cajon:${randomUUID()}`)
    await abrir(mesero)
    expect((await filas())[0].authorizedByName).toBeNull()
  })

  it('una llave que no es de una apertura se rechaza', async () => {
    expect((await pedirPin(mesero, 'cajon:cualquiera')).status).toBe(400)
  })
})

describe('lo que ve el dueño', () => {
  it('la más reciente primero, con el total, el nombre del aparato y sin las de otra sucursal', async () => {
    const hora = (min: number) => ({ openedAt: new Date(Date.now() - min * 60_000).toISOString() })
    await abrir(cajera, hora(30))
    await abrir(mesero, hora(10))
    await abrir(cajera, hora(20))
    await abrir(deOtra, {}, otraId)
    const r = await ver(gerente, '?page=1&pageSize=2')
    expect(r.status).toBe(200)
    expect(r.body.opens.map((o: any) => o.staffName)).toEqual(['Mesero Prueba', 'Cajera Prueba'])
    expect(r.body.opens[0].deviceName).toBe('Caja 1')
    expect(r.body.opens[0]).toMatchObject({ openedAtIsArrival: false, receivedAt: expect.any(String) })
    expect(r.body.pagination).toEqual({ page: 1, pageSize: 2, total: 3, totalPages: 2 })
  })

  it('la cajera no la ve, y no se piden más de 100 de un jalón', async () => {
    expect((await ver(cajera)).status).toBe(403)
    expect((await ver(gerente, '?pageSize=101')).status).toBe(400)
  })
})
