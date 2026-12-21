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
// El plan de tarjetas de regalo (como `cuentaDeTarjetas.integration.test.ts`): aquí se prueba el PIN, no el plan.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
// La bitácora de después del commit no escribe nada: si una fila `ORDER_CANCELLED` está en la base, la escribió la transacción.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { llaveDeCancelarCuenta, llaveDeRegresarSaldo } from '@/lib/llavesDeCuenta'
import * as tablaTpv from '@/services/tpv/table.tpv.service'
import { getOrder, listOrders, payGiftCardBalanceOnOrder } from '@/services/mobile/order.mobile.service'
import { encryptGiftCardCode, generateGiftCardCode, generateOpaqueToken, hashGiftCardCode } from '@/services/giftCards/giftCardCode'
import { ensureGiftCardTender } from '@/services/giftCards/giftCardTender'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

// Como `src/app.ts`: un controlador `async` que lanza llega al manejador de errores (los de tarjetas de regalo no usan try/catch).
require('express-async-errors')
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
  let cajeraSV = ''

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
    const cj = await persona('cajera', 'CASHIER')
    cajera = cj.staffId
    cajeraSV = cj.sv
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

  // Permisos 4e-2 (hz:1c2e2347:D7): el contrato de ANDROID (Kotlin manda los nulos explícitos).
  it('`autorizacion: null` es igual que no mandarla: con permiso 200; sin permiso el 403 de hoy con `overridable: true`', async () => {
    const conPermiso = await cuenta()
    expect((await cancelar(conPermiso.id, cajera, { reason: MOTIVO, autorizacion: null })).status).toBe(200)
    expect(await estado(conPermiso.id)).toBe('CANCELLED')
    expect(canceladasDespues(conPermiso.id)).toHaveLength(1)

    const sinPermiso = await cuenta()
    const r = await cancelar(sinPermiso.id, soloCobra, { reason: MOTIVO, autorizacion: null })
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.overridable).toBe(true)
    expect(await estado(sinPermiso.id)).toBe('PENDING')
  })

  it('con permiso Y una `autorizacion` válida: 200, el PIN sin gastar y la bitácora de después del commit, sin `autorizadoPor`', async () => {
    const o = await cuenta()
    const token = await pin(llaveDeCancelarCuenta(o.id), 'orders:cancel-unpaid', cajeraSV)

    const r = await cancelar(o.id, cajera, { reason: MOTIVO, autorizacion: token })
    expect(r.status).toBe(200)
    expect(await estado(o.id)).toBe('CANCELLED')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    const despues = canceladasDespues(o.id)
    expect(despues).toHaveLength(1)
    expect(despues[0][0].data).toEqual({ reason: MOTIVO })
    expect(await canceladasEnLaBase(o.id)).toHaveLength(0)
  })
})

/**
 * Permisos 4e-2 (hz:1c2e2347:D7): «Regresar el saldo y cancelar» (`POST …/orders/:orderId/gift-balance-return-and-cancel`) con el PIN de un
 * gerente atado a ESA cuenta y a un TOPE en centavos (`autorizacion` + `hastaCentavos`, llave `cuenta:regresar-saldo-y-cancelar:<id>:<tope>`).
 * El tope se compara con lo que de verdad se regresa ANTES de la primera devolución; el PIN y la bitácora con quién autorizó van en la MISMA
 * transacción. Negocio propio: la libreta de tarjetas es de sólo inserción y sus sobres no dejan borrar la sucursal (la base es desechable).
 */
describe('Permisos 4e-2 · «Regresar el saldo y cancelar» con el PIN del gerente atado a esa cuenta y a un tope (integration, real DB)', () => {
  const D = (v: number) => new Prisma.Decimal(v)
  let orgId = ''
  let venueId = ''
  let gerenteSV = ''
  let soloCobra = ''
  let soloCobraSV = ''
  let cajera = ''
  let cajeraSV = ''
  const UA = 'prueba-pos-4e2'

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({
        data: {
          name: `ITEST pin4e2s Org ${RUN}`,
          slug: `itest-pin4e2s-org-${RUN}`,
          email: `itest-pin4e2s-${RUN}@test.com`,
          phone: '5550000000',
        },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { name: `ITEST pin4e2s ${RUN}`, slug: `itest-pin4e2s-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
      })
    ).id
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [500, 1000] } })
    await ensureGiftCardTender(prisma, venueId)
    const persona = async (clave: string, role: 'MANAGER' | 'CASHIER', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `itest-pin4e2s-${clave}-${RUN}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
      })
      const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return { staffId: s.id, sv: sv.id }
    }
    gerenteSV = (await persona('gerente', 'MANAGER')).sv
    // Sin `giftCards:redeem`: regresar el saldo le pide el PIN.
    const setId = (
      await prisma.permissionSet.create({ data: { venueId, name: `Solo cobrar ${RUN}`, permissions: ['payments:create', 'orders:read'] } })
    ).id
    const sc = await persona('solo-cobra', 'CASHIER', setId)
    soloCobra = sc.staffId
    soloCobraSV = sc.sv
    const cj = await persona('cajera', 'CASHIER')
    cajera = cj.staffId
    cajeraSV = cj.sv
  })

  beforeEach(() => jest.clearAllMocks())

  // Sólo lo de este negocio (sin venueId no se borra nada); los sobres y la libreta se quedan en la base desechable.
  afterAll(async () => {
    if (!venueId) return
    await prisma.permissionOverride.deleteMany({ where: { venueId } })
    await limpiarNegocioDePrueba(venueId)
  })

  /** Una cuenta abierta de mercancía (como `cuentaDeTarjetas.integration.test.ts`). */
  const mercancia = async (extra: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    (
      await prisma.order.create({
        data: {
          venueId,
          orderNumber: `P4E2S-${randomUUID().slice(0, 8)}`,
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: D(500),
          taxAmount: D(0),
          total: D(500),
          remainingBalance: D(500),
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          items: { create: [{ productName: 'Blusa', quantity: 1, unitPrice: D(500), taxAmount: D(0), total: D(500) }] },
          ...extra,
        },
      })
    ).id

  /** Un sobre ACTIVE con su ACTIVATE y su liga (la prueba de posesión del cobro). */
  async function tarjetaActiva(monto: number) {
    const c = generateGiftCardCode()
    const pageToken = generateOpaqueToken()
    const t = await prisma.giftCard.create({
      data: {
        venueId,
        organizationId: orgId,
        codeHash: hashGiftCardCode(c.normalized),
        codeEnc: encryptGiftCardCode(c.normalized),
        codeLast4: c.last4,
        pageToken,
        initialAmount: D(monto),
        balance: D(monto),
        status: 'ACTIVE',
        activatedAt: new Date(),
        termsVersion: '2026-10-14',
        deliveryChannel: 'PRINTED',
      },
    })
    await prisma.giftCardActivity.create({
      data: { giftCardId: t.id, venueId, type: 'ACTIVATE', amount: D(monto), balanceAfter: D(monto) },
    })
    return { id: t.id, pageToken }
  }

  /** Cobra `monto` (+ `propina`) de la cuenta con el saldo de una tarjeta nueva de $1,000. Devuelve la tarjeta. */
  async function cobrarConSaldo(orderId: string, monto: number, propina = 0) {
    const t = await tarjetaActiva(1000)
    await payGiftCardBalanceOnOrder(venueId, orderId, {
      idempotencyKey: `cobro-${randomUUID()}`,
      proof: { kind: 'PAGE_TOKEN', pageToken: t.pageToken },
      amount: D(monto),
      tip: D(propina),
      staffId: cajera,
      deviceId: 'caja-4e2',
    })
    return t.id
  }

  async function pin(llave: string, permiso = 'giftCards:redeem', pidio = soloCobraSV): Promise<string> {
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

  const regresar = (orderId: string, staffId: string, body: Record<string, unknown>) =>
    request(pos)
      .post(`/m/venues/${venueId}/orders/${orderId}/gift-balance-return-and-cancel`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueId)
      .set('user-agent', UA)
      .send(body)

  const llaveDeOperacion = () => `regresa-${randomUUID()}`
  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const SIN_GASTAR = { consumedAt: null, consumedRoute: null }
  const estado = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status
  const devoluciones = (orderId: string) => prisma.payment.count({ where: { venueId, orderId, type: 'REFUND' } })
  const saldoDe = async (giftCardId: string) =>
    (await prisma.giftCard.findUniqueOrThrow({ where: { id: giftCardId }, select: { balance: true } })).balance.toFixed(2)
  const ACCION = 'GIFT_CARD_BALANCE_RETURNED_ORDER_CANCELLED'
  /** Las bitácoras escritas en la base (la transacción). */
  const enLaBase = (orderId: string) =>
    prisma.activityLog.findMany({
      where: { venueId, entityId: orderId, action: ACCION },
      select: { staffId: true, entity: true, data: true, ipAddress: true, userAgent: true },
    })
  /** Las que salieron por `auditarTarjetas` → `logAction` (después del commit). */
  const despues = (orderId: string) => jest.mocked(logAction).mock.calls.filter(([p]) => p.action === ACCION && p.entityId === orderId)

  it('con el PIN de ESA cuenta y `hastaCentavos` = el tope: cancela, regresa el saldo, gasta el PIN y deja UNA bitácora en la transacción', async () => {
    const o = await mercancia()
    const tarjeta = await cobrarConSaldo(o, 200, 20)
    expect(await saldoDe(tarjeta)).toBe('780.00')
    const tope = (await getOrder(venueId, o)).saldoConTarjetasCents!
    expect(tope).toBe(22_000)
    const llave = llaveDeRegresarSaldo(o, tope)
    const token = await pin(llave)
    const operationKey = llaveDeOperacion()

    const r = await regresar(o, soloCobra, { operationKey, autorizacion: token, hastaCentavos: tope })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: { cancelled: true } })
    expect(await estado(o)).toBe('CANCELLED')
    expect(await devoluciones(o)).toBe(1)
    expect(await saldoDe(tarjeta)).toBe('1000.00')
    expect(await delPin(token)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llave })
    const filas = await enLaBase(o)
    expect(filas).toEqual([
      {
        staffId: soloCobra,
        entity: 'Order',
        data: { operationKey, autorizadoPor: gerenteSV },
        ipAddress: expect.any(String),
        userAgent: UA,
      },
    ])
    expect(despues(o)).toHaveLength(0)
    // Cancelada, el detalle ya no ofrece saldo por regresar.
    expect((await getOrder(venueId, o)).saldoConTarjetasCents).toBe(0)
  })

  it('el detalle y la lista traen `saldoConTarjetasCents` = importe + propina de sus cobros con saldo vivos (aditivo)', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 150.5, 10)
    await cobrarConSaldo(o, 49.5)
    const sinSaldo = await mercancia()
    expect((await getOrder(venueId, o)).saldoConTarjetasCents).toBe(21_000)
    expect((await getOrder(venueId, sinSaldo)).saldoConTarjetasCents).toBe(0)
    const { data } = await listOrders(venueId, { page: 1, pageSize: 100 })
    expect([o, sinSaldo].map(id => data.find(x => x.id === id)?.saldoConTarjetasCents)).toEqual([21_000, 0])
  })

  it('la cuenta tiene MÁS saldo que el tope (otro cobro con saldo después de leerlo): 403 «… para esta cuenta …», nada se regresa', async () => {
    const o = await mercancia()
    const primera = await cobrarConSaldo(o, 200)
    const tope = (await getOrder(venueId, o)).saldoConTarjetasCents!
    const token = await pin(llaveDeRegresarSaldo(o, tope))
    const segunda = await cobrarConSaldo(o, 100)

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: tope })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.error).toContain('para esta cuenta')
    expect(await estado(o)).toBe('CONFIRMED')
    expect(await devoluciones(o)).toBe(0)
    expect([await saldoDe(primera), await saldoDe(segunda)]).toEqual(['800.00', '900.00'])
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(await enLaBase(o)).toHaveLength(0)
  })

  it('reenvío tras respuesta perdida (misma llave, mismo PIN): 200, nada se regresa otra vez, el PIN gastado una vez y una bitácora', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 120)
    const tope = 12_000
    const token = await pin(llaveDeRegresarSaldo(o, tope))
    const cuerpo = { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: tope }

    expect((await regresar(o, soloCobra, cuerpo)).status).toBe(200)
    const primero = (await delPin(token)).consumedAt!
    const otraVez = await regresar(o, soloCobra, cuerpo)
    expect(otraVez.status).toBe(200)
    expect(otraVez.body).toEqual({ success: true, data: { cancelled: true } })
    expect(await devoluciones(o)).toBe(1)
    expect((await delPin(token)).consumedAt!.getTime()).toBe(primero.getTime())
    expect(await enLaBase(o)).toHaveLength(1)
    expect(despues(o)).toHaveLength(0)
  })

  it('diálogo reabierto (OTRA llave de operación con el MISMO PIN ya aplicado): 200, nada nuevo y el PIN gastado una vez', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 80)
    const tope = 8_000
    const token = await pin(llaveDeRegresarSaldo(o, tope))

    expect((await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: tope })).status).toBe(200)
    const primero = (await delPin(token)).consumedAt!
    const otra = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: tope })
    expect(otra.status).toBe(200)
    expect(await devoluciones(o)).toBe(1)
    expect((await delPin(token)).consumedAt!.getTime()).toBe(primero.getTime())
    expect(await enLaBase(o)).toHaveLength(1)
    expect(despues(o)).toHaveLength(0)
  })

  it('`autorizacion` sin `hastaCentavos`: 400 «Falta el tope autorizado», nada cambia', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 50)
    const token = await pin(llaveDeRegresarSaldo(o, 5_000))

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Falta el tope autorizado')
    expect(await estado(o)).toBe('CONFIRMED')
    expect(await devoluciones(o)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('el PIN de la cuenta A en la cuenta B: 403 AUTORIZACION_NO_SIRVE y nada escrito', async () => {
    const a = await mercancia()
    const b = await mercancia()
    await cobrarConSaldo(b, 60)
    const token = await pin(llaveDeRegresarSaldo(a, 6_000))

    const r = await regresar(b, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: 6_000 })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await estado(b)).toBe('CONFIRMED')
    expect(await devoluciones(b)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(await enLaBase(b)).toHaveLength(0)
  })

  it('el PIN de «Cancelar cuenta» (DELETE) en esta ruta: 403 AUTORIZACION_NO_SIRVE y nada escrito', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 60)
    const token = await pin(llaveDeCancelarCuenta(o))

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: 6_000 })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await estado(o)).toBe('CONFIRMED')
    expect(await devoluciones(o)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('la cuenta ya está pagada: el 409 de hoy y el PIN sin gastar', async () => {
    const o = await mercancia({ paymentStatus: 'PAID' })
    const token = await pin(llaveDeRegresarSaldo(o, 50_000))

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: token, hastaCentavos: 50_000 })
    expect(r.status).toBe(409)
    expect(await estado(o)).toBe('CONFIRMED')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  // ── Regresiones: sin `autorizacion`, lo de hoy ──

  it('con `giftCards:redeem` y sin `autorizacion`: 200 como hoy y la bitácora de después del commit, sin `autorizadoPor`', async () => {
    const o = await mercancia()
    const tarjeta = await cobrarConSaldo(o, 70)
    const operationKey = llaveDeOperacion()

    const r = await regresar(o, cajera, { operationKey })
    expect(r.status).toBe(200)
    expect(await estado(o)).toBe('CANCELLED')
    expect(await saldoDe(tarjeta)).toBe('1000.00')
    const salio = despues(o)
    expect(salio).toHaveLength(1)
    expect(salio[0][0].data).toEqual({ operationKey })
    expect(await enLaBase(o)).toHaveLength(0)
  })

  it('con `giftCards:redeem` Y una `autorizacion` válida: 200, el PIN sin gastar y la bitácora de después del commit, sin `autorizadoPor`', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 30)
    const token = await pin(llaveDeRegresarSaldo(o, 3_000), 'giftCards:redeem', cajeraSV)
    const operationKey = llaveDeOperacion()

    const r = await regresar(o, cajera, { operationKey, autorizacion: token, hastaCentavos: 3_000 })
    expect(r.status).toBe(200)
    expect(await estado(o)).toBe('CANCELLED')
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(despues(o)[0]?.[0].data).toEqual({ operationKey })
    expect(await enLaBase(o)).toHaveLength(0)
  })

  it('sin permiso y con `autorizacion: null, hastaCentavos: null` (Kotlin): el 403 de hoy con `overridable: true`', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 30)

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: null, hastaCentavos: null })
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.overridable).toBe(true)
    expect(await estado(o)).toBe('CONFIRMED')
  })

  it('`autorizacion` que no es uuid: 400 «Autorización inválida» y nada cambia', async () => {
    const o = await mercancia()
    await cobrarConSaldo(o, 30)

    const r = await regresar(o, soloCobra, { operationKey: llaveDeOperacion(), autorizacion: 'x', hastaCentavos: 3_000 })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Autorización inválida')
    expect(await estado(o)).toBe('CONFIRMED')
    expect(await devoluciones(o)).toBe(0)
  })
})
