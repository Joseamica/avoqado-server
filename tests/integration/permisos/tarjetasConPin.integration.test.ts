// tests/integration/permisos/tarjetasConPin.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4e-3 (hz:1c2e2347:D7): las tarjetas de regalo del POS con el PIN de un gerente atado a UNA
 * operación (`autorizacion` en el cuerpo). «Vender» (`POST /mobile/venues/:venueId/gift-cards/orders`): la llave es
 * `tarjetas:vender:<idempotencyKey>:<totalCentavos>`; el PIN se gasta y la bitácora `GIFT_CARD_SALE_CREATED` con quién autorizó se escribe
 * en la MISMA transacción que crea la venta. Sin `autorizacion`, lo de hoy. Montado como `cancelarCuentaConPin.integration.test.ts` (4e-2).
 * «Cancelar venta» y «Liberar» (`…/orders/:orderId/cancel-sale` y `…/release-cancel`): la llave lleva la cuenta y la `operationKey` de la
 * ventana (`tarjetas:cancelar-venta:…` y `tarjetas:liberar-cancelacion:…`), y el PIN sólo se gasta si esa llamada bloquea o libera algo.
 * «Mostrar los códigos» (`…/orders/:orderId/reveal`): sirve el PIN que YA se gastó en vender ESA cuenta, y aquí nunca se gasta.
 * Dos envíos iguales a la vez se fuerzan EN ORDEN con candados de verdad (`dosALaVez`), no con la suerte de un `Promise.all`.
 *
 * `logAction` está simulado y no escribe nada (como una bitácora caída): toda fila `GIFT_CARD_SALE_…` en la base sale de la
 * transacción. La salida del código en un reenvío (`GIFT_CARD_CODE_REVEALED`) sí se escribe: va directo, sin `logAction`.
 */
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import type { NextFunction, Request, Response } from 'express'
import type { Test } from 'supertest'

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
// La bitácora de después del commit no escribe nada: si una fila `GIFT_CARD_SALE_…` está en la base, la escribió la transacción.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  FORMA_DE_LLAVE_DE_TARJETAS,
  llaveDeCancelarVentaDeTarjetas,
  llaveDeLiberarCancelacionDeTarjetas,
  llaveDeVenderTarjetas,
} from '@/lib/llavesDeTarjetas'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { liberarCancelacionDeVenta } from '@/services/giftCards/giftCardCancel.service'
import { llaveDeLaVentaDeTarjetas } from '@/services/giftCards/giftCardCuenta.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import {
  crearCuentaDeMercancia,
  crearNegocioDePrueba,
  limpiarNegocioDePrueba,
  sembrarVentaDeTarjetas,
} from '../giftCards/sembrarTarjetasDeRegalo'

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

/** Un PIN que el gerente (`authorizedById`) ya tecleó para `requestedById`, atado a `llave`. */
async function pin(
  para: { venueId: string; permission: string; authorizedById: string; requestedById: string },
  llave: string,
  expiresAt = new Date(Date.now() + 60 * 60_000),
): Promise<string> {
  const token = randomUUID()
  await prisma.permissionOverride.create({ data: { ...para, token, operationKey: llave, expiresAt } })
  return token
}
const delPin = (token: string) =>
  prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
const SIN_GASTAR = { consumedAt: null, consumedRoute: null }

/** Las bitácoras escritas en la base (la transacción que gasta el PIN). */
const enLaBase = (venueId: string, action: string, orderId: string) =>
  prisma.activityLog.findMany({
    where: { venueId, action, entityId: orderId },
    select: { staffId: true, entity: true, data: true, ipAddress: true, userAgent: true },
  })
/** Las que salieron por `logAction` (después del commit). */
const despues = (action: string, orderId: string) =>
  jest.mocked(logAction).mock.calls.filter(([p]) => p.action === action && p.entityId === orderId)

/**
 * Dos envíos iguales a la vez, EN ORDEN: otra transacción toma `fila` (`FOR UPDATE`), sale el primero y se queda esperándola, sale el
 * segundo y se queda esperando al primero; entonces se suelta. Cada espera se COMPRUEBA en Postgres: si el cruce no pasa, truena.
 */
async function dosALaVez(fila: Prisma.Sql, enviar: () => Test, espera: { elPrimero: RegExp; elSegundo: RegExp }) {
  const otra = aparcarLaSiguienteTransaccion(prisma)
  const tomada = prisma.$transaction(tx => tx.$queryRaw(fila))
  try {
    const pid = await aTiempo(otra.pid, 10_000, 'la otra transacción no tomó la fila')
    // Una petición de supertest sale hasta que alguien la escucha (`then`).
    const primero = enEspera(enviar().then(r => r))
    const esperaElPrimero = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: espera.elPrimero })
    expect(esperaElPrimero).not.toBeNull()
    const segundo = enEspera(enviar().then(r => r))
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [esperaElPrimero!.pid], consulta: espera.elSegundo })).not.toBeNull()
    otra.soltar()
    return [await primero, await segundo]
  } finally {
    otra.soltar()
    otra.restaurar()
    await tomada
  }
}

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

  /** Para quién teclea el gerente su PIN: la cajera sin `giftCards:sell`. */
  const paraVender = () => ({ venueId, permission: 'giftCards:sell', authorizedById: gerenteSV, requestedById: sinVenderSV })

  const vender = (staffId: string, body: Record<string, unknown>) =>
    request(pos)
      .post(`/m/venues/${venueId}/gift-cards/orders`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueId)
      .set('user-agent', UA)
      .send(body)

  const VENDIDA = 'GIFT_CARD_SALE_CREATED'
  const ventasCon = (idempotencyKey: string) => prisma.order.count({ where: { venueId, externalId: `giftcard:${idempotencyKey}` } })
  const reveladas = (ids: string[]) =>
    prisma.activityLog.count({ where: { venueId, action: 'GIFT_CARD_CODE_REVEALED', entityId: { in: ids } } })
  /** Lo que guardó cada una de esas salidas del código. */
  const datosDeReveladas = async (ids: string[]) => {
    const where = { venueId, action: 'GIFT_CARD_CODE_REVEALED', entityId: { in: ids } }
    return (await prisma.activityLog.findMany({ where, select: { data: true } })).map(f => f.data)
  }

  it('vende con el PIN atado: 201, PIN gastado y bitácora con autorizadoPor', async () => {
    const k = randomUUID()
    const llave = llaveDeVenderTarjetas(k, TOTAL_CENTAVOS)
    const token = await pin(paraVender(), llave)

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ replay: false, total: 800.5 })
    expect(r.body.data.sobres.every((s: any) => typeof s.codigo === 'string')).toBe(true)
    expect(await delPin(token)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await enLaBase(venueId, VENDIDA, r.body.data.orderId)).toEqual([
      {
        staffId: sinVender,
        entity: 'Order',
        data: { idempotencyKey: k, sobres: 2, total: 800.5, autorizadoPor: gerenteSV },
        ipAddress: expect.any(String),
        userAgent: UA,
      },
    ])
    // El controlador no escribe una segunda, ni salidas del código: es una venta nueva, no un reenvío.
    expect(despues(VENDIDA, r.body.data.orderId)).toHaveLength(0)
    expect(await reveladas(r.body.data.sobres.map((s: any) => s.id))).toBe(0)
  })

  it('reenvío de la misma venta con el mismo PIN: 200 con el mismo orderId y una sola bitácora', async () => {
    const k = randomUUID()
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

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
    expect(await enLaBase(venueId, VENDIDA, primera.body.data.orderId)).toHaveLength(1)
    expect(await ventasCon(k)).toBe(1)
    // El reenvío sí entrega los códigos, y por el PIN: una salida por sobre, con el gerente que la autorizó.
    const salida = { motivo: 'REPLAY', idempotencyKey: k, overrideAuthorizedBy: gerenteSV }
    expect(await datosDeReveladas(ids)).toEqual([salida, salida])
  })

  it('reenvío sin PIN de quien sí puede vender: su salida del código queda como hoy, sin gerente', async () => {
    const k = randomUUID()
    const primera = await vender(conVender, cuerpo(k))
    expect(primera.status).toBe(201)

    expect((await vender(conVender, cuerpo(k))).status).toBe(200)
    const salida = { motivo: 'REPLAY', idempotencyKey: k }
    expect(await datosDeReveladas(primera.body.data.sobres.map((s: any) => s.id))).toEqual([salida, salida])
  })

  it('reenvío con un PIN válido que no se gastó en esa venta: 200 con el folio y codigoOculto en todos los sobres', async () => {
    const k = randomUUID()
    // La venta la creó una sesión con permiso (sin PIN).
    const original = await vender(conVender, cuerpo(k))
    expect(original.status).toBe(201)
    const ids = original.body.data.sobres.map((s: any) => s.id)
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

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
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const [a, b] = await Promise.all([
      vender(sinVender, cuerpo(k, { autorizacion: token })),
      vender(sinVender, cuerpo(k, { autorizacion: token })),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 201])
    expect(a.body.data.orderId).toBe(b.body.data.orderId)
    expect(await ventasCon(k)).toBe(1)
    expect(await enLaBase(venueId, VENDIDA, a.body.data.orderId)).toHaveLength(1)
    expect((await delPin(token)).consumedAt).toEqual(expect.any(Date))
  })

  it('vender: dos envíos a la vez, el segundo choca con el folio único y contesta la venta del primero', async () => {
    const k = randomUUID()
    const llave = llaveDeVenderTarjetas(k, TOTAL_CENTAVOS)
    const token = await pin(paraVender(), llave)

    const [primero, segundo] = await dosALaVez(
      Prisma.sql`SELECT id FROM "PermissionOverride" WHERE token = ${token} FOR UPDATE`,
      () => vender(sinVender, cuerpo(k, { autorizacion: token })),
      // El primero ya creó su orden y espera el PIN; el segundo, el folio único (`externalId`) de esa orden sin confirmar.
      { elPrimero: /UPDATE .*"PermissionOverride"/, elSegundo: /INSERT INTO .*"Order"/ },
    )
    expect([primero.status, segundo.status]).toEqual([201, 200])
    expect(segundo.body.data).toMatchObject({ replay: true, orderId: primero.body.data.orderId })
    // El PIN ya aplicó su llave: el segundo también trae los códigos.
    expect(segundo.body.data.sobres.map((s: any) => s.codigo)).toEqual(primero.body.data.sobres.map((s: any) => s.codigo))
    expect(await ventasCon(k)).toBe(1)
    expect(await delPin(token)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await enLaBase(venueId, VENDIDA, primero.body.data.orderId)).toHaveLength(1)
  })

  it('PIN de otro total: 403 AUTORIZACION_NO_SIRVE y no se crea nada', async () => {
    const k = randomUUID()
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, 50_000))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.error).toBe(TEXTO_DE_TARJETAS)
    expect(await ventasCon(k)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('PIN vencido: 403 y no se crea la venta', async () => {
    const k = randomUUID()
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS), new Date(Date.now() - 60_000))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await ventasCon(k)).toBe(0)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
  })

  it('con giftCards:sell la autorizacion no se gasta', async () => {
    const k = randomUUID()
    const token = await pin({ ...paraVender(), requestedById: conVenderSV }, llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const r = await vender(conVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    // La bitácora de hoy: después del commit, por `auditarTarjetas`, sin `autorizadoPor`.
    expect(await enLaBase(venueId, VENDIDA, r.body.data.orderId)).toHaveLength(0)
    const hoy = despues(VENDIDA, r.body.data.orderId)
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
    const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))

    const r = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(r.status).toBe(201)
    expect(r.body.data).not.toHaveProperty('bitacoraEnLaTx')
    const otraVez = await vender(sinVender, cuerpo(k, { autorizacion: token }))
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).not.toHaveProperty('bitacoraEnLaTx')
  })

  describe('«Mostrar los códigos»: el PIN con que se vendió también enseña los de ESA venta, el mismo día', () => {
    const idYCodigo = (s: { id: string; codigo: string }) => ({ id: s.id, codigo: s.codigo })

    /** Vendida por la ruta y cobrada hoy en efectivo: sus dos tarjetas quedan activas. */
    async function vendida(k: string, staffId: string, autorizacion?: string) {
      const r = await vender(staffId, cuerpo(k, { autorizacion }))
      expect(r.status).toBe(201)
      const { orderId, sobres } = r.body.data as { orderId: string; sobres: Array<{ id: string; codigo: string }> }
      await payCashOrder(venueId, orderId, { amount: TOTAL_CENTAVOS, tip: 0, staffId, idempotencyKey: randomUUID() })
      return { k, orderId, ids: sobres.map(s => s.id), codigos: sobres.map(idYCodigo) }
    }
    /** La vendió la cajera sin `giftCards:sell`: su PIN ya se gastó en ESA venta. */
    async function vendidaConPin() {
      const k = randomUUID()
      const token = await pin(paraVender(), llaveDeVenderTarjetas(k, TOTAL_CENTAVOS))
      return { ...(await vendida(k, sinVender, token)), token }
    }
    const mostrar = (staffId: string, orderId: string, autorizacion?: string, operationKey: string = randomUUID()) =>
      request(pos)
        .post(`/m/venues/${venueId}/gift-cards/orders/${orderId}/reveal`)
        .set('x-test-staff', staffId)
        .set('x-test-venue', venueId)
        .set('user-agent', UA)
        .send({ operationKey, autorizacion })

    it('con el PIN gastado en esa venta, la cajera sin giftCards:sell ve sus códigos', async () => {
      const v = await vendidaConPin()
      const gastado = await delPin(v.token)
      expect(gastado).toEqual({ consumedAt: expect.any(Date), consumedRoute: llaveDeVenderTarjetas(v.k, TOTAL_CENTAVOS) })

      const r = await mostrar(sinVender, v.orderId, v.token)
      expect(r.status).toBe(200)
      expect(r.body.data.orderId).toBe(v.orderId)
      expect(r.body.data.tarjetas.map(idYCodigo)).toEqual(v.codigos)
      expect(await delPin(v.token)).toEqual(gastado)
      // La salida de cada código queda en la bitácora, como hoy.
      expect(await reveladas(v.ids)).toBe(2)
    })

    it('mostrar los códigos con el PIN de la venta deja en la bitácora quién autorizó', async () => {
      const v = await vendidaConPin()

      expect((await mostrar(sinVender, v.orderId, v.token)).status).toBe(200)
      const salidas = await prisma.activityLog.findMany({
        where: { venueId, action: 'GIFT_CARD_CODE_REVEALED', entityId: { in: v.ids } },
        select: { staffId: true, data: true },
      })
      expect(salidas.map(s => [s.staffId, (s.data as any).overrideAuthorizedBy])).toEqual([
        [sinVender, gerenteSV],
        [sinVender, gerenteSV],
      ])
    })

    it('el PIN de la venta A no muestra la venta B', async () => {
      // De la misma cajera, el mismo día y por el mismo total: sólo las distingue la `idempotencyKey` con que se vendieron.
      const a = await vendidaConPin()
      const b = await vendidaConPin()

      const r = await mostrar(sinVender, b.orderId, a.token)
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ code: 'AUTORIZACION_NO_SIRVE', error: TEXTO_DE_TARJETAS })
      expect(await reveladas(b.ids)).toBe(0)
    })

    it('un PIN sin gastar no muestra nada (soloAplicada)', async () => {
      // La venta la hizo quien sí puede vender: el PIN lleva su llave exacta y está vigente, pero no se gastó en ella.
      const v = await vendida(randomUUID(), conVender)
      const token = await pin(paraVender(), llaveDeVenderTarjetas(v.k, TOTAL_CENTAVOS))

      const r = await mostrar(sinVender, v.orderId, token)
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ code: 'AUTORIZACION_NO_SIRVE', error: TEXTO_DE_TARJETAS })
      expect(await delPin(token)).toEqual(SIN_GASTAR)
      expect(await reveladas(v.ids)).toBe(0)
    })

    it('sin autorizacion y sin permiso: 403 de hoy', async () => {
      const v = await vendidaConPin()

      const r = await mostrar(sinVender, v.orderId)
      expect(r.status).toBe(403)
      expect(r.body).toMatchObject({ error: 'Forbidden', required: 'giftCards:sell', overridable: true })
      expect(await reveladas(v.ids)).toBe(0)
    })

    it('con giftCards:sell: como hoy, con o sin autorizacion', async () => {
      const v = await vendida(randomUUID(), conVender)
      const token = await pin({ ...paraVender(), requestedById: conVenderSV }, llaveDeVenderTarjetas(v.k, TOTAL_CENTAVOS))

      for (const autorizacion of [undefined, token]) {
        const r = await mostrar(conVender, v.orderId, autorizacion)
        expect(r.status).toBe(200)
        expect(r.body.data.tarjetas.map(idYCodigo)).toEqual(v.codigos)
      }
      expect(await delPin(token)).toEqual(SIN_GASTAR)
      expect(await reveladas(v.ids)).toBe(4)
    })

    it('otro día el PIN de la venta ya no los muestra: el 403 de hoy', async () => {
      const v = await vendidaConPin()
      await prisma.giftCard.updateMany({
        where: { venueId, id: { in: v.ids } },
        data: { activatedAt: new Date(Date.now() - 48 * 60 * 60_000) },
      })

      const r = await mostrar(sinVender, v.orderId, v.token)
      expect(r.status).toBe(403)
      expect(r.body.code).toBe('GIFT_CARD_REVEAL_NOT_ALLOWED')
      expect(await reveladas(v.ids)).toBe(0)
    })

    it('con autorizacion, una operationKey con dos puntos: 400; sin ella, la de hoy', async () => {
      const v = await vendidaConPin()
      const operationKey = `imprimir:${randomUUID()}`

      const r = await mostrar(sinVender, v.orderId, v.token, operationKey)
      expect(r.status).toBe(400)
      expect(r.body.error).toContain('Clave de operación inválida')
      expect((await mostrar(conVender, v.orderId, undefined, operationKey)).status).toBe(200)
    })

    it('una orden que no es de tarjetas: el 404 de hoy, también con autorizacion', async () => {
      const { token } = await vendidaConPin()
      const { orderId } = await crearCuentaDeMercancia({ venueId, staffId: conVender, total: 100 })

      for (const r of [await mostrar(conVender, orderId), await mostrar(sinVender, orderId, token)]) {
        expect(r.status).toBe(404)
        expect(r.body.code).toBe('GIFT_CARD_NOT_FOUND')
      }
    })

    it('una cuenta sin la marca `giftcard:` da una llave que ningún PIN puede tener', async () => {
      const v = await vendidaConPin()

      for (const externalId of [null, `otra:${v.k}`]) {
        await prisma.order.update({ where: { id: v.orderId }, data: { externalId } })
        expect(await llaveDeLaVentaDeTarjetas(venueId, v.orderId)).not.toMatch(new RegExp(`^${FORMA_DE_LLAVE_DE_TARJETAS}$`))
        const r = await mostrar(sinVender, v.orderId, v.token)
        expect(r.status).toBe(403)
        expect(r.body).toEqual({ code: 'AUTORIZACION_NO_SIRVE', error: TEXTO_DE_TARJETAS })
      }
      expect(await reveladas(v.ids)).toBe(0)
    })
  })
})

describe('Permisos 4e-3 · «Cancelar venta» y «Liberar» tarjetas de regalo con el PIN del gerente atado a ESA ventana (integration, real DB)', () => {
  let venueId = ''
  let organizationId = ''
  // La cajera de fábrica no trae `giftCards:manage`: cancelar y liberar le piden el PIN. El gerente sí lo trae: es «la otra caja».
  let cajera = ''
  let cajeraSV = ''
  let gerente = ''
  let gerenteSV = ''

  beforeAll(async () => {
    ;({ venueId, organizationId, staffId: cajera } = await crearNegocioDePrueba('pin4e3c'))
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    cajeraSV = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: cajera }, select: { id: true } })).id
    gerente = (
      await prisma.staff.create({
        data: { email: `itest-pin4e3c-gerente-${RUN}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
      })
    ).id
    gerenteSV = (await prisma.staffVenue.create({ data: { venueId, staffId: gerente, role: 'MANAGER' } })).id
  })

  beforeEach(() => jest.clearAllMocks())

  // Sólo lo de este negocio (sin venueId no se borra nada); los sobres y la libreta se quedan en la base desechable.
  afterAll(async () => {
    if (!venueId) return
    await prisma.permissionOverride.deleteMany({ where: { venueId } })
    await limpiarNegocioDePrueba(venueId)
  })

  /** Una venta de dos tarjetas, $1,000 en efectivo, cobrada hoy. */
  const venta = () => sembrarVentaDeTarjetas({ venueId, organizationId, staffId: cajera, montos: [400, 600], metodo: 'CASH' })

  /** Para quién teclea el gerente su PIN: la cajera, que no trae `giftCards:manage`. */
  const paraCancelar = () => ({ venueId, permission: 'giftCards:manage', authorizedById: gerenteSV, requestedById: cajeraSV })

  /** La ventana que abrió la CAJERA: su `operationKey` y el PIN que el gerente tecleó para ELLA. */
  async function ventana(llaveDe: (orderId: string, operationKey: string) => string, orderId: string) {
    const operationKey = randomUUID()
    const llave = llaveDe(orderId, operationKey)
    return { operationKey, llave, autorizacion: await pin(paraCancelar(), llave) }
  }

  type Ventana = { operationKey: string; autorizacion?: string }
  const mandar = (staffId: string, ruta: string, cuerpo: Record<string, unknown>) =>
    request(pos)
      .post(`/m/venues/${venueId}/gift-cards/orders/${ruta}`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueId)
      .set('user-agent', UA)
      .send(cuerpo)
  const cancelar = (staffId: string, orderId: string, { operationKey, autorizacion }: Ventana) =>
    mandar(staffId, `${orderId}/cancel-sale`, { operationKey, autorizacion })
  const liberar = (staffId: string, orderId: string, { operationKey, autorizacion }: Ventana, cancelacionDesde?: string) =>
    mandar(staffId, `${orderId}/release-cancel`, { operationKey, autorizacion, confirmacionNoDevuelto: true, cancelacionDesde })
  /** Lo que ve la CAJERA al abrir la cuenta. */
  const cancelDeLaCuenta = async (orderId: string) => {
    const r = await request(pos)
      .get(`/m/venues/${venueId}/gift-cards/orders/${orderId}`)
      .set('x-test-staff', cajera)
      .set('x-test-venue', venueId)
    expect(r.status).toBe(200)
    return r.body.data.cancel
  }
  const desdeDeLaCuenta = async (orderId: string): Promise<string> => {
    const { desde } = await cancelDeLaCuenta(orderId)
    expect(desde).toEqual(expect.any(String))
    return desde
  }
  /** La otra caja, con el permiso y sin PIN. */
  const otraCajaCancela = async (orderId: string) => {
    const r = await cancelar(gerente, orderId, { operationKey: randomUUID() })
    expect(r.status).toBe(200)
  }
  const otraCajaLibera = async (orderId: string) => {
    const r = await liberar(gerente, orderId, { operationKey: randomUUID() })
    expect(r.status).toBe(200)
  }

  const ordenados = (ids: unknown) => [...(ids as string[])].sort()
  const estados = async (ids: string[]) =>
    (await prisma.giftCard.findMany({ where: { id: { in: ids } }, select: { status: true } })).map(s => s.status)
  const bloqueos = (ids: string[]) =>
    prisma.giftCardActivity.findMany({ where: { giftCardId: { in: ids }, type: 'BLOCK' }, select: { reason: true, createdAt: true } })
  const INICIADA = 'GIFT_CARD_SALE_CANCEL_STARTED'
  const LIBERADA = 'GIFT_CARD_SALE_CANCEL_RELEASED'

  /** Dos envíos de la MISMA ventana: los dos esperan la fila de la cuenta (`lockExistingOrderForPayment`), uno detrás del otro. */
  const dosConLaMismaVentana = (orderId: string, enviar: () => Test) => {
    const laCuenta = /WITH RECURSIVE input AS/
    const fila = Prisma.sql`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`
    return dosALaVez(fila, enviar, { elPrimero: laCuenta, elSegundo: laCuenta })
  }

  it('cancela con PIN: sobres BLOCKED/CANCEL_IN_PROGRESS, PIN gastado, bitácora en la tx y ningún reembolso', async () => {
    const v = await venta()
    const cobros = await prisma.payment.count({ where: { orderId: v.orderId } })
    const w = await ventana(llaveDeCancelarVentaDeTarjetas, v.orderId)

    const r = await cancelar(cajera, v.orderId, w)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body.data)).toEqual(['giftCardIds'])
    expect(ordenados(r.body.data.giftCardIds)).toEqual(ordenados(v.giftCardIds))
    expect(await estados(v.giftCardIds)).toEqual(['BLOCKED', 'BLOCKED'])
    expect((await bloqueos(v.giftCardIds)).map(b => b.reason)).toEqual(['CANCEL_IN_PROGRESS', 'CANCEL_IN_PROGRESS'])
    expect(await delPin(w.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: w.llave })
    const filas = await enLaBase(venueId, INICIADA, v.orderId)
    expect(filas).toEqual([
      {
        staffId: cajera,
        entity: 'Order',
        data: { giftCardIds: expect.any(Array), operationKey: w.operationKey, autorizadoPor: gerenteSV },
        ipAddress: expect.any(String),
        userAgent: UA,
      },
    ])
    expect(ordenados((filas[0].data as any).giftCardIds)).toEqual(ordenados(v.giftCardIds))
    // El servicio no escribe una segunda después del commit.
    expect(despues(INICIADA, v.orderId)).toHaveLength(0)
    // «Cancelar venta» sólo bloquea las tarjetas: el dinero no se mueve.
    expect(await prisma.payment.count({ where: { orderId: v.orderId } })).toBe(cobros)
  })

  it('reenvío con la misma operationKey: 200, mismos giftCardIds, PIN gastado una vez y una bitácora', async () => {
    const v = await venta()
    const w = await ventana(llaveDeCancelarVentaDeTarjetas, v.orderId)

    const primera = await cancelar(cajera, v.orderId, w)
    expect(primera.status).toBe(200)
    const gastado = (await delPin(w.autorizacion)).consumedAt!
    const otraVez = await cancelar(cajera, v.orderId, w)
    expect(otraVez.status).toBe(200)
    expect(otraVez.body).toEqual(primera.body)
    expect((await delPin(w.autorizacion)).consumedAt!.getTime()).toBe(gastado.getTime())
    expect(await bloqueos(v.giftCardIds)).toHaveLength(2)
    expect(await enLaBase(venueId, INICIADA, v.orderId)).toHaveLength(1)
    expect(despues(INICIADA, v.orderId)).toHaveLength(0)
  })

  it('cancelar: dos envíos a la vez con la misma ventana', async () => {
    const v = await venta()
    const w = await ventana(llaveDeCancelarVentaDeTarjetas, v.orderId)

    const [primero, segundo] = await dosConLaMismaVentana(v.orderId, () => cancelar(cajera, v.orderId, w))
    expect([primero.status, segundo.status]).toEqual([200, 200])
    expect(ordenados(primero.body.data.giftCardIds)).toEqual(ordenados(v.giftCardIds))
    expect(ordenados(segundo.body.data.giftCardIds)).toEqual(ordenados(v.giftCardIds))
    expect(await delPin(w.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: w.llave })
    expect(await bloqueos(v.giftCardIds)).toHaveLength(2)
    expect(await enLaBase(venueId, INICIADA, v.orderId)).toHaveLength(1)
    expect(despues(INICIADA, v.orderId)).toHaveLength(0)
  })

  it('otra caja ya la inició con otra operationKey: 200 y este PIN no se gasta', async () => {
    const v = await venta()
    const w = await ventana(llaveDeCancelarVentaDeTarjetas, v.orderId)
    await otraCajaCancela(v.orderId)

    const r = await cancelar(cajera, v.orderId, w)
    expect(r.status).toBe(200)
    expect(ordenados(r.body.data.giftCardIds)).toEqual(ordenados(v.giftCardIds))
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
    // Sigue la de la otra caja: ni otro bloqueo ni otra bitácora.
    expect(await bloqueos(v.giftCardIds)).toHaveLength(2)
    expect(await enLaBase(venueId, INICIADA, v.orderId)).toHaveLength(0)
    expect(despues(INICIADA, v.orderId)).toHaveLength(1)
  })

  it('venta ya devuelta: 409 GIFT_CARD_SALE_ALREADY_CANCELLED y el PIN no se gasta', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    await issueRefund({ venueId, paymentId: v.pagos[0].id, amount: 100_000, reason: 'CANCELLED_ORDER', staffId: gerente })
    expect(await estados(v.giftCardIds)).toEqual(['DEACTIVATED', 'DEACTIVATED'])

    const w = await ventana(llaveDeCancelarVentaDeTarjetas, v.orderId)
    const r = await cancelar(cajera, v.orderId, w)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('GIFT_CARD_SALE_ALREADY_CANCELLED')
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
    // Liberarla tampoco: ya no hay nada que regresar.
    const l = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)
    const rl = await liberar(cajera, v.orderId, l)
    expect(rl.status).toBe(409)
    expect(rl.body.code).toBe('GIFT_CARD_SALE_ALREADY_CANCELLED')
    expect(await delPin(l.autorizacion)).toEqual(SIN_GASTAR)
  })

  it('el PIN de liberar no sirve para cancelar: 403 AUTORIZACION_NO_SIRVE', async () => {
    const v = await venta()
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)

    const r = await cancelar(cajera, v.orderId, w)
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(r.body.error).toBe(TEXTO_DE_TARJETAS)
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
  })

  it('con autorizacion, una operationKey con dos puntos: 400 y nada gastado', async () => {
    const v = await venta()
    const operationKey = `cancelar:${randomUUID()}`
    const token = await pin(paraCancelar(), llaveDeCancelarVentaDeTarjetas(v.orderId, operationKey))

    const r = await cancelar(cajera, v.orderId, { operationKey, autorizacion: token })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Clave de operación inválida')
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    // Sin `autorizacion` se acepta la de hoy.
    expect((await cancelar(gerente, v.orderId, { operationKey })).status).toBe(200)
  })

  it('con giftCards:manage la autorizacion no se gasta y la bitácora es la de hoy', async () => {
    const v = await venta()
    const operationKey = randomUUID()
    const token = await pin({ ...paraCancelar(), requestedById: gerenteSV }, llaveDeCancelarVentaDeTarjetas(v.orderId, operationKey))

    const r = await cancelar(gerente, v.orderId, { operationKey, autorizacion: token })
    expect(r.status).toBe(200)
    expect(await delPin(token)).toEqual(SIN_GASTAR)
    expect(await enLaBase(venueId, INICIADA, v.orderId)).toHaveLength(0)
    expect(despues(INICIADA, v.orderId).map(([p]) => p.data)).toEqual([{ giftCardIds: r.body.data.giftCardIds }])
  })

  it('libera con PIN: sobres ACTIVE, PIN gastado y GIFT_CARD_SALE_CANCEL_RELEASED con autorizadoPor', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)

    const r = await liberar(cajera, v.orderId, w)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: { released: true } })
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    expect(await delPin(w.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: w.llave })
    const filas = await enLaBase(venueId, LIBERADA, v.orderId)
    expect(filas).toEqual([
      {
        staffId: cajera,
        entity: 'Order',
        data: { giftCardIds: expect.any(Array), operationKey: w.operationKey, autorizadoPor: gerenteSV },
        ipAddress: expect.any(String),
        userAgent: UA,
      },
    ])
    expect(ordenados((filas[0].data as any).giftCardIds)).toEqual(ordenados(v.giftCardIds))
    expect(despues(LIBERADA, v.orderId)).toHaveLength(0)
  })

  it('liberar: dos envíos a la vez con la misma ventana', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)

    const [primero, segundo] = await dosConLaMismaVentana(v.orderId, () => liberar(cajera, v.orderId, w))
    expect([primero.status, segundo.status]).toEqual([200, 200])
    expect([primero.body.data, segundo.body.data]).toEqual([{ released: true }, { released: true }])
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    expect(await delPin(w.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: w.llave })
    expect(await enLaBase(venueId, LIBERADA, v.orderId)).toHaveLength(1)
    expect(despues(LIBERADA, v.orderId)).toHaveLength(0)
  })

  it('ya liberada por otra caja: 200 { released: true } y el PIN no se gasta', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)
    await otraCajaLibera(v.orderId)

    const r = await liberar(cajera, v.orderId, w)
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({ released: true })
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
    expect(await enLaBase(venueId, LIBERADA, v.orderId)).toHaveLength(0)
    expect(despues(LIBERADA, v.orderId)).toHaveLength(1)
  })

  it('la cancelación que se revisó se resolvió y empezó otra: 409 GIFT_CARD_CANCEL_CHANGED, nada se libera ni se gasta', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const desde = await desdeDeLaCuenta(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)
    // Mientras la ventana sigue abierta, la otra caja la libera y empieza otra.
    await otraCajaLibera(v.orderId)
    await otraCajaCancela(v.orderId)

    const r = await liberar(cajera, v.orderId, w, desde)
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      code: 'GIFT_CARD_CANCEL_CHANGED',
      error: 'Esta cancelación cambió mientras la revisabas. Vuelve a abrir la venta para ver su estado.',
    })
    expect(await estados(v.giftCardIds)).toEqual(['BLOCKED', 'BLOCKED'])
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
    expect(await enLaBase(venueId, LIBERADA, v.orderId)).toHaveLength(0)
    // La de la otra caja, y ninguna más.
    expect(despues(LIBERADA, v.orderId)).toHaveLength(1)
  })

  it('otra caja ya la liberó y no empezó otra: 200 con cancelacionDesde', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const desde = await desdeDeLaCuenta(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)
    await otraCajaLibera(v.orderId)

    const r = await liberar(cajera, v.orderId, w, desde)
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({ released: true })
    expect(await delPin(w.autorizacion)).toEqual(SIN_GASTAR)
  })

  it('reenvío completo de una liberación hecha con cancelacionDesde: 200', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    const desde = await desdeDeLaCuenta(v.orderId)
    const w = await ventana(llaveDeLiberarCancelacionDeTarjetas, v.orderId)

    expect((await liberar(cajera, v.orderId, w, desde)).status).toBe(200)
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    const gastado = (await delPin(w.autorizacion)).consumedAt!
    const otraVez = await liberar(cajera, v.orderId, w, desde)
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toEqual({ released: true })
    expect((await delPin(w.autorizacion)).consumedAt!.getTime()).toBe(gastado.getTime())
    expect(await enLaBase(venueId, LIBERADA, v.orderId)).toHaveLength(1)
  })

  it('sin cancelacionDesde (panel, MCP): como hoy', async () => {
    const v = await venta()
    await otraCajaCancela(v.orderId)
    await otraCajaLibera(v.orderId)
    await otraCajaCancela(v.orderId)
    jest.clearAllMocks()

    const r = await liberarCancelacionDeVenta(venueId, v.orderId, {
      staffId: gerente,
      operationKey: randomUUID(),
      confirmacionNoDevuelto: true,
    })
    expect(ordenados(r.liberadas)).toEqual(ordenados(v.giftCardIds))
    expect(await estados(v.giftCardIds)).toEqual(['ACTIVE', 'ACTIVE'])
    // La bitácora de hoy: después del commit, sin `operationKey` ni `autorizadoPor`.
    expect(await enLaBase(venueId, LIBERADA, v.orderId)).toHaveLength(0)
    expect(despues(LIBERADA, v.orderId).map(([p]) => p.data)).toEqual([{ giftCardIds: r.liberadas }])
  })

  it('la cuenta en curso trae cancel.desde y la que no, null', async () => {
    const v = await venta()
    expect(await cancelDeLaCuenta(v.orderId)).toEqual({ allowed: true, reason: null, message: null, desde: null })
    await otraCajaCancela(v.orderId)
    const ultimo = Math.max(...(await bloqueos(v.giftCardIds)).map(b => b.createdAt.getTime()))
    expect(await cancelDeLaCuenta(v.orderId)).toEqual({
      allowed: false,
      reason: 'IN_PROGRESS',
      message: null,
      desde: new Date(ultimo).toISOString(),
    })
  })
})
