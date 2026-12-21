// tests/integration/permisos/tarjetasConPin.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4e-3 (hz:1c2e2347:D7): las tarjetas de regalo del POS con el PIN de un gerente atado a UNA
 * operación (`autorizacion` en el cuerpo). «Vender» (`POST /mobile/venues/:venueId/gift-cards/orders`): la llave es
 * `tarjetas:vender:<idempotencyKey>:<totalCentavos>`; el PIN se gasta y la bitácora `GIFT_CARD_SALE_CREATED` con quién autorizó se escribe
 * en la MISMA transacción que crea la venta. Sin `autorizacion`, lo de hoy. Montado como `cancelarCuentaConPin.integration.test.ts` (4e-2).
 *
 * `logAction` está simulado y no escribe nada (como una bitácora caída): toda fila `GIFT_CARD_SALE_CREATED` en la base sale de la
 * transacción. La salida del código en un reenvío (`GIFT_CARD_CODE_REVEALED`) sí se escribe: va directo, sin `logAction`.
 */
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'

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
// El plan de tarjetas de regalo: aquí se prueba el PIN, no el plan.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
// La bitácora de después del commit no escribe nada: si una fila `GIFT_CARD_SALE_CREATED` está en la base, la escribió la transacción.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { llaveDeVenderTarjetas } from '@/lib/llavesDeTarjetas'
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

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const UA = 'prueba-pos-4e3'
const TEXTO_DE_TARJETAS = 'La autorización ya no sirve para esta venta de tarjetas de regalo. Pide el PIN otra vez.'

describe('Permisos 4e-3 · «Vender» tarjetas de regalo con el PIN del gerente atado a ESA venta y a su total (integration, real DB)', () => {
  let orgId = ''
  let venueId = ''
  let gerenteSV = ''
  let sinVender = ''
  let sinVenderSV = ''
  let conVender = ''
  let conVenderSV = ''

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({
        data: {
          name: `ITEST pin4e3v Org ${RUN}`,
          slug: `itest-pin4e3v-org-${RUN}`,
          email: `itest-pin4e3v-${RUN}@test.com`,
          phone: '5550000000',
        },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { name: `ITEST pin4e3v ${RUN}`, slug: `itest-pin4e3v-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
      })
    ).id
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [500, 1000] } })
    const persona = async (clave: string, role: 'MANAGER' | 'CASHIER', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `itest-pin4e3v-${clave}-${RUN}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
      })
      const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return { staffId: s.id, sv: sv.id }
    }
    gerenteSV = (await persona('gerente', 'MANAGER')).sv
    // Sin `giftCards:sell`: vender le pide el PIN.
    const setId = (
      await prisma.permissionSet.create({ data: { venueId, name: `Sin vender ${RUN}`, permissions: ['giftCards:read', 'orders:read'] } })
    ).id
    const sv = await persona('sin-vender', 'CASHIER', setId)
    sinVender = sv.staffId
    sinVenderSV = sv.sv
    // La cajera de fábrica trae `giftCards:sell`.
    const cv = await persona('con-vender', 'CASHIER')
    conVender = cv.staffId
    conVenderSV = cv.sv
  })

  beforeEach(() => jest.clearAllMocks())

  // Sólo lo de este negocio (sin venueId no se borra nada); los sobres y la libreta se quedan en la base desechable.
  afterAll(async () => {
    if (!venueId) return
    await prisma.permissionOverride.deleteMany({ where: { venueId } })
    await limpiarNegocioDePrueba(venueId)
  })

  /** $500 impresa + $300.50 en mano = 80,050 centavos. */
  const TOTAL_CENTAVOS = 80_050
  const cuerpo = (idempotencyKey: string, extra: Record<string, unknown> = {}) => ({
    idempotencyKey,
    purchaserName: 'Comprador',
    sobres: [
      { amount: 500, deliveryChannel: 'PRINTED' },
      { amount: 300.5, deliveryChannel: 'HANDED_TO_BUYER' },
    ],
    ...extra,
  })

  /** Un PIN que el gerente ya tecleó para `pidio` (por default la cajera sin `giftCards:sell`), atado a `llave`. */
  async function pin(llave: string, opciones: { pidio?: string; expiresAt?: Date } = {}): Promise<string> {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId,
        token,
        permission: 'giftCards:sell',
        authorizedById: gerenteSV,
        requestedById: opciones.pidio ?? sinVenderSV,
        operationKey: llave,
        expiresAt: opciones.expiresAt ?? new Date(Date.now() + 60 * 60_000),
      },
    })
    return token
  }

  const vender = (staffId: string, body: Record<string, unknown>) =>
    request(pos)
      .post(`/m/venues/${venueId}/gift-cards/orders`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueId)
      .set('user-agent', UA)
      .send(body)

  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const SIN_GASTAR = { consumedAt: null, consumedRoute: null }
  const ventasCon = (idempotencyKey: string) => prisma.order.count({ where: { venueId, externalId: `giftcard:${idempotencyKey}` } })
  /** Las bitácoras de la venta escritas en la base (la transacción). */
  const enLaBase = (orderId: string) =>
    prisma.activityLog.findMany({
      where: { venueId, action: 'GIFT_CARD_SALE_CREATED', entityId: orderId },
      select: { staffId: true, entity: true, data: true, ipAddress: true, userAgent: true },
    })
  /** Las que salieron por `auditarTarjetas` → `logAction` (después del commit). */
  const despues = (orderId: string) =>
    jest.mocked(logAction).mock.calls.filter(([p]) => p.action === 'GIFT_CARD_SALE_CREATED' && p.entityId === orderId)
  const reveladas = (ids: string[]) =>
    prisma.activityLog.count({ where: { venueId, action: 'GIFT_CARD_CODE_REVEALED', entityId: { in: ids } } })

  it('vende con el PIN atado: 201, PIN gastado y bitácora con autorizadoPor', async () => {
    const k = randomUUID()
    const llave = llaveDeVenderTarjetas(k, TOTAL_CENTAVOS)
    const token = await pin(llave)

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ replay: false, total: 800.5 })
    expect(r.body.data.sobres.every((s: any) => typeof s.codigo === 'string')).toBe(true)
    expect(await delPin(token)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await enLaBase(r.body.data.orderId)).toEqual([
      {
        staffId: sinVender,
        entity: 'Order',
        data: { idempotencyKey: k, sobres: 2, total: 800.5, autorizadoPor: gerenteSV },
        ipAddress: expect.any(String),
        userAgent: UA,
      },
    ])
    // El controlador no escribe una segunda, ni salidas del código: es una venta nueva, no un reenvío.
    expect(despues(r.body.data.orderId)).toHaveLength(0)
    expect(await reveladas(r.body.data.sobres.map((s: any) => s.id))).toBe(0)
  })

  it('reenvío de la misma venta con el mismo PIN: 200 con el mismo orderId y una sola bitácora', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const primera = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(primera.status).toBe(201)
    const ids = primera.body.data.sobres.map((s: any) => s.id)
    expect(await reveladas(ids)).toBe(0)
    const gastado = (await delPin(token)).consumedAt!
    const otraVez = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ replay: true, orderId: primera.body.data.orderId })
    // El PIN ya aplicó su llave: los códigos salen como en la primera.
    expect(otraVez.body.data.sobres.map((s: any) => s.codigo)).toEqual(primera.body.data.sobres.map((s: any) => s.codigo))
    expect((await delPin(token)).consumedAt!.getTime()).toBe(gastado.getTime())
    expect(await enLaBase(primera.body.data.orderId)).toHaveLength(1)
    expect(await ventasCon(k)).toBe(1)
    // El reenvío sí entrega los códigos: una salida por sobre.
    expect(await reveladas(ids)).toBe(2)
  })

  it('reenvío con un PIN válido que no se gastó en esa venta: 200 con el folio y codigoOculto en todos los sobres', async () => {
    const k = randomUUID()
    // La venta la creó una sesión con permiso (sin PIN).
    const original = await vender(conVender, cuerpo(k))
    expect(original.status).toBe(201)
    const ids = original.body.data.sobres.map((s: any) => s.id)
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ replay: true, orderId: original.body.data.orderId, orderNumber: original.body.data.orderNumber })
    expect(r.body.data.sobres).toHaveLength(2)
    expect(r.body.data.sobres.every((s: any) => s.codigoOculto && s.codigo === null && s.pageToken === null && s.pageUrl === null)).toBe(
      true,
    )
    expect(await reveladas(ids)).toBe(0)
    // El reenvío no escribe nada: el PIN sigue sin gastar.
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('dos envíos a la vez con el mismo PIN: una sola venta', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const [a, b] = await Promise.all([
      vender(sinVender, cuerpo(k, { autorizacion: token })),
      vender(sinVender, cuerpo(k, { autorizacion: token })),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 201])
    expect(a.body.data.orderId).toBe(b.body.data.orderId)
    expect(await ventasCon(k)).toBe(1)
    expect(await enLaBase(a.body.data.orderId)).toHaveLength(1)
    expect((await delPin(token)).consumedAt).toEqual(expect.any(Date))
  })

  it('PIN de otro total: 403 AUTORIZACION_NO_SIRVE y no se crea nada', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, 50_000))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.error).toBe(TEXTO_DE_TARJETAS)
    expect(await ventasCon(k)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('PIN vencido: 403 y no se crea la venta', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS), { expiresAt: new Date(Date.now() - 60_000) })

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await ventasCon(k)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('con giftCards:sell la autorizacion no se gasta', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS), { pidio: conVenderSV })

    const r = await vender(conVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    // La bitácora de hoy: después del commit, por `auditarTarjetas`, sin `autorizadoPor`.
    expect(await enLaBase(r.body.data.orderId)).toHaveLength(0)
    const hoy = despues(r.body.data.orderId)
    expect(hoy).toHaveLength(1)
    expect(hoy[0][0]).toMatchObject({ staffId: conVender, data: { idempotencyKey: k, sobres: 2, total: 800.5 } })
    expect(hoy[0][0].data).not.toHaveProperty('autorizadoPor')
  })

  it('sin autorizacion y sin permiso: 403 de hoy', async () => {
    const k = randomUUID()
    const r = await vender(sinVender, cuerpo(k))
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(await ventasCon(k)).toBe(0)
  })

  it('la respuesta no trae bitacoraEnLaTx', async () => {
    const k = randomUUID()
    const token = await pin(llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(r.body.data).not.toHaveProperty('bitacoraEnLaTx')
    const otraVez = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).not.toHaveProperty('bitacoraEnLaTx')
  })
})
