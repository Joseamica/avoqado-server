// tests/integration/payments/cierreConPinDelGerente.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4d-3 (hz:a3cf9914:D28, «como Square»): quien no tiene «Cerrar caja» toca el botón,
 * un gerente pone su PIN y la cajera hace el cierre NORMAL. La autorización vale al DARLA (plan v4.1): al cerrar sólo se busca la
 * fila de ESA caja, ESE cierre y ESA cajera, antes de reclamar el turno, y se gasta en la transacción que lo firma.
 */
import cuid from 'cuid'
import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
jest.mock('@/communication/rabbitmq/commandListener', () => ({ deliverPosCommand: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

import prisma from '@/utils/prismaClient'
import { closeShift, getShiftIdentity, getShiftOperation } from '@/controllers/tpv/shift.tpv.controller'
import { permisoOAutorizacionDelCierre } from '@/middlewares/permisoOAutorizacionDelCierre.middleware'
import { abrirTurnoDeCaja } from '@/services/shared/turnoDeCaja'
import { createPermissionOverride } from '@/services/mobile/permission-override.mobile.service'
import { llaveDelCierre } from '@/lib/llaveDelCierre'

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base desechable propia de avq-verify, nunca av-db-25.')
}
jest.setTimeout(120_000)

const app = express()
app.use(express.json())
const auth = (req: Request, _res: Response, next: NextFunction) => {
  req.authContext = {
    userId: req.get('x-test-actor')!,
    orgId: 'test-org',
    venueId: req.params.venueId,
    role: StaffRole.CASHIER,
    terminalSerialNumber: req.get('x-test-terminal'),
  }
  next()
}
app.post('/venues/:venueId/shifts/:shiftId/close', auth, permisoOAutorizacionDelCierre('tpv-shifts:close', 'cuerpo'), closeShift)
app.get(
  '/venues/:venueId/shift-operations/:operationId',
  auth,
  permisoOAutorizacionDelCierre('shifts:read', 'encabezado'),
  getShiftOperation,
)
app.get('/venues/:venueId/shift/identity', auth, getShiftIdentity)
app.use((error: any, _req: Request, res: Response, _next: NextFunction) =>
  res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code }),
)

const PIN_GERENTE = '48213'

async function mundo() {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: `4d3 ${key}`, email: `${key}@example.com`, phone: '5555555555' } })
  const venue = await prisma.venue.create({
    data: { name: `4d3 ${key}`, slug: `pin4d3-${key}`, organizationId: org.id, status: 'LIVE_DEMO' },
  })
  await prisma.venueSettings.create({ data: { venueId: venue.id, cashReconciliationEnabled: true, managerPinOverrideEnabled: true } })
  // La cajera: lista exacta SIN «Cerrar caja» (un Conjunto de Permisos es lista exacta).
  const sinCerrar = await prisma.permissionSet.create({
    data: { venueId: venue.id, name: 'Sin cerrar caja', permissions: ['tpv-orders:read', 'payments:create'] },
  })
  const persona = async (nombre: string, role: StaffRole, extra: object = {}) => {
    const staff = await prisma.staff.create({
      data: { firstName: nombre, lastName: 'Prueba', email: `${cuid()}@staff.test`, active: true },
    })
    const sv = await prisma.staffVenue.create({ data: { staffId: staff.id, venueId: venue.id, role, ...extra } })
    return { staffId: staff.id, svId: sv.id }
  }
  const cajera = await persona('Ana', StaffRole.CASHIER, { permissionSetId: sinCerrar.id })
  const gerente = await persona('Luis', StaffRole.MANAGER, { pin: PIN_GERENTE })
  const otraCajera = await persona('Eva', StaffRole.CASHIER, { permissionSetId: sinCerrar.id })
  const relevo = await persona('Raúl', StaffRole.MANAGER)
  const cocina = await persona('Coco', StaffRole.KITCHEN)
  const serial = `AVQD-${key}`
  await prisma.terminal.create({ data: { venueId: venue.id, serialNumber: serial, name: '4d3', type: 'TPV_ANDROID', status: 'ACTIVE' } })
  const par = await abrirTurnoDeCaja({ venueId: venue.id, staffId: cajera.staffId, startingCash: 500, source: 'TURNO_TPV' })
  return { venueId: venue.id, serial, shiftId: par.shiftId, drawerId: par.cashDrawerSessionId, cajera, gerente, otraCajera, relevo, cocina }
}
type Mundo = Awaited<ReturnType<typeof mundo>>

const pin = async (m: Mundo, operationId: string, pidio = m.cajera.svId, shiftId = m.shiftId) =>
  (
    await createPermissionOverride({
      venueId: m.venueId,
      pin: PIN_GERENTE,
      permission: 'tpv-shifts:close',
      requestedById: pidio,
      operationKey: llaveDelCierre(shiftId, operationId),
    })
  ).token

const cuerpo = (m: Mundo, operationId: string, token?: string, extra: object = {}) => ({
  operationId,
  closedAtLocal: new Date(Date.now() - 3000).toISOString(),
  isOfflineReplay: false,
  cashReconciliationAction: 'COUNTED',
  countedCash: '510.00',
  cashDrawerSessionId: m.drawerId,
  staffId: m.cajera.staffId,
  ...(token ? { autorizacionDelCierre: { token } } : {}),
  ...extra,
})
const cerrar = (m: Mundo, body: object, actor = m.cajera.staffId) =>
  request(app).post(`/venues/${m.venueId}/shifts/${m.shiftId}/close`).set('x-test-actor', actor).set('x-test-terminal', m.serial).send(body)
const consultar = (m: Mundo, operationId: string, actor: string, token?: string) => {
  const r = request(app)
    .get(`/venues/${m.venueId}/shift-operations/${operationId}`)
    .set('x-test-actor', actor)
    .set('x-test-terminal', m.serial)
  return token ? r.set('x-autorizacion-del-cierre', token) : r
}
const turno = (m: Mundo) => prisma.shift.findUniqueOrThrow({ where: { id: m.shiftId } })

describe('Permisos 4d-3 · cerrar caja con el PIN del gerente (integration, real DB)', () => {
  it('la CAJERA sin «Cerrar caja» cierra con el PIN: el cierre queda a su nombre, dice quién autorizó y el PIN se gasta', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    const r = await cerrar(m, cuerpo(m, op, token))
    expect(r.status).toBe(200)
    expect(r.body.operation).toMatchObject({ state: 'APPLIED', autorizadoPor: 'Luis Prueba' })
    expect(r.body.data.closedById).toBe(m.cajera.staffId)
    const log = await prisma.activityLog.findFirstOrThrow({ where: { venueId: m.venueId, action: 'SHIFT_CLOSED' } })
    expect(log.data).toMatchObject({ autorizadoPorStaffVenueId: m.gerente.svId, closedById: m.cajera.staffId })
    const fila = await prisma.permissionOverride.findUniqueOrThrow({ where: { token } })
    expect(fila.consumedAt).not.toBeNull()
  })

  it('`autorizacionDelCierre: null` es un cierre normal: el relevo con permiso cierra como siempre (sin 400)', async () => {
    const m = await mundo()
    const r = await cerrar(m, { ...cuerpo(m, cuid()), autorizacionDelCierre: null }, m.relevo.staffId)
    expect(r.status).toBe(200)
  })

  it('sin PIN la CAJERA sigue recibiendo 403 (regresión)', async () => {
    const m = await mundo()
    const r = await cerrar(m, cuerpo(m, cuid()))
    expect(r.status).toBe(403)
    expect((await turno(m)).status).toBe('OPEN')
  })

  it.each([
    ['de otro cierre', async (m: Mundo, _op: string) => pin(m, cuid())],
    ['que pidió otra persona', async (m: Mundo, op: string) => pin(m, op, m.otraCajera.svId)],
    ['inventado', async () => cuid()],
  ])('un PIN %s no sirve: 403 AUTORIZACION_NO_SIRVE antes de reclamar la caja', async (_, dame) => {
    const m = await mundo()
    const op = cuid()
    const token = await dame(m, op)
    const r = await cerrar(m, cuerpo(m, op, token))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect((await turno(m)).status).toBe('OPEN')
    expect(await prisma.tpvShiftOperation.count({ where: { id: op } })).toBe(0)
  })

  it('el RELEVO con «Cerrar caja» sube el cierre de la cajera: necesita el PIN igual y queda a nombre de la cajera', async () => {
    const m = await mundo()
    const op = cuid()
    expect((await cerrar(m, cuerpo(m, op, cuid()), m.relevo.staffId)).status).toBe(403)
    const token = await pin(m, op)
    const r = await cerrar(m, cuerpo(m, op, token), m.relevo.staffId)
    expect(r.status).toBe(200)
    expect(r.body.data.closedById).toBe(m.cajera.staffId)
  })

  it('el gerente dado de baja DESPUÉS de autorizar no tumba el cierre (vale al darlo, como Square)', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    await prisma.staffVenue.update({ where: { id: m.gerente.svId }, data: { active: false } })
    const r = await cerrar(m, cuerpo(m, op, token))
    expect(r.status).toBe(200)
    expect(r.body.operation.autorizadoPor).toBe('Luis Prueba')
  })

  it('el reenvío del MISMO cierre (respuesta perdida) devuelve lo guardado sin cerrar dos veces', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    const body = cuerpo(m, op, token)
    expect((await cerrar(m, body)).status).toBe(200)
    const otra = await cerrar(m, body)
    expect(otra.status).toBe(200)
    expect(otra.body.operation).toMatchObject({ state: 'APPLIED', operationId: op })
    expect(await prisma.activityLog.count({ where: { venueId: m.venueId, action: 'SHIFT_CLOSED' } })).toBe(1)
  })

  it('la consulta por llave con el PIN como prueba la contesta a quien no lee turnos, sin cifras', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    expect((await cerrar(m, cuerpo(m, op, token))).status).toBe(200)
    expect((await consultar(m, op, m.otraCajera.staffId)).status).toBe(403)
    const r = await consultar(m, op, m.otraCajera.staffId, token)
    expect(r.status).toBe(200)
    expect(r.body.operation).toMatchObject({ operationId: op, state: 'APPLIED' })
    expect(r.body.shift).toMatchObject({ id: m.shiftId, status: 'CLOSED', closedById: m.cajera.staffId })
    expect(r.body.shift.cashDeclared).toBeNull()
    expect(r.body.shift.cashDifference).toBeNull()
    expect(Object.keys(r.body.reconciliation)).toEqual(['outcome'])
  })

  it('el PIN de un cierre no abre la consulta de OTRO cierre', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    expect((await cerrar(m, cuerpo(m, op, token))).status).toBe(200)
    expect((await consultar(m, cuid(), m.otraCajera.staffId, token)).status).toBe(403)
  })

  it('Codex plan r4 #6: COCINA ve cuál caja está abierta (para tocar «Cerrar caja») pero sin el fondo; la cajera sí lo ve; otro negocio no', async () => {
    const m = await mundo()
    const otro = await mundo()
    const ver = (actor: string) =>
      request(app).get(`/venues/${m.venueId}/shift/identity`).set('x-test-actor', actor).set('x-test-terminal', m.serial)
    const cocina = await ver(m.cocina.staffId)
    expect(cocina.status).toBe(200)
    expect(cocina.body.shift).toMatchObject({ id: m.shiftId, status: 'OPEN', startingCash: null })
    const cajera = await ver(m.cajera.staffId)
    expect(cajera.status).toBe(200)
    expect(Number(cajera.body.shift.startingCash)).toBe(500)
    expect((await ver(otro.cajera.staffId)).status).toBe(403)
  })

  it('Codex código r1 #1: el encabezado de la consulta NO abre el POST del cierre (cuerpo viejo sin operación) — 403 y la caja sigue abierta', async () => {
    const m = await mundo()
    const r = await request(app)
      .post(`/venues/${m.venueId}/shifts/${m.shiftId}/close`)
      .set('x-test-actor', m.cajera.staffId)
      .set('x-test-terminal', m.serial)
      .set('x-autorizacion-del-cierre', 'cualquiera')
      .send({ cashReconciliationAction: 'COUNTED', countedCash: '510.00' })
    expect(r.status).toBe(403)
    expect((await turno(m)).status).toBe('OPEN')
  })

  it('Codex código r1 #2 y #7: el cierre con PIN devuelve el comprobante sin cifras y dice quién contó y quién autorizó', async () => {
    const m = await mundo()
    const op = cuid()
    const body = cuerpo(m, op, await pin(m, op))
    const r = await cerrar(m, body)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({
      id: m.shiftId,
      status: 'CLOSED',
      closedById: m.cajera.staffId,
      cashDeclared: null,
      cashDifference: null,
    })
    expect(r.body.data.totalSales).toBeUndefined()
    expect(r.body.data.startingCash).toBeUndefined()
    expect(Object.keys(r.body.reconciliation)).toEqual(['outcome'])
    expect(r.body.operation).toMatchObject({ contadoPor: 'Ana Prueba', autorizadoPor: 'Luis Prueba' })
    const otra = await cerrar(m, body)
    expect(otra.status).toBe(200)
    expect(otra.body.data.totalSales).toBeUndefined()
    expect(otra.body.operation).toMatchObject({ contadoPor: 'Ana Prueba', autorizadoPor: 'Luis Prueba' })
  })

  it('Codex código r1 #4: el PIN de un cierre no abre una operación con ese id que NO es el cierre de esa caja', async () => {
    const m = await mundo()
    const op = cuid()
    const token = await pin(m, op)
    await prisma.tpvShiftOperation.create({
      data: {
        id: op,
        venueId: m.venueId,
        kind: 'OPEN',
        terminalSerial: m.serial,
        actorStaffId: m.cajera.staffId,
        requestJson: {},
        requestHash: 'x',
        shiftId: m.shiftId,
        state: 'APPLIED',
        resultJson: {},
      },
    })
    expect((await consultar(m, op, m.otraCajera.staffId, token)).status).toBe(403)
  })
})
