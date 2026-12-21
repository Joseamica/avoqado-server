// tests/integration/permisos/cancelarCuentaConPin.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4e-2 (hz:1c2e2347:D7): «Cancelar cuenta» del POS (`DELETE /mobile/venues/:venueId/orders/
 * :orderId`) con el PIN de un gerente atado a ESA cuenta (`autorizacion` en el cuerpo, llave `cuenta:cancelar:<orderId>`). El PIN se gasta
 * y la bitácora `ORDER_CANCELLED` con quién autorizó se escribe en la MISMA transacción que cancela. Sin `autorizacion`, lo de hoy
 * (incluido el PIN suelto por `X-Permission-Override`). Montado como `pinEnElPos.integration.test.ts` (4e-1).
 *
 * `logAction` está simulado y no escribe nada (como una bitácora caída): toda fila `ORDER_CANCELLED` en la base sale de la transacción.
 */
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'

// La sesión (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
// La bitácora de después del commit no escribe nada: si una fila `ORDER_CANCELLED` está en la base, la escribió la transacción.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { llaveDeCancelarCuenta, llaveDeRegresarSaldo } from '@/lib/llavesDeCuenta'
import * as tablaTpv from '@/services/tpv/table.tpv.service'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default

jest.setTimeout(120_000)

const pos = express()
pos.use(express.json())
pos.use('/m', mobileRouter)
pos.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

const MOTIVO = 'Cliente se arrepintió'
const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('Permisos 4e-2 · «Cancelar cuenta» del POS con el PIN del gerente atado a esa cuenta (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId = ''
  const staffIds: string[] = []
  let gerenteSV = ''
  let soloCobra = ''
  let soloCobraSV = ''
  let soloCobraSetId = ''
  let cajera = ''

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({
        data: {
          name: `ITEST pin4e2 Org ${RUN}`,
          slug: `itest-pin4e2-org-${RUN}`,
          email: `itest-pin4e2-${RUN}@test.com`,
          phone: '5550000000',
        },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { name: `ITEST pin4e2 ${RUN}`, slug: `itest-pin4e2-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
      })
    ).id
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    const persona = async (clave: string, role: 'MANAGER' | 'CASHIER', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `itest-pin4e2-${clave}-${RUN}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
      })
      staffIds.push(s.id)
      const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return { staffId: s.id, sv: sv.id }
    }
    gerenteSV = (await persona('gerente', 'MANAGER')).sv
    // Sin `orders:cancel-unpaid` ni `giftCards:redeem`: cancelar una cuenta le pide el PIN.
    soloCobraSetId = (
      await prisma.permissionSet.create({ data: { venueId, name: `Solo cobrar ${RUN}`, permissions: ['payments:create', 'orders:read'] } })
    ).id
    const sc = await persona('solo-cobra', 'CASHIER', soloCobraSetId)
    soloCobra = sc.staffId
    soloCobraSV = sc.sv
    cajera = (await persona('cajera', 'CASHIER')).staffId
  })

  beforeEach(() => jest.clearAllMocks())

  afterAll(async () => {
    // Limpieza acotada al negocio: sin venueId no se borra nada.
    if (!venueId) return
    const v = { venueId }
    await prisma.permissionOverride.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: v } })
    await prisma.kdsOrder.deleteMany({ where: v })
    await prisma.order.deleteMany({ where: v })
    await prisma.staffVenue.deleteMany({ where: v })
    await prisma.permissionSet.deleteMany({ where: v })
    await prisma.venueSettings.deleteMany({ where: v })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  /** Una cuenta abierta de mostrador, sin cobros. */
  const cuenta = (extra: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({
      data: {
        venueId,
        orderNumber: `P4E2-${randomUUID().slice(0, 8)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        paymentStatus: 'PENDING',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        remainingBalance: new Prisma.Decimal(100),
        createdById: cajera,
        ...extra,
      },
    })

  /** Un PIN que el gerente ya tecleó para `pidio` (por default la persona que sólo cobra), atado a `llave`. */
  async function pin(llave: string | null, permiso = 'orders:cancel-unpaid', pidio = soloCobraSV): Promise<string> {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId,
        token,
        permission: permiso,
        authorizedById: gerenteSV,
        requestedById: pidio,
        operationKey: llave,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    })
    return token
  }

  const cancelar = (orderId: string, staffId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    request(pos)
      .delete(`/m/venues/${venueId}/orders/${orderId}`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueId)
      .set(headers)
      .send(body)

  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const estado = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status
  /** Las bitácoras `ORDER_CANCELLED` escritas en la base (la transacción) para la cuenta. */
  const canceladasEnLaBase = (orderId: string) =>
    prisma.activityLog.findMany({
      where: { venueId, entityId: orderId, action: 'ORDER_CANCELLED' },
      select: { staffId: true, entity: true, data: true },
    })
  /** Las que salieron por `logAction` (después del commit). */
  const canceladasDespues = (orderId: string) =>
    jest.mocked(logAction).mock.calls.filter(([p]) => p.action === 'ORDER_CANCELLED' && p.entityId === orderId)
  const SIN_GASTAR = { consumedAt: null, consumedRoute: null }

  it('con el PIN de ESA cuenta: la cancela, gasta el PIN y deja UNA bitácora con quién autorizó, escrita en la transacción', async () => {
    const o = await cuenta()
    const llave = llaveDeCancelarCuenta(o.id)
    const token = await pin(llave)

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true })
    expect(await estado(o.id)).toBe('CANCELLED')
    expect(await delPin(token)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await canceladasEnLaBase(o.id)).toEqual([
      { staffId: soloCobra, entity: 'Order', data: { reason: MOTIVO, autorizadoPor: gerenteSV } },
    ])
    // `publishCancelledOrder` no escribe una segunda.
    expect(canceladasDespues(o.id)).toHaveLength(0)
  })

  it('reenvío tras respuesta perdida (mismo cuerpo otra vez): 200, el PIN gastado una sola vez y una sola bitácora', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id))

    expect((await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })).status).toBe(200)
    const primero = (await delPin(token)).consumedAt!
    const otraVez = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect((await delPin(token)).consumedAt!.getTime()).toBe(primero.getTime())
    expect(await canceladasEnLaBase(o.id)).toHaveLength(1)
    expect(canceladasDespues(o.id)).toHaveLength(0)
  })

  it('el PIN de la cuenta A en la cuenta B: 403 AUTORIZACION_NO_SIRVE «… para esta cuenta …», B sigue abierta y el PIN sin gastar', async () => {
    const a = await cuenta()
    const b = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(a.id))

    const r = await cancelar(b.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.error).toContain('para esta cuenta')
    expect(await estado(b.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('el PIN de «Regresar el saldo» en el DELETE: 403 AUTORIZACION_NO_SIRVE y nada cambia', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeRegresarSaldo(o.id, 10_000))

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('ya la canceló otra caja: 200, el PIN sin gastar y ninguna bitácora nueva', async () => {
    const o = await cuenta({ status: 'CANCELLED' })
    const token = await pin(llaveDeCancelarCuenta(o.id))

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(200)
    expect(await estado(o.id)).toBe('CANCELLED')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(await canceladasEnLaBase(o.id)).toHaveLength(0)
    expect(canceladasDespues(o.id)).toHaveLength(0)
  })

  it('cuenta con un cobro: el 400 de hoy y el PIN sin gastar', async () => {
    const o = await cuenta({ paymentStatus: 'PARTIAL' })
    const token = await pin(llaveDeCancelarCuenta(o.id))

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(400)
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('el PIN de gerente apagado después de teclear el PIN: 403 AUTORIZACION_NO_SIRVE y nada cambia', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id))
    await prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled: false } })
    try {
      const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
      expect(r.status).toBe(403)
      expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
      expect(await estado(o.id)).toBe('PENDING')
      expect(await delPin(token)).toEqual(SIN_GASTAR)
    } finally {
      await prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled: true } })
    }
  })

  it('con `httpOperation` y `autorizacion`: 400 AUTORIZACION_CON_OPERACION, nada gastado ni cancelado', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id))

    const r = await cancelar(o.id, soloCobra, {
      reason: MOTIVO,
      autorizacion: token,
      httpOperation: { version: 1, id: randomUUID(), deviceId: randomUUID() },
    })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('AUTORIZACION_CON_OPERACION')
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it.each([['x'], [123]])('`autorizacion` que no es uuid (%p): 400 «Autorización inválida», nada gastado ni cancelado', async mala => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id))

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: mala })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('Autorización inválida')
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('la cajera ya no está en la sucursal y manda un PIN: el 403 de hoy y el PIN sin gastar', async () => {
    const o = await cuenta()
    const s = await prisma.staff.create({
      data: { email: `itest-pin4e2-quitada-${RUN}@test.com`, firstName: 'Quitada', lastName: 'ITEST', active: true },
    })
    staffIds.push(s.id)
    const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role: 'CASHIER', permissionSetId: soloCobraSetId } })
    const token = await pin(llaveDeCancelarCuenta(o.id), 'orders:cancel-unpaid', sv.id)
    await prisma.staffVenue.update({ where: { id: sv.id }, data: { active: false } })

    const r = await cancelar(o.id, s.id, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('una guardia lanza DESPUÉS del gasto: la transacción se revierte, la cuenta sigue abierta y el PIN sin gastar', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id))
    const espia = jest
      .spyOn(tablaTpv, 'reconcileTableAfterOrderRemovedInTransaction')
      .mockRejectedValueOnce(new Error('guardia simulada después del gasto'))
    try {
      const r = await cancelar(o.id, soloCobra, { reason: MOTIVO, autorizacion: token })
      expect(r.status).toBe(500)
      expect(espia).toHaveBeenCalledTimes(1)
    } finally {
      espia.mockRestore()
    }
    expect(await estado(o.id)).toBe('PENDING')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(await canceladasEnLaBase(o.id)).toHaveLength(0)
  })

  // ── Regresiones: sin `autorizacion`, lo de hoy ──

  it('el PIN suelto de hoy (`X-Permission-Override`, sin `autorizacion`): 200 como hoy', async () => {
    const o = await cuenta()
    const token = await pin(null)

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO }, { 'x-permission-override': token })
    expect(r.status).toBe(200)
    expect(await estado(o.id)).toBe('CANCELLED')
    expect((await delPin(token)).consumedAt).toBeInstanceOf(Date)
    expect(canceladasDespues(o.id)).toHaveLength(1)
  })

  it('sin `autorizacion` y sin permiso: el 403 de hoy, con `overridable: true`, y la cuenta sigue abierta', async () => {
    const o = await cuenta()

    const r = await cancelar(o.id, soloCobra, { reason: MOTIVO })
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.overridable).toBe(true)
    expect(await estado(o.id)).toBe('PENDING')
  })

  it('con permiso y sin `autorizacion`: 200 y la bitácora de después del commit, sin `autorizadoPor`', async () => {
    const o = await cuenta()

    const r = await cancelar(o.id, cajera, { reason: MOTIVO })
    expect(r.status).toBe(200)
    expect(await estado(o.id)).toBe('CANCELLED')
    const despues = canceladasDespues(o.id)
    expect(despues).toHaveLength(1)
    expect(despues[0][0].data).toEqual({ reason: MOTIVO })
    expect(await canceladasEnLaBase(o.id)).toHaveLength(0)
  })
})
