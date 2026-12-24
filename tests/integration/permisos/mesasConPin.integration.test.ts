/**
 * Integration (REAL DB) — Permisos como Square 4e-5 (hz:1c2e2347:D7): lo que el mesero hace en la cuenta de una mesa con el PIN de un gerente.
 *
 * «Cortesía en la cuenta» (`POST /mobile/venues/:venueId/orders/:orderId/comp`): el PIN va atado a ESA cuenta, a la versión que vio el
 * gerente y a los centavos que regala como máximo. Se gasta, y la bitácora `ORDER_COMPED` con quién autorizó se escribe, en la MISMA
 * transacción que regala. Sin `autorizacion`, lo de hoy (incluido el PIN suelto por `X-Permission-Override`).
 *
 * «Cobro por servicio» (`POST …/orders/:orderId/service-charges`): el PIN va atado a ESA cuenta, a ESE cobro y a los centavos que pone como
 * máximo. No se compara la versión: decide el importe. Se gasta, y `ORDER_SERVICE_CHARGE_APPLIED` se escribe, donde se pone el cobro.
 *
 * «+ Abrir cuenta» (`OPEN_TABLE` por `POST …/sync/intents`, y las fichas de `POST …/tab-slots/ensure`): el PIN va atado al id local de la
 * cuenta y vale al DARLO, porque la cola puede subir horas después con rondas y efectivo detrás. Se gasta, y `PERMISSION_OVERRIDE_USED` se
 * escribe, en la transacción que abre la cuenta. Asegurar fichas sólo lo revisa.
 *
 * Cobrar la mesa de otro mesero (`POST …/orders/:orderId/pay`, `…/pay-gift-card` y `PAY_CASH` de la cola), con «Solo el propietario puede
 * modificar sus mesas» prendido: la app no manda nada; el SERVIDOR busca si a ESA persona le autorizaron ESA cuenta. Vale al DARLA y para
 * todos los cobros de esa cuenta: aquí no se gasta ni se escribe bitácora (`PERMISSION_OVERRIDE_USED` ya se escribió al dar el PIN).
 *
 * `logAction` está simulado y no escribe nada (como una bitácora caída): toda fila de esas tres en la base sale de la transacción. Las
 * llaves van escritas a mano, como las arma el POS. «Otra caja» son los servicios de verdad del POS y de la TPV.
 */
import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import 'express-async-errors' // Como `src/app.ts`: los controladores de tarjetas de regalo no usan try/catch.
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

// La sesión (el JWT) la da la cabecera de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: req.headers['x-test-staff'], venueId: req.params.venueId, role: 'WAITER' }
    next()
  },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/shared/avisoDeCuentaCambiada', () => ({
  ...jest.requireActual('@/services/shared/avisoDeCuentaCambiada'),
  avisarQueCambioLaCuenta: jest.fn(),
}))
// El plan (Mesas): aquí se prueba el PIN.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import prisma from '@/utils/prismaClient'
import mobileRoutes from '@/routes/mobile.routes'
import { logAction } from '@/services/dashboard/activity-log.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import {
  applyOrderDiscount,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { applyServiceCharge, removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { comoJson, nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
import * as descuentosTpv from '@/services/tpv/discount.tpv.service'
import * as ordenesTpv from '@/services/tpv/order.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(120_000)

const pos = express()
pos.use(express.json())
pos.use('/m', mobileRoutes)
pos.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message })
})

const MOTIVO = 'Amigos y familia'
const SIN_GASTAR = { consumedAt: null, consumedRoute: null }
const CAMBIO = {
  code: 'AUTORIZACION_NO_SIRVE',
  error: 'La cuenta cambió mientras se autorizaba. Revísala y pide el PIN otra vez.',
}
const NO_SIRVE = { code: 'AUTORIZACION_NO_SIRVE', error: 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.' }
const GERENTE_YA_NO = { code: 'AUTORIZACION_NO_SIRVE', error: 'El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.' }

describe('Permisos 4e-5 · la cuenta de una mesa con el PIN del gerente (integration, real DB)', () => {
  const RUN = randomUUID()
  /** Sin fila: `PermissionOverride` no la liga, y aquí sólo importa que NO es la del negocio de la prueba. */
  const OTRA_SUCURSAL = `itest-otra-${RUN}`
  const staffIds: string[] = []
  let organizationId = ''
  let venueId = ''
  type Persona = { staffId: string; sv: string }
  let gerente: Persona
  /** Un mesero de fábrica: trae `orders:update` y no `orders:comp`. El POS le pide el PIN. */
  let mesero: Persona
  let otroMesero: Persona
  /** Un puesto que sólo ve cuentas: sin `orders:update`. El POS le pide el PIN para poner un cobro por servicio. */
  let limitado: Persona
  let otroLimitado: Persona
  let regalaSetId = ''
  let soloVeSetId = ''
  let producto100 = ''
  let otro100 = ''
  let producto300 = ''
  let cargo10 = ''

  const persona = async (role: 'MANAGER' | 'WAITER', permissionSetId?: string): Promise<Persona> => {
    const s = await prisma.staff.create({
      data: { email: `itest-pin4e5-${randomUUID()}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
    })
    staffIds.push(s.id)
    const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, permissionSetId } })
    return { staffId: s.id, sv: sv.id }
  }

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: {
        name: `ITEST pin4e5 Org ${RUN}`,
        slug: `itest-pin4e5-org-${RUN}`,
        email: `itest-pin4e5-${RUN}@test.com`,
        phone: '5550000000',
      },
    })
    organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { name: `ITEST pin4e5 ${RUN}`, slug: `itest-pin4e5-${RUN}`, organizationId, timezone: 'America/Mexico_City' },
    })
    venueId = venue.id
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    gerente = await persona('MANAGER')
    mesero = await persona('WAITER')
    otroMesero = await persona('WAITER')
    regalaSetId = (
      await prisma.permissionSet.create({ data: { venueId, name: `Regala ${RUN}`, permissions: ['orders:comp', 'orders:update'] } })
    ).id
    soloVeSetId = (await prisma.permissionSet.create({ data: { venueId, name: `Sólo ve ${RUN}`, permissions: ['orders:read'] } })).id
    limitado = await persona('WAITER', soloVeSetId)
    otroLimitado = await persona('WAITER', soloVeSetId)
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Catálogo', slug: 'catalogo' } })
    const producto = async (price: number) =>
      (
        await prisma.product.create({
          data: { venueId, categoryId: categoria.id, name: `Producto ${randomUUID()}`, sku: randomUUID(), price },
        })
      ).id
    producto100 = await producto(100)
    otro100 = await producto(100)
    producto300 = await producto(300)
    cargo10 = (await prisma.serviceCharge.create({ data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10 } })).id
    await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.01, minPointsRedeem: 100 } })
  })

  beforeEach(() => jest.clearAllMocks())

  // Limpieza acotada al negocio: sin venueId no se borra nada.
  afterAll(async () => {
    if (!venueId) return
    const where = { venueId }
    await prisma.permissionOverride.deleteMany({ where: { venueId: { in: [venueId, OTRA_SUCURSAL] } } })
    await prisma.posSyncIntent.deleteMany({ where })
    await prisma.activityLog.deleteMany({ where })
    await prisma.payment.deleteMany({ where })
    await prisma.kdsOrder.deleteMany({ where })
    await prisma.order.deleteMany({ where })
    await prisma.table.deleteMany({ where })
    await prisma.stampReward.deleteMany({ where })
    await prisma.stampCard.deleteMany({ where })
    await prisma.loyaltyTransaction.deleteMany({ where: { customer: where } })
    await prisma.customer.deleteMany({ where })
    await prisma.loyaltyConfig.deleteMany({ where })
    await prisma.serviceCharge.deleteMany({ where })
    await prisma.product.deleteMany({ where })
    await prisma.menuCategory.deleteMany({ where })
    await prisma.shift.deleteMany({ where })
    await prisma.staffVenue.deleteMany({ where })
    await prisma.permissionSet.deleteMany({ where })
    await prisma.venueSettings.deleteMany({ where })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId } })
    if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
  })

  /** Una cuenta abierta de $500 ($100 + $100 + $300), o con los renglones que se le pidan. */
  const cuenta = async (renglones?: Array<{ productId?: string; price: number }>) => {
    const items = renglones ?? [
      { productId: producto100, price: 100 },
      { productId: otro100, price: 100 },
      { productId: producto300, price: 300 },
    ]
    const total = items.reduce((suma, i) => suma + Math.round(i.price * 100), 0) / 100
    const o = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `P4E5-${randomUUID().slice(0, 8)}`,
        type: 'DINE_IN',
        source: 'TPV',
        subtotal: total,
        taxAmount: 0,
        total,
        remainingBalance: total,
        createdById: mesero.staffId,
        servedById: mesero.staffId,
        items: {
          create: items.map(i => ({
            productId: i.productId,
            productName: 'Producto',
            quantity: 1,
            unitPrice: i.price,
            taxAmount: 0,
            total: i.price,
          })),
        },
      },
      select: { id: true },
    })
    return o.id
  }
  /** Lo que enseña la caja: la versión y el total en centavos. */
  const vista = async (orderId: string) => {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true, total: true } })
    return { version: o.version, centavos: o.total.mul(100).toNumber() }
  }
  /** Todo el dinero de la cuenta, para comprobar que nada cambió. */
  const foto = async (orderId: string) =>
    JSON.stringify(
      await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        include: {
          items: { orderBy: { id: 'asc' } },
          orderDiscounts: { orderBy: { id: 'asc' } },
          serviceCharges: { orderBy: { id: 'asc' } },
        },
      }),
    )
  const renglones = (orderId: string) =>
    prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true, productId: true, isCortesia: true } })
  const renglonDe = async (orderId: string, productId: string) => (await renglones(orderId)).find(r => r.productId === productId)!.id

  /** Un PIN que el gerente ya tecleó para `pidio` (por default el mesero), atado a `llave`. */
  const pin = async (llave: string | null, otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {}) => {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId,
        token,
        permission: 'orders:comp',
        authorizedById: gerente.sv,
        requestedById: mesero.sv,
        operationKey: llave,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        ...otro,
      },
    })
    return token
  }
  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })

  type Accion =
    | 'ORDER_COMPED'
    | 'ORDER_SERVICE_CHARGE_APPLIED'
    | 'PERMISSION_OVERRIDE_USED'
    | 'PERMISSION_DENIED'
    | 'CAPTURED_PAYMENT_ON_FOREIGN_TABLE'
  const PIN_USADO: Accion = 'PERMISSION_OVERRIDE_USED'
  const bitacoras = (orderId: string, action: Accion = 'ORDER_COMPED') =>
    prisma.activityLog.findMany({
      where: { venueId, entityId: orderId, action },
      select: { staffId: true, entity: true, data: true },
    })
  /** Las que salieron por `logAction` (después del commit, lo de hoy). */
  const bitacorasDeHoy = (orderId: string, action: Accion = 'ORDER_COMPED') =>
    jest
      .mocked(logAction)
      .mock.calls.map(([p]) => p)
      .filter(p => p.action === action && p.entityId === orderId)

  /** La base rechaza la bitácora `action` de este negocio mientras corre `mientras` (el disparador de `mermaConPin.integration.test.ts`). */
  const conLaBitacoraRota = async (action: Accion, mientras: () => Promise<void>) => {
    const sufijo = randomUUID().replace(/-/g, '')
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION "mesas_pin_${sufijo}"() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.action = '${action}' AND NEW."venueId" = '${venueId}' THEN
          RAISE EXCEPTION 'bitacora-rollback-probe';
        END IF;
        RETURN NEW;
      END
      $body$
    `)
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER "mesas_pin_trigger_${sufijo}" BEFORE INSERT ON "ActivityLog" FOR EACH ROW EXECUTE FUNCTION "mesas_pin_${sufijo}"()`,
    )
    try {
      await mientras()
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "mesas_pin_trigger_${sufijo}" ON "ActivityLog"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "mesas_pin_${sufijo}"()`)
    }
  }
  /** Lo que devuelva `envio` cuando la cuenta la tiene otra transacción y, mientras espera, pasa `enMedio`. */
  const conLaCuentaTomada = async (orderId: string, envio: () => Promise<request.Response>, enMedio: () => Promise<unknown>) => {
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const cuentaTomada = enEspera(prisma.$transaction(tx => tx.$queryRaw`SELECT 1 FROM "Order" WHERE id = ${orderId} FOR UPDATE`))
      const pid = await aTiempo(aparcada.pid, 20_000, 'no se pudo tomar la cuenta')
      const enviado = enEspera(envio())
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Order"/ })).not.toBeNull()
      await enMedio()
      aparcada.soltar()
      await cuentaTomada
      return await enviado
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  }

  const nuevaMesa = async () =>
    (
      await prisma.table.create({
        data: { venueId, number: randomUUID().slice(0, 8), capacity: 4, qrCode: randomUUID() },
        select: { id: true },
      })
    ).id

  // La cola del POS.
  const CAJA = `caja-${RUN}`
  let seq = 0
  const intento = (type: string, payload: Record<string, unknown>) => ({
    id: randomUUID(),
    seq: ++seq,
    type,
    createdAtLocal: Date.now(),
    payload,
  })
  const subir = (staffId: string, intents: object[]) =>
    request(pos).post(`/m/venues/${venueId}/sync/intents`).set('x-test-staff', staffId).send({ deviceId: CAJA, intents })
  const reserva = (id: string) => prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: id } } })

  describe('«Cortesía en la cuenta»', () => {
    const llaveDe = (orderId: string, version: unknown, centavos: unknown) => `cuenta:cortesia:${orderId}:${version}:${centavos}`
    const regalar = (orderId: string, staffId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      request(pos)
        .post(`/m/venues/${venueId}/orders/${orderId}/comp`)
        .set('x-test-staff', staffId)
        .set(headers)
        .send({ reason: MOTIVO, ...body })

    /** El mesero ve la cuenta, pide el PIN y el gerente lo teclea: lo que el POS manda después. */
    const pedirPin = async (orderId: string, otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {}) => {
      const { version, centavos } = await vista(orderId)
      const autorizacion = await pin(llaveDe(orderId, version, centavos), otro)
      return { autorizacion, version, hastaCentavos: centavos }
    }
    /** 403 con su texto: la cuenta quedó igual que antes de pedirla, sin bitácora, y el PIN sigue libre. */
    const rechazada = async (orderId: string, staffId: string, body: { autorizacion: string } & Record<string, unknown>, error: object) => {
      const antes = await foto(orderId)
      const r = await regalar(orderId, staffId, body)
      expect([r.status, r.body]).toEqual([403, error])
      expect(await foto(orderId)).toBe(antes)
      expect(await delPin(body.autorizacion)).toEqual(SIN_GASTAR)
      expect(await bitacoras(orderId)).toHaveLength(0)
      expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()
    }

    it('con PIN: todo de cortesía, PIN gastado, UNA fila ORDER_COMPED con autorizadoPor', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id)

      const r = await regalar(id, mesero.staffId, pedido)
      expect(r.status).toBe(200)
      // Los mismos campos de hoy, ni uno más.
      expect(r.body).toEqual({
        success: true,
        data: {
          itemsComped: 3,
          compedAmount: 500,
          reason: MOTIVO,
          subtotal: 0,
          discountAmount: 0,
          serviceChargeAmount: 0,
          total: 0,
          version: pedido.version + 1,
        },
      })
      expect((await renglones(id)).every(x => x.isCortesia)).toBe(true)
      expect(await delPin(pedido.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llaveDe(id, pedido.version, 50000) })
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id } })
      expect(await bitacoras(id)).toEqual([
        {
          staffId: mesero.staffId,
          entity: 'Order',
          data: { reason: MOTIVO, items: 3, amount: 500, orderNumber, autorizadoPor: gerente.sv },
        },
      ])
      expect(bitacorasDeHoy(id)).toHaveLength(0)
      expect(avisarQueCambioLaCuenta).toHaveBeenCalledTimes(1)
    })

    describe('otra caja cambió la cuenta después de que la vio el gerente: 403, ningún renglón cambió y el PIN sigue libre', () => {
      const caja = () => gerente.staffId
      const casos: Array<[string, (id: string) => Promise<unknown>, number]> = [
        [
          'agrega una ronda',
          async id => ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 1 }], (await vista(id)).version, true),
          60000,
        ],
        [
          'sube de 1 a 2 un producto visto y quita otro por el mismo total (Codex r2 #1)',
          async id => {
            await ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 2 }], (await vista(id)).version)
            await ordenesTpv.removeOrderItem(venueId, id, await renglonDe(id, otro100), (await vista(id)).version)
          },
          50000,
        ],
        [
          'separa un producto de $100 y junta otro de $100 (Codex r1 #2)',
          async id => {
            await splitOrderItems(venueId, id, [await renglonDe(id, producto100)], caja())
            await mergeOrders(venueId, id, await cuenta([{ productId: producto100, price: 100 }]), caja())
          },
          50000,
        ],
        [
          'pone y quita un descuento desde el POS',
          async id => {
            const d = await applyOrderDiscount(
              venueId,
              id,
              { type: 'FIXED_AMOUNT', value: 50, name: 'Descuento', llave: randomUUID() },
              caja(),
              true,
              {},
            )
            await removeOrderDiscount(venueId, id, d.orderDiscountId!, caja())
          },
          50000,
        ],
        ['pone un cobro por servicio', id => applyServiceCharge(venueId, id, cargo10, caja()), 55000],
        [
          'cambia los comensales y eso mete un cargo automático',
          async id => {
            const regla = await prisma.serviceCharge.create({
              // hz:bbceb700:D9: sólo toca la cuenta una regla de antes de que la abrieran.
              data: { venueId, name: 'Grupo', type: 'PERCENTAGE', value: 15, autoApplyMinCovers: 6, updatedAt: new Date(0) },
            })
            try {
              await updateOrderDetails(venueId, id, { covers: 8 })
            } finally {
              await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
            }
          },
          57500,
        ],
      ]
      it.each(casos)('%s', async (_que, otraCaja, quedaEn) => {
        const id = await cuenta()
        const pedido = await pedirPin(id)
        await otraCaja(id)
        const ahora = await vista(id)
        // El cambio sí pasó y dejó la cuenta en lo esperado: en tres de los seis casos el total es el MISMO que vio el gerente.
        expect(ahora.version).toBeGreaterThan(pedido.version)
        expect(ahora.centavos).toBe(quedaEn)
        jest.clearAllMocks()

        await rechazada(id, mesero.staffId, pedido, CAMBIO)
      })
    })

    /** Un descuento a mano de $50 puesto en la TPV, que no sube la versión de la cuenta. */
    const descuentoEnLaTpv = async (id: string) => {
      const r = await descuentosTpv.applyManualDiscount(venueId, id, 'FIXED_AMOUNT', 50, 'Cliente frecuente', gerente.sv)
      expect(r).toMatchObject({ success: true, amount: 50 })
    }
    const quitarDescuentoEnLaTpv = async (id: string) => {
      const { id: fila } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: id }, select: { id: true } })
      expect(await descuentosTpv.removeDiscount(venueId, id, fila, gerente.staffId)).toMatchObject({ success: true })
    }

    it('la TPV quita un descuento de $50 después del PIN: se regalarían $500 con llave de $450, 403 por importe y nada cambia', async () => {
      const id = await cuenta()
      await descuentoEnLaTpv(id)
      const pedido = await pedirPin(id)
      expect(pedido.hastaCentavos).toBe(45000)
      await quitarDescuentoEnLaTpv(id)
      // La versión no lo dice: sólo el importe.
      expect(await vista(id)).toEqual({ version: pedido.version, centavos: 50000 })

      await rechazada(id, mesero.staffId, pedido, CAMBIO)
    })

    it.each<[string, (id: string) => Promise<unknown>]>([
      [
        'la TPV cambia un descuento por otro igual',
        async id => {
          await quitarDescuentoEnLaTpv(id)
          await descuentoEnLaTpv(id)
        },
      ],
      ['en la TPV cambian sólo los comensales', id => ordenesTpv.updateGuestInfo(venueId, id, { covers: 4 })],
      ['en el POS cambian sólo los comensales', id => updateOrderDetails(venueId, id, { covers: 4 })],
    ])('%s: la cortesía sale (decisión 2; Codex r3 #1)', async (_que, otraCaja) => {
      const id = await cuenta()
      await descuentoEnLaTpv(id)
      const pedido = await pedirPin(id)
      await otraCaja(id)

      const r = await regalar(id, mesero.staffId, pedido)
      expect([r.status, r.body.data?.total]).toEqual([200, 0])
      expect((await renglones(id)).every(x => x.isCortesia)).toBe(true)
      expect((await delPin(pedido.autorizacion)).consumedAt).toBeInstanceOf(Date)
    })

    it('lo que se agrega después de la cortesía se cobra', async () => {
      const id = await cuenta()
      const r = await regalar(id, mesero.staffId, await pedirPin(id))
      await ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 1 }], r.body.data.version, true)

      expect((await vista(id)).centavos).toBe(10000)
      expect((await renglones(id)).map(x => x.isCortesia).sort()).toEqual([false, true, true, true])
    })

    it('con 10 % de toda la cuenta y con un cobro por servicio de 10 %, los pesos cuadran al centavo', async () => {
      // $33.33 + $7.77 = $41.10 · 10 % = −$4.11 · servicio 10 % de $36.99 = $3.70 ⇒ $40.69.
      const id = await cuenta([{ price: 33.33 }, { price: 7.77 }])
      await applyOrderDiscount(
        venueId,
        id,
        { type: 'PERCENTAGE', value: 10, name: 'Descuento', llave: randomUUID() },
        gerente.staffId,
        true,
        {},
      )
      await applyServiceCharge(venueId, id, cargo10, gerente.staffId)
      const { version, centavos } = await vista(id)
      expect(centavos).toBe(4069)
      jest.clearAllMocks()

      // Un centavo menos que lo que se regala no alcanza.
      const corto = await pin(llaveDe(id, version, 4068))
      await rechazada(id, mesero.staffId, { autorizacion: corto, version, hastaCentavos: 4068 }, CAMBIO)

      const justo = await pin(llaveDe(id, version, 4069))
      const r = await regalar(id, mesero.staffId, { autorizacion: justo, version, hastaCentavos: 4069 })
      expect(r.status).toBe(200)
      expect(r.body.data).toMatchObject({
        itemsComped: 2,
        // Al centavo: hoy la respuesta suma los renglones en `Number` y manda 41.099999999999994.
        compedAmount: expect.closeTo(41.1, 2),
        subtotal: 0,
        discountAmount: 0,
        serviceChargeAmount: 0,
        total: 0,
      })
      expect(await vista(id)).toEqual({ version: version + 1, centavos: 0 })
    })

    // Al regalar, el descuento de ese producto sale de la cuenta y lo que costó vuelve a la clienta ANTES de revisar el importe: todo en
    // la misma transacción.
    describe('un producto ya traía un premio o puntos de la clienta', () => {
      const clienta = async (orderId: string) => {
        const { id } = await prisma.customer.create({ data: { venueId, firstName: 'Clienta', loyaltyPoints: 1500 } })
        await prisma.order.update({ where: { id: orderId }, data: { customerId: id } })
        return id
      }
      /** Su saldo, sus movimientos de puntos y sus premios. */
      const loSuyo = async (customerId: string) => ({
        puntos: (await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).loyaltyPoints,
        movimientos: await prisma.loyaltyTransaction.findMany({
          where: { customerId },
          orderBy: { id: 'asc' },
          select: { type: true, points: true },
        }),
        premios: await prisma.stampReward.findMany({
          where: { customerId },
          select: { status: true, redeemedAt: true, orderDiscountId: true },
        }),
      })
      const premioDeSellos = async (orderId: string, customerId: string) => {
        const cartilla = await prisma.stampCard.create({
          data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
        })
        const premio = await prisma.stampReward.create({
          data: { stampCardId: cartilla.id, customerId, venueId, rewardType: 'FREE_PRODUCT', rewardLabel: 'Producto gratis' },
        })
        await redeemStampReward(venueId, orderId, premio.id, { origen: { tipo: 'PANEL' }, staffId: gerente.staffId })
        return { regresa: { pointsRefunded: 0, stampRewardReturned: premio.id } }
      }
      /**
       * 1,000 puntos por $10, con la fila puesta en UN producto (el molde de `cortesiaPendiente.mobile`): el canje de hoy es de toda la
       * cuenta, y la cortesía todavía no lo regresa (deuda ya anotada, hz:a3cf9914:D13).
       */
      const puntos = async (orderId: string, customerId: string) => {
        await redeemPointsToOrder(venueId, orderId, customerId, 1000, gerente.staffId)
        const renglon = await renglonDe(orderId, producto100)
        const { id } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId }, select: { id: true } })
        await prisma.orderDiscount.update({
          where: { id },
          data: {
            appliedToItemIds: [renglon],
            reparto: comoJson(nuevoRepartoDirigido(10, { [renglon]: 100 }, { espejo: false })),
          },
        })
        return { regresa: { pointsRefunded: 1000, stampRewardReturned: null } }
      }

      it.each<[string, typeof puntos | typeof premioDeSellos, { total: number; antes: object; despues: object }]>([
        [
          'un premio de sellos',
          premioDeSellos,
          {
            total: 20000, // cubre el de $300
            antes: { puntos: 1500, movimientos: [], premios: [expect.objectContaining({ status: 'REDEEMED' })] },
            despues: { puntos: 1500, movimientos: [], premios: [{ status: 'PENDING', redeemedAt: null, orderDiscountId: null }] },
          },
        ],
        [
          'puntos canjeados',
          puntos,
          {
            total: 49000,
            antes: { puntos: 500, movimientos: [{ type: 'REDEEM', points: -1000 }], premios: [] },
            despues: {
              puntos: 1500,
              movimientos: [
                { type: 'REDEEM', points: -1000 },
                { type: 'ADJUST', points: 1000 },
              ],
              premios: [],
            },
          },
        ],
      ])('%s: con un centavo menos nada se mueve; con el importe justo regresan UNA vez', async (_que, poner, espera) => {
        const id = await cuenta()
        const suya = await clienta(id)
        const { regresa } = await poner(id, suya)
        const { version, centavos } = await vista(id)
        expect(centavos).toBe(espera.total)
        const [fila] = await prisma.orderDiscount.findMany({ where: { orderId: id }, select: { id: true, name: true } })
        const antes = await loSuyo(suya)
        expect(antes).toEqual(espera.antes)
        jest.clearAllMocks()

        const corto = await pin(llaveDe(id, version, centavos - 1))
        await rechazada(id, mesero.staffId, { autorizacion: corto, version, hastaCentavos: centavos - 1 }, CAMBIO)
        expect(await loSuyo(suya)).toEqual(antes)

        const pedido = await pedirPin(id)
        const r = await regalar(id, mesero.staffId, pedido)
        expect([r.status, r.body.data]).toEqual([200, expect.objectContaining({ itemsComped: 3, discountAmount: 0, total: 0 })])
        expect(await prisma.orderDiscount.count({ where: { orderId: id } })).toBe(0)
        expect(await loSuyo(suya)).toEqual(espera.despues)
        expect(await bitacoras(id)).toEqual([
          expect.objectContaining({
            data: expect.objectContaining({ descuentosRetirados: [{ ...fila, ...regresa }], autorizadoPor: gerente.sv }),
          }),
        ])

        // La misma petición otra vez (se perdió la respuesta) no los regresa dos veces.
        expect((await regalar(id, mesero.staffId, pedido)).status).toBe(200)
        expect(await loSuyo(suya)).toEqual(espera.despues)
        expect(await bitacoras(id)).toHaveLength(1)
      })
    })

    it('el total subió sin subir la versión (escrito directo en la base): 403 por importe y nada cambia', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id)
      await prisma.orderItem.create({
        data: { orderId: id, productId: producto100, productName: 'Producto', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 },
      })
      await prisma.order.update({ where: { id }, data: { subtotal: 600, total: 600, remainingBalance: 600 } })
      expect((await vista(id)).version).toBe(pedido.version)

      await rechazada(id, mesero.staffId, pedido, CAMBIO)
    })

    it('le dan el permiso después del PIN y otra caja cambia la cuenta: 403 igual (Codex r2 #4)', async () => {
      const quien = await persona('WAITER')
      const id = await cuenta()
      const pedido = await pedirPin(id, { requestedById: quien.sv })
      await prisma.staffVenue.update({ where: { id: quien.sv }, data: { permissionSetId: regalaSetId } })
      await ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 1 }], pedido.version, true)
      jest.clearAllMocks()

      await rechazada(id, quien.staffId, pedido, CAMBIO)

      // Y por importe, igual: la versión que ve ahora, con los centavos de antes.
      const { version } = await vista(id)
      await rechazada(id, quien.staffId, { ...pedido, version }, CAMBIO)
    })

    it('con el permiso y la cuenta igual: 200, el PIN sin gastar y UNA fila sin autorizadoPor', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id, { requestedById: gerente.sv })

      const r = await regalar(id, gerente.staffId, pedido)
      expect([r.status, r.body.data?.itemsComped]).toEqual([200, 3])
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id } })
      expect(await bitacoras(id)).toEqual([
        { staffId: gerente.staffId, entity: 'Order', data: { reason: MOTIVO, items: 3, amount: 500, orderNumber } },
      ])
      expect(bitacorasDeHoy(id)).toHaveLength(0)

      // El PIN no se gastó, así que la repetida no se reconoce: contesta que la cuenta cambió y nunca regala dos veces.
      const otraVez = await regalar(id, gerente.staffId, pedido)
      expect([otraVez.status, otraVez.body]).toEqual([403, CAMBIO])
      expect(await bitacoras(id)).toHaveLength(1)
    })

    const REPETIDA = { itemsComped: 0, compedAmount: 0, reason: MOTIVO }

    it('la misma petición dos veces, en serie y a la vez: una cortesía y dos 200', async () => {
      // En serie: la respuesta se perdió y el POS la vuelve a mandar. Mientras, otra caja agregó $100: la repetida trae los totales de hoy.
      const enSerie = await cuenta()
      const pedido = await pedirPin(enSerie)
      expect((await regalar(enSerie, mesero.staffId, pedido)).body.data?.itemsComped).toBe(3)
      await ordenesTpv.addItemsToOrder(venueId, enSerie, [{ productId: producto100, quantity: 1 }], (await vista(enSerie)).version, true)
      const antes = await foto(enSerie)
      jest.clearAllMocks()
      const repetida = await regalar(enSerie, mesero.staffId, pedido)
      expect([repetida.status, repetida.body]).toEqual([
        200,
        {
          success: true,
          data: {
            ...REPETIDA,
            subtotal: 100,
            discountAmount: 0,
            serviceChargeAmount: 0,
            total: 100,
            version: (await vista(enSerie)).version,
          },
        },
      ])
      expect(await foto(enSerie)).toBe(antes)
      expect(await bitacoras(enSerie)).toHaveLength(1)
      expect(bitacorasDeHoy(enSerie)).toHaveLength(0)
      expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()

      // A la vez: la primera tiene todo escrito y sin confirmar; la segunda pasa la revisión del PIN (sigue libre) y espera la cuenta.
      const aLaVez = await cuenta()
      const otro = await pedirPin(aLaVez)
      // Una petición de supertest sale hasta que alguien la escucha (`then`).
      const enviar = () => enEspera(regalar(aLaVez, mesero.staffId, otro).then(r => r))
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      try {
        const primera = enviar()
        const pid = await aTiempo(aparcada.pid, 20_000, 'la primera petición no llegó a regalar')
        const segunda = enviar()
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Order"/ })).not.toBeNull()
        aparcada.soltar()
        const [a, b] = await Promise.all([primera, segunda])
        expect([a.status, b.status]).toEqual([200, 200])
        expect(a.body.data).toMatchObject({ itemsComped: 3, compedAmount: 500, total: 0 })
        expect(b.body.data).toEqual({ ...a.body.data, ...REPETIDA })
      } finally {
        aparcada.soltar()
        aparcada.restaurar()
      }
      expect(await bitacoras(aLaVez)).toHaveLength(1)
      expect((await vista(aLaVez)).version).toBe(otro.version + 1)
    })

    it('repetida después de cerrar la cuenta en $0: 200', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id)
      expect((await regalar(id, mesero.staffId, pedido)).status).toBe(200)
      await payCashOrder(venueId, id, { amount: 0, tip: 0, staffId: gerente.staffId, idempotencyKey: randomUUID() })
      expect(await prisma.order.findUniqueOrThrow({ where: { id }, select: { paymentStatus: true } })).toEqual({ paymentStatus: 'PAID' })

      const r = await regalar(id, mesero.staffId, pedido)
      expect([r.status, r.body.data]).toEqual([200, expect.objectContaining({ ...REPETIDA, total: 0 })])
      expect(await bitacoras(id)).toHaveLength(1)
    })

    it.each<
      [string, (id: string, otra: string, v: number) => { llave?: string; enviado?: Record<string, unknown>; quien?: () => Persona }]
    >([
      ['en otra cuenta', (_id, otra, v) => ({ llave: llaveDe(otra, v, 50000) })],
      ['con otra versión', (_id, _otra, v) => ({ enviado: { version: v + 1 } })],
      ['con otros centavos', () => ({ enviado: { hastaCentavos: 60000 } })],
      ['de otra persona', () => ({ quien: () => otroMesero })],
    ])('el mismo PIN %s: 403', async (_que, caso) => {
      const id = await cuenta()
      const { version } = await vista(id)
      const { llave, enviado, quien } = caso(id, await cuenta(), version)
      const autorizacion = await pin(llave ?? llaveDe(id, version, 50000))
      const { staffId } = quien?.() ?? mesero

      await rechazada(id, staffId, { autorizacion, version, hastaCentavos: 50000, ...enviado }, NO_SIRVE)
    })

    it.each<[string, Record<string, unknown>]>([
      ['sin versión', { version: undefined }],
      ['sin centavos', { hastaCentavos: undefined }],
      ['la versión como texto', { version: '1' }],
      ['centavos con fracción', { hastaCentavos: 50000.5 }],
      ['centavos negativos', { hastaCentavos: -1 }],
      ['centavos nulos', { hastaCentavos: null }],
      ['centavos de 11 cifras', { hastaCentavos: 10_000_000_000 }],
    ])('versión u importe que no son enteros ≥ 0 (%s): 403, también con el permiso', async (_que, mala) => {
      const id = await cuenta()
      for (const quien of [mesero, gerente]) {
        const pedido = await pedirPin(id, { requestedById: quien.sv })
        await rechazada(id, quien.staffId, { ...pedido, ...mala }, NO_SIRVE)
      }
    })

    describe('apagan «PIN de gerente», vence o el gerente pierde el permiso antes de aplicar: 403 y nada cambia', () => {
      it('apagan «PIN de gerente»', async () => {
        const id = await cuenta()
        const pedido = await pedirPin(id)
        await prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled: false } })
        try {
          await rechazada(id, mesero.staffId, pedido, NO_SIRVE)
        } finally {
          await prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled: true } })
        }
      })

      it('vence', async () => {
        const id = await cuenta()
        await rechazada(id, mesero.staffId, await pedirPin(id, { expiresAt: new Date(Date.now() - 1000) }), NO_SIRVE)
      })

      it('el gerente pierde el permiso', async () => {
        const suyo = await persona('MANAGER')
        const id = await cuenta()
        const pedido = await pedirPin(id, { authorizedById: suyo.sv })
        await prisma.staffVenue.update({ where: { id: suyo.sv }, data: { role: 'WAITER' } })
        await rechazada(id, mesero.staffId, pedido, GERENTE_YA_NO)
      })

      // El PIN pasó el candado de la ruta y ya no sirve al gastarlo: la cortesía ya escrita se revierte.
      it('dan de baja al gerente con la cortesía ya en curso', async () => {
        const suyo = await persona('MANAGER')
        const id = await cuenta()
        const pedido = await pedirPin(id, { authorizedById: suyo.sv })
        const antes = await foto(id)

        const r = await conLaCuentaTomada(
          id,
          () => regalar(id, mesero.staffId, pedido).then(x => x),
          () => prisma.staffVenue.update({ where: { id: suyo.sv }, data: { active: false } }),
        )
        expect([r.status, r.body]).toEqual([403, GERENTE_YA_NO])
        expect(await foto(id)).toBe(antes)
        expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
      })
    })

    it('si la bitácora falla después de gastar: ni cortesía ni PIN gastado', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id)
      const antes = await foto(id)
      await conLaBitacoraRota('ORDER_COMPED', async () => {
        const r = await regalar(id, mesero.staffId, pedido)
        expect(r.status).toBe(500)
        expect(r.body.error).toContain('bitacora-rollback-probe')
      })
      expect(await foto(id)).toBe(antes)
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)

      // Ese mismo PIN regala en el siguiente intento.
      expect((await regalar(id, mesero.staffId, pedido)).body.data?.itemsComped).toBe(3)
    })

    it('httpOperation con autorizacion: 400 AUTORIZACION_CON_OPERACION', async () => {
      const id = await cuenta()
      const pedido = await pedirPin(id)
      const antes = await foto(id)

      const r = await regalar(id, mesero.staffId, { ...pedido, httpOperation: { version: 1, id: randomUUID(), deviceId: randomUUID() } })
      expect([r.status, r.body]).toEqual([
        400,
        {
          code: 'AUTORIZACION_CON_OPERACION',
          error: 'La autorización del gerente no viaja con una operación guardada. Vuelve a dar la cortesía.',
        },
      ])
      expect(await foto(id)).toBe(antes)
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
    })

    it('`autorizacion` que no es uuid: 400 «Autorización inválida» y nada cambia', async () => {
      const id = await cuenta()
      const antes = await foto(id)
      const r = await regalar(id, mesero.staffId, { autorizacion: 'x', version: 1, hastaCentavos: 50000 })
      expect([r.status, r.body.error]).toEqual([400, 'Autorización inválida'])
      expect(await foto(id)).toBe(antes)
    })

    describe('sin autorizacion: con permiso y con el PIN suelto, como hoy', () => {
      it.each<[string, () => Persona, boolean, Record<string, unknown>]>([
        ['con permiso', () => gerente, false, {}],
        // Kotlin manda los nulos explícitos: `null` es no mandarla.
        ['con permiso y los campos en null', () => gerente, false, { autorizacion: null, version: null, hastaCentavos: null }],
        ['con el PIN suelto', () => mesero, true, {}],
      ])('%s: cubre TODO, también lo que se agregó en medio', async (_que, quien, conPinSuelto, body) => {
        const id = await cuenta()
        const suelto = conPinSuelto ? await pin(null) : undefined
        await ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 1 }], (await vista(id)).version, true)
        jest.clearAllMocks()

        const { staffId } = quien()
        const r = await regalar(id, staffId, body, suelto ? { 'x-permission-override': suelto } : {})
        expect([r.status, r.body.data]).toEqual([200, expect.objectContaining({ itemsComped: 4, compedAmount: 600, total: 0 })])
        expect((await renglones(id)).every(x => x.isCortesia)).toBe(true)
        if (suelto) expect((await delPin(suelto)).consumedAt).toBeInstanceOf(Date)
        // La bitácora de hoy: una, por fuera de la transacción y sin quién autorizó.
        expect(await bitacoras(id)).toHaveLength(0)
        const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id } })
        expect(bitacorasDeHoy(id)).toEqual([
          {
            action: 'ORDER_COMPED',
            entity: 'Order',
            entityId: id,
            staffId,
            venueId,
            data: { reason: MOTIVO, items: 4, amount: 600, orderNumber },
          },
        ])
        expect(avisarQueCambioLaCuenta).toHaveBeenCalledTimes(1)
      })

      it('sin permiso y sin PIN: el 403 de hoy, con `overridable: true`', async () => {
        const id = await cuenta()
        const r = await regalar(id, mesero.staffId, {})
        expect([r.status, r.body.overridable]).toEqual([403, true])
        expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
        expect((await renglones(id)).some(x => x.isCortesia)).toBe(false)
      })
    })
  })

  describe('«Cobro por servicio»', () => {
    const PUESTO = 'ORDER_SERVICE_CHARGE_APPLIED'
    const YA_PUESTO = 'Ese cobro ya está aplicado a la cuenta'
    const llaveDe = (orderId: string, cargoId: string, centavos: unknown) => `cuenta:cargo:${orderId}:${cargoId}:${centavos}`
    /** $100 + $50 + $300: el 10 % son $45. */
    const cuentaDe450 = () =>
      cuenta([
        { productId: producto100, price: 100 },
        { productId: otro100, price: 50 },
        { productId: producto300, price: 300 },
      ])
    const enCatalogo = async (type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number) =>
      prisma.serviceCharge.create({
        data: { venueId, name: `Cargo ${randomUUID().slice(0, 8)}`, type, value },
        select: { id: true, name: true },
      })
    const cambiar = (id: string, data: Prisma.ServiceChargeUpdateInput) => prisma.serviceCharge.update({ where: { id }, data })

    const poner = (orderId: string, staffId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      request(pos).post(`/m/venues/${venueId}/orders/${orderId}/service-charges`).set('x-test-staff', staffId).set(headers).send(body)
    /** El gerente ve «Poner «Cargo» a la cuenta: $X» y teclea su PIN: lo que el POS manda después. */
    const pedirPin = async (
      orderId: string,
      serviceChargeId: string,
      hastaCentavos: number,
      otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {},
    ) => ({
      autorizacion: await pin(llaveDe(orderId, serviceChargeId, hastaCentavos), {
        permission: 'orders:update',
        requestedById: limitado.sv,
        ...otro,
      }),
      serviceChargeId,
      hastaCentavos,
    })
    const puestos = (orderId: string) =>
      prisma.orderServiceCharge.findMany({
        where: { orderId },
        select: { id: true, serviceChargeId: true, amount: true, isAutomatic: true },
      })
    /** No se puso: su código y su texto, la cuenta como estaba, nadie avisado, sin bitácora y el PIN libre. */
    const rechazado = async (
      orderId: string,
      staffId: string,
      body: { autorizacion: string } & Record<string, unknown>,
      error: unknown[],
    ) => {
      const antes = await foto(orderId)
      const yaHabia = await bitacoras(orderId, PUESTO)
      jest.clearAllMocks()
      const r = await poner(orderId, staffId, body)
      expect([r.status, r.body]).toEqual(error)
      expect(await foto(orderId)).toBe(antes)
      expect(await delPin(body.autorizacion)).toEqual(SIN_GASTAR)
      expect(await bitacoras(orderId, PUESTO)).toEqual(yaHabia)
      expect(bitacorasDeHoy(orderId, PUESTO)).toHaveLength(0)
      expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()
    }
    const agregarRonda = async (id: string) =>
      ordenesTpv.addItemsToOrder(venueId, id, [{ productId: producto100, quantity: 1 }], (await vista(id)).version, true)

    it.each<[string, 'PERCENTAGE' | 'FIXED_AMOUNT', number, number]>([
      ['en %', 'PERCENTAGE', 10, 4500],
      ['en pesos', 'FIXED_AMOUNT', 150, 15000],
    ])('con PIN: un cobro, PIN gastado, bitácora con autorizadoPor (%s)', async (_que, tipo, valor, centavos) => {
      const id = await cuentaDe450()
      const cargo = await enCatalogo(tipo, valor)
      const { version } = await vista(id)
      const pedido = await pedirPin(id, cargo.id, centavos)

      const r = await poner(id, limitado.staffId, pedido)
      // Los mismos campos de hoy, ni uno más.
      expect([r.status, r.body]).toEqual([
        200,
        {
          success: true,
          data: {
            subtotal: 450,
            discountAmount: 0,
            serviceChargeAmount: centavos / 100,
            total: 450 + centavos / 100,
            version: version + 1,
          },
        },
      ])
      expect((await puestos(id)).map(p => [p.serviceChargeId, p.amount.toNumber(), p.isAutomatic])).toEqual([
        [cargo.id, centavos / 100, false],
      ])
      expect(await delPin(pedido.autorizacion)).toEqual({ consumedAt: expect.any(Date), consumedRoute: llaveDe(id, cargo.id, centavos) })
      expect(await bitacoras(id, PUESTO)).toEqual([
        {
          staffId: limitado.staffId,
          entity: 'Order',
          data: { serviceChargeId: cargo.id, name: cargo.name, amount: centavos / 100, autorizadoPor: gerente.sv },
        },
      ])
      expect(bitacorasDeHoy(id, PUESTO)).toHaveLength(0)
      expect(avisarQueCambioLaCuenta).toHaveBeenCalledTimes(1)
    })

    it('entra una ronda de $100 después del PIN: 10 % sería $55 con llave de $45 → 403 y nada se pone (Codex r1 #1)', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      await agregarRonda(id)
      expect((await vista(id)).centavos).toBe(55000)

      await rechazado(id, limitado.staffId, pedido, [403, CAMBIO])
    })

    it('le dan el permiso después del PIN y entra la ronda: 403 igual (Codex r2 #4)', async () => {
      const quien = await persona('WAITER', soloVeSetId)
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500, { requestedById: quien.sv })
      await prisma.staffVenue.update({ where: { id: quien.sv }, data: { permissionSetId: regalaSetId } })
      await agregarRonda(id)

      await rechazado(id, quien.staffId, pedido, [403, CAMBIO])
    })

    it('el dueño lo sube de 10 a 15 %: 403', async () => {
      const id = await cuentaDe450()
      const cargo = await enCatalogo('PERCENTAGE', 10)
      const pedido = await pedirPin(id, cargo.id, 4500)
      await cambiar(cargo.id, { value: 15 })

      await rechazado(id, limitado.staffId, pedido, [403, CAMBIO])
    })

    it('lo baja a 5 %: se pone el 5 %', async () => {
      const id = await cuentaDe450()
      const cargo = await enCatalogo('PERCENTAGE', 10)
      const pedido = await pedirPin(id, cargo.id, 4500)
      await cambiar(cargo.id, { value: 5 })

      const r = await poner(id, limitado.staffId, pedido)
      expect([r.status, r.body.data?.serviceChargeAmount, r.body.data?.total]).toEqual([200, 22.5, 472.5])
      expect((await bitacoras(id, PUESTO)).map(b => b.data)).toEqual([expect.objectContaining({ amount: 22.5, autorizadoPor: gerente.sv })])
      expect((await delPin(pedido.autorizacion)).consumedAt).toBeInstanceOf(Date)
    })

    it('la cuenta cambió de versión y el importe es el mismo: se pone (decide el importe)', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      const { version } = await vista(id)
      await agregarRonda(id)
      const nuevo = (await prisma.orderItem.findFirstOrThrow({ where: { orderId: id }, orderBy: { id: 'desc' }, select: { id: true } })).id
      await ordenesTpv.removeOrderItem(venueId, id, nuevo, (await vista(id)).version)
      expect((await vista(id)).version).toBeGreaterThan(version)

      const r = await poner(id, limitado.staffId, pedido)
      expect([r.status, r.body.data?.total]).toEqual([200, 495])
    })

    // El POS le enseña al gerente el importe que calcula con lo que ya tiene en pantalla; si el SERVIDOR sacara otro, el PIN no serviría.
    it.each<[string, 'PERCENTAGE' | 'FIXED_AMOUNT', number, number]>([
      ['12.5 %, con medio centavo', 'PERCENTAGE', 12.5, 1253],
      ['8.3333 %', 'PERCENTAGE', 8.3333, 835],
      ['un fijo de $12.345', 'FIXED_AMOUNT', 12.345, 1235],
    ])(
      'el importe calculado con el detalle de la cuenta (subtotal, discountAmount y valor del catálogo) es el que aplica el servidor: %s',
      async (_que, tipo, valor, esperado) => {
        // $33.33 + $77.89 = $111.22, menos $11.02 de toda la cuenta = $100.20.
        const id = await cuenta([{ price: 33.33 }, { price: 77.89 }])
        await applyOrderDiscount(
          venueId,
          id,
          { type: 'FIXED_AMOUNT', value: 11.02, name: 'Descuento', llave: randomUUID() },
          gerente.staffId,
          true,
          {},
        )
        const cargo = await enCatalogo(tipo, valor)
        const leer = async (ruta: string) => {
          const r = await request(pos).get(`/m/venues/${venueId}/${ruta}`).set('x-test-staff', limitado.staffId)
          expect(r.status).toBe(200)
          return r.body
        }
        const { subtotal, discountAmount } = (await leer(`orders/${id}`)).order
        const { type, value } = (await leer('service-charges')).data.find((c: { id: string }) => c.id === cargo.id)
        // Centavos enteros y el valor con sus 4 decimales, mitad hacia arriba.
        const base = Math.round(Number(subtotal) * 100) - Math.round(Number(discountAmount) * 100)
        const diezmilesimos = Math.round(value * 10_000)
        const centavos = Math.round(type === 'PERCENTAGE' ? (base * diezmilesimos) / 1_000_000 : diezmilesimos / 100)
        expect(centavos).toBe(esperado)

        // Un centavo menos no alcanza; con el calculado, sí.
        await rechazado(id, limitado.staffId, await pedirPin(id, cargo.id, centavos - 1), [403, CAMBIO])
        const r = await poner(id, limitado.staffId, await pedirPin(id, cargo.id, centavos))
        expect([r.status, r.body.data?.serviceChargeAmount]).toEqual([200, centavos / 100])
        expect((await puestos(id)).map(p => p.amount.mul(100).toNumber())).toEqual([centavos])
        expect((await vista(id)).centavos).toBe(10020 + centavos)
      },
    )

    // Una cuenta de antes, o de una terminal vieja: el descuento está sólo en el resumen, sin su fila.
    it.each<[string, (id: string) => Promise<request.Response>]>([
      ['con PIN', async id => poner(id, limitado.staffId, await pedirPin(id, cargo10, 4000))],
      ['sin PIN', async id => poner(id, mesero.staffId, { serviceChargeId: cargo10 })],
    ])(
      'con un descuento viejo de $50 sin su fila (%s): el 10 %% son $40, el descuento se queda y el total es $440',
      async (_que, enviar) => {
        const id = await cuentaDe450()
        await prisma.order.update({ where: { id }, data: { discountAmount: 50, total: 400, remainingBalance: 400 } })

        const r = await enviar(id)
        expect([r.status, r.body.data]).toEqual([
          200,
          expect.objectContaining({ subtotal: 450, discountAmount: 50, serviceChargeAmount: 40, total: 440 }),
        ])
        expect((await puestos(id)).map(p => p.amount.toNumber())).toEqual([40])
        // Ya con su fila, lo que siga en la cuenta tampoco lo borra.
        await agregarRonda(id)
        expect(await vista(id)).toMatchObject({ centavos: 55000 })
      },
    )

    it.each<[string, 'PERCENTAGE' | 'FIXED_AMOUNT', number, number]>([
      ['el 10 % queda en $0.00', 'PERCENTAGE', 10, 0],
      ['uno de $150 sale completo', 'FIXED_AMOUNT', 150, 15000],
    ])('con PIN y un descuento mayor que los productos: %s', async (_que, tipo, valor, centavos) => {
      // $400 menos sobre $450; luego se quita el producto de $300 y quedan $150.
      const id = await cuentaDe450()
      await applyOrderDiscount(
        venueId,
        id,
        { type: 'FIXED_AMOUNT', value: 400, name: 'Descuento', llave: randomUUID() },
        gerente.staffId,
        true,
        {},
      )
      await ordenesTpv.removeOrderItem(venueId, id, await renglonDe(id, producto300), (await vista(id)).version)
      const { subtotal, discountAmount } = await prisma.order.findUniqueOrThrow({ where: { id } })
      expect([Number(subtotal), Number(discountAmount)]).toEqual([150, 400])
      const cargo = await enCatalogo(tipo, valor)

      const r = await poner(id, limitado.staffId, await pedirPin(id, cargo.id, centavos))
      expect([r.status, r.body.data]).toEqual([
        200,
        expect.objectContaining({ subtotal: 150, discountAmount: 400, serviceChargeAmount: centavos / 100, total: centavos / 100 }),
      ])
      expect((await puestos(id)).map(p => p.amount.mul(100).toNumber())).toEqual([centavos])
    })

    describe('la misma petición otra vez', () => {
      /** Se puso y se perdió la respuesta. */
      const yaPuesto = async () => {
        const id = await cuentaDe450()
        const cargo = await enCatalogo('PERCENTAGE', 10)
        const pedido = await pedirPin(id, cargo.id, 4500)
        expect((await poner(id, limitado.staffId, pedido)).body.data?.total).toBe(495)
        return { id, cargo, pedido, fila: (await puestos(id))[0].id }
      }
      /** 200 con la cuenta como está: nada escrito, nadie avisado y la única bitácora es la de la primera vez. */
      const repetida = async (id: string, pedido: Record<string, unknown>) => {
        const antes = await foto(id)
        const o = await prisma.order.findUniqueOrThrow({ where: { id } })
        jest.clearAllMocks()
        const r = await poner(id, limitado.staffId, pedido)
        expect([r.status, r.body]).toEqual([
          200,
          {
            success: true,
            data: {
              subtotal: Number(o.subtotal),
              discountAmount: Number(o.discountAmount),
              serviceChargeAmount: Number(o.serviceChargeAmount),
              total: Number(o.total),
              version: o.version,
            },
          },
        ])
        expect(await foto(id)).toBe(antes)
        expect(await bitacoras(id, PUESTO)).toHaveLength(1)
        expect(bitacorasDeHoy(id, PUESTO)).toHaveLength(0)
        expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()
        return r.body.data
      }

      it('repetida: un solo cobro y 200, con los totales de hoy', async () => {
        const { id, pedido } = await yaPuesto()
        await agregarRonda(id)
        expect(await repetida(id, pedido)).toMatchObject({ subtotal: 550, serviceChargeAmount: 55, total: 605 })
      })

      it('las dos a la vez: un solo cobro y dos 200', async () => {
        const id = await cuentaDe450()
        const pedido = await pedirPin(id, cargo10, 4500)
        // La primera tiene todo escrito y sin confirmar; la segunda pasa la revisión del PIN (sigue libre) y espera la cuenta.
        const enviar = () => enEspera(poner(id, limitado.staffId, pedido).then(r => r))
        const aparcada = aparcarLaSiguienteTransaccion(prisma)
        try {
          const primera = enviar()
          const pid = await aTiempo(aparcada.pid, 20_000, 'la primera petición no llegó a poner el cobro')
          // Ni el gasto del PIN ni la bitácora se ven desde afuera: van en esa misma transacción.
          expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
          expect(await bitacoras(id, PUESTO)).toHaveLength(0)
          const segunda = enviar()
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Order"/ })).not.toBeNull()
          aparcada.soltar()
          const [a, b] = await Promise.all([primera, segunda])
          expect([a.status, b.status]).toEqual([200, 200])
          expect(a.body.data).toMatchObject({ serviceChargeAmount: 45, total: 495 })
          expect(b.body).toEqual(a.body)
        } finally {
          aparcada.soltar()
          aparcada.restaurar()
        }
        expect(await puestos(id)).toHaveLength(1)
        expect(await bitacoras(id, PUESTO)).toHaveLength(1)
      })

      it.each<[string, (cargoId: string) => Promise<unknown>]>([
        ['sube a 15 %', cargoId => cambiar(cargoId, { value: 15 })],
        ['lo apaga', cargoId => cambiar(cargoId, { active: false })],
      ])(
        'puesto, respuesta perdida, el dueño cambia el catálogo (%s) y se repite: 200 y un solo cobro (Codex r1 #6)',
        async (_que, elDueno) => {
          const { id, cargo, pedido } = await yaPuesto()
          await elDueno(cargo.id)
          expect(await repetida(id, pedido)).toMatchObject({ serviceChargeAmount: 45, total: 495 })
        },
      )

      it('puesto, cobran la cuenta y se repite: 200', async () => {
        const { id, pedido } = await yaPuesto()
        await payCashOrder(venueId, id, { amount: 49500, tip: 0, staffId: gerente.staffId, idempotencyKey: randomUUID() })
        expect((await prisma.order.findUniqueOrThrow({ where: { id } })).paymentStatus).toBe('PAID')
        expect(await repetida(id, pedido)).toMatchObject({ serviceChargeAmount: 45, total: 495 })
      })

      // Con un cobro puesto a mano la cuenta ya no se separa (#1359): el cobro sólo puede llegar a una que se separó antes.
      it('en una cuenta ya separada: se repite y contesta 200, sin duplicarlo ni tocar la otra cuenta', async () => {
        const id = await cuentaDe450()
        const { created } = await splitOrderItems(venueId, id, [await renglonDe(id, producto300)], gerente.staffId)
        const pedido = await pedirPin(id, cargo10, 1500)
        expect((await poner(id, limitado.staffId, pedido)).body.data?.total).toBe(165)
        const otra = await foto(created.id)
        await expect(splitOrderItems(venueId, id, [await renglonDe(id, producto100)], gerente.staffId)).rejects.toThrow(
          'Quita los cobros por servicio antes de separar la cuenta.',
        )

        expect(await repetida(id, pedido)).toMatchObject({ subtotal: 150, serviceChargeAmount: 15, total: 165 })
        expect(await puestos(id)).toHaveLength(1)
        expect(await foto(created.id)).toBe(otra)
      })

      it('puesto, otra persona lo quita, lo vuelve a poner a mano y se repite: 200 sin escribir nada', async () => {
        const { id, cargo, pedido, fila } = await yaPuesto()
        await removeServiceCharge(venueId, id, fila, gerente.staffId)
        await applyServiceCharge(venueId, id, cargo.id, gerente.staffId)
        expect(await repetida(id, pedido)).toMatchObject({ serviceChargeAmount: 45, total: 495 })
        expect(await puestos(id)).toHaveLength(1)
      })

      it.each<[string, (id: string, cargoId: string) => Promise<unknown>]>([
        ['', async () => undefined],
        [
          ' (y no vuelve solo aunque sea automático y suban los comensales, hz:bbceb700:D9)',
          async (id, cargoId) => {
            await cambiar(cargoId, { autoApplyMinCovers: 6, updatedAt: new Date(0) })
            await updateOrderDetails(venueId, id, { covers: 8 })
            await cambiar(cargoId, { active: false })
          },
        ],
      ])('puesto, otra persona lo quita%s y se repite: 400 con su texto y no se vuelve a poner', async (_que, despues) => {
        const { id, cargo, pedido, fila } = await yaPuesto()
        await removeServiceCharge(venueId, id, fila, gerente.staffId)
        await despues(id, cargo.id)
        const antes = await foto(id)
        jest.clearAllMocks()

        const r = await poner(id, limitado.staffId, pedido)
        // Sin `code`: es un texto para leerse.
        expect([r.status, r.body]).toEqual([400, { error: 'Ese cobro ya se había puesto y otra persona lo quitó.' }])
        expect(await foto(id)).toBe(antes)
        expect(await bitacoras(id, PUESTO)).toHaveLength(1)
        expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()
      })
    })

    it('otra persona ya lo puso: el 400 de hoy y el PIN libre', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      await applyServiceCharge(venueId, id, cargo10, gerente.staffId)

      await rechazado(id, limitado.staffId, pedido, [400, { error: YA_PUESTO }])
      expect(await puestos(id)).toHaveLength(1)
    })

    it('apagado en el catálogo después del PIN: 404 y el PIN libre', async () => {
      const id = await cuentaDe450()
      const cargo = await enCatalogo('PERCENTAGE', 10)
      const pedido = await pedirPin(id, cargo.id, 4500)
      await cambiar(cargo.id, { active: false })

      await rechazado(id, limitado.staffId, pedido, [404, { error: 'Cobro por servicio no encontrado' }])
    })

    it('cobraron la cuenta antes de ponerlo: el 400 de hoy y el PIN libre', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      await payCashOrder(venueId, id, { amount: 45000, tip: 0, staffId: gerente.staffId, idempotencyKey: randomUUID() })

      await rechazado(id, limitado.staffId, pedido, [400, { error: 'No se puede modificar una orden ya pagada' }])
    })

    it('con el permiso y el importe igual: 200, el PIN sin gastar y UNA fila sin autorizadoPor', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500, { requestedById: mesero.sv })

      const r = await poner(id, mesero.staffId, pedido)
      expect([r.status, r.body.data?.total]).toEqual([200, 495])
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
      expect(await bitacoras(id, PUESTO)).toEqual([
        { staffId: mesero.staffId, entity: 'Order', data: { serviceChargeId: cargo10, name: 'Servicio', amount: 45 } },
      ])
      expect(bitacorasDeHoy(id, PUESTO)).toHaveLength(0)

      // El PIN no se gastó, así que la repetida no se reconoce: el 400 de hoy, y nunca lo pone dos veces.
      const otraVez = await poner(id, mesero.staffId, pedido)
      expect([otraVez.status, otraVez.body]).toEqual([400, { error: YA_PUESTO }])
    })

    it.each<
      [
        string,
        (id: string, otra: string, otroCargo: string) => { llave?: string; enviado?: Record<string, unknown>; quien?: () => Persona },
      ]
    >([
      ['en otra cuenta', (_id, otra) => ({ llave: llaveDe(otra, cargo10, 4500) })],
      ['con otro cobro', (_id, _otra, otroCargo) => ({ enviado: { serviceChargeId: otroCargo } })],
      ['con otros centavos', () => ({ enviado: { hastaCentavos: 9000 } })],
      ['de una cortesía', id => ({ llave: `cuenta:cortesia:${id}:1:4500` })],
      ['de otra persona', () => ({ quien: () => otroLimitado })],
    ])('el mismo PIN %s: 403', async (_que, caso) => {
      const id = await cuentaDe450()
      const { llave, enviado, quien } = caso(id, await cuentaDe450(), (await enCatalogo('PERCENTAGE', 10)).id)
      const pedido = await pedirPin(id, cargo10, 4500, llave ? { operationKey: llave } : {})

      await rechazado(id, (quien?.() ?? limitado).staffId, { ...pedido, ...enviado }, [403, NO_SIRVE])
    })

    it.each<[string, unknown]>([
      ['sin centavos', undefined],
      ['como texto', '4500'],
      ['con fracción', 4500.5],
      ['negativos', -1],
      ['nulos', null],
      ['de más de 10 cifras', 10_000_000_000],
    ])('un importe que no es un entero ≥ 0 (%s): 403, también con el permiso', async (_que, hastaCentavos) => {
      const id = await cuentaDe450()
      for (const quien of [limitado, mesero]) {
        const pedido = await pedirPin(id, cargo10, 4500, { requestedById: quien.sv })
        await rechazado(id, quien.staffId, { ...pedido, hastaCentavos }, [403, NO_SIRVE])
      }
    })

    // El PIN pasó el candado de la ruta y ya no sirve al gastarlo: el cobro ya escrito se revierte.
    it('dan de baja al gerente con el cobro ya en curso: 403, ni cobro ni PIN gastado', async () => {
      const suyo = await persona('MANAGER')
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500, { authorizedById: suyo.sv })
      const antes = await foto(id)

      const r = await conLaCuentaTomada(
        id,
        () => poner(id, limitado.staffId, pedido).then(x => x),
        () => prisma.staffVenue.update({ where: { id: suyo.sv }, data: { active: false } }),
      )
      expect([r.status, r.body]).toEqual([403, GERENTE_YA_NO])
      expect(await foto(id)).toBe(antes)
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)
    })

    it('si la bitácora falla después de gastar: ni cobro ni PIN gastado', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      const antes = await foto(id)
      await conLaBitacoraRota(PUESTO, async () => {
        const r = await poner(id, limitado.staffId, pedido)
        expect(r.status).toBe(500)
        expect(r.body.error).toContain('bitacora-rollback-probe')
      })
      expect(await foto(id)).toBe(antes)
      expect(await delPin(pedido.autorizacion)).toEqual(SIN_GASTAR)

      // Ese mismo PIN lo pone en el siguiente intento.
      expect((await poner(id, limitado.staffId, pedido)).body.data?.total).toBe(495)
    })

    it('con httpOperation: 400 AUTORIZACION_CON_OPERACION', async () => {
      const id = await cuentaDe450()
      const pedido = await pedirPin(id, cargo10, 4500)
      const httpOperation = { version: 1, id: randomUUID(), deviceId: randomUUID() }

      await rechazado(id, limitado.staffId, { ...pedido, httpOperation }, [
        400,
        {
          code: 'AUTORIZACION_CON_OPERACION',
          error: 'La autorización del gerente no viaja con una operación guardada. Vuelve a poner el cobro.',
        },
      ])
    })

    it('`autorizacion` que no es uuid: 400 «Autorización inválida» y nada cambia', async () => {
      const id = await cuentaDe450()
      const antes = await foto(id)
      const r = await poner(id, limitado.staffId, { autorizacion: 'x', serviceChargeId: cargo10, hastaCentavos: 4500 })
      expect([r.status, r.body.error]).toEqual([400, 'Autorización inválida'])
      expect(await foto(id)).toBe(antes)
    })

    describe('sin autorizacion, como hoy, con y sin llave', () => {
      it.each<[string, () => Persona, boolean, Record<string, unknown>]>([
        ['con permiso', () => mesero, false, {}],
        // Kotlin manda los nulos explícitos: `null` es no mandarla.
        ['con permiso y los campos en null', () => mesero, false, { autorizacion: null, hastaCentavos: null }],
        ['con el PIN suelto', () => limitado, true, {}],
        ['con la llave del toque', () => mesero, false, { httpOperation: { version: 1, id: randomUUID(), deviceId: randomUUID() } }],
        [
          'con la llave del toque y los campos en null',
          () => mesero,
          false,
          { httpOperation: { version: 1, id: randomUUID(), deviceId: randomUUID() }, autorizacion: null, hastaCentavos: null },
        ],
      ])('%s: se pone con el importe de hoy, aunque la cuenta haya crecido', async (_que, quien, conPinSuelto, body) => {
        const id = await cuentaDe450()
        const suelto = conPinSuelto ? await pin(null, { permission: 'orders:update', requestedById: limitado.sv }) : undefined
        await agregarRonda(id)
        jest.clearAllMocks()

        const { staffId } = quien()
        const r = await poner(id, staffId, { serviceChargeId: cargo10, ...body }, suelto ? { 'x-permission-override': suelto } : {})
        expect([r.status, r.body.success, r.body.data]).toEqual([
          200,
          true,
          { subtotal: 550, discountAmount: 0, serviceChargeAmount: 55, total: 605, version: (await vista(id)).version },
        ])
        expect(r.body.httpOperation?.outcome).toBe('httpOperation' in body ? 'APPLIED' : undefined)
        if (suelto) expect((await delPin(suelto)).consumedAt).toBeInstanceOf(Date)
        // La bitácora de hoy: una, por fuera de la transacción y sin quién autorizó.
        expect(await bitacoras(id, PUESTO)).toHaveLength(0)
        expect(bitacorasDeHoy(id, PUESTO)).toEqual([
          {
            action: PUESTO,
            entity: 'Order',
            entityId: id,
            staffId,
            venueId,
            data: { serviceChargeId: cargo10, name: 'Servicio', amount: 55 },
          },
        ])
        expect(avisarQueCambioLaCuenta).toHaveBeenCalledTimes(1)
      })

      it('sin permiso y sin PIN: el 403 de hoy, con `overridable: true`', async () => {
        const id = await cuentaDe450()
        const r = await poner(id, limitado.staffId, { serviceChargeId: cargo10 })
        expect([r.status, r.body.overridable]).toEqual([403, true])
        expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
        expect(await puestos(id)).toHaveLength(0)
      })
    })
  })

  describe('«+ Abrir cuenta»', () => {
    /** Toma rondas y cobra, sin `tables:update`: el POS le pide el PIN para «+ Abrir cuenta». */
    let sinMesasSetId = ''
    let conMesasSetId = ''

    beforeAll(async () => {
      const base = ['orders:read', 'orders:create', 'payments:create']
      sinMesasSetId = (await prisma.permissionSet.create({ data: { venueId, name: `Sin mesas ${RUN}`, permissions: base } })).id
      conMesasSetId = (
        await prisma.permissionSet.create({ data: { venueId, name: `Con mesas ${RUN}`, permissions: [...base, 'tables:update'] } })
      ).id
    })

    const llaveDe = (localOrderId: string) => `mesa:abrir:${localOrderId}`
    /** Un PIN que el gerente ya tecleó para que `pidio` abra la cuenta `localOrderId`. */
    const pinDeAbrir = (localOrderId: string, pidio: Persona, otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {}) =>
      pin(llaveDe(localOrderId), { permission: 'tables:update', requestedById: pidio.sv, ...otro })
    /** Lo que el POS encola al tocar «Abrir cuenta» en una mesa libre. */
    const abrir = async (localOrderId: string, autorizacion?: string) =>
      intento('OPEN_TABLE', { tableId: await nuevaMesa(), covers: 2, localOrderId, ...(autorizacion ? { autorizacion } : {}) })
    const cuentasEn = (tableId: unknown) =>
      prisma.order.findMany({ where: { venueId, tableId: String(tableId) }, select: { id: true, servedById: true } })
    const mesaDe = (i: { payload: Record<string, unknown> }) =>
      prisma.table.findUniqueOrThrow({ where: { id: String(i.payload.tableId) }, select: { status: true, currentOrderId: true } })
    /** El SERVIDOR se cayó hace dos minutos con la reserva abierta. */
    const MARCA = { protocolo: 'huella-v1', retomable: true }
    const reservaAbierta = (i: Awaited<ReturnType<typeof abrir>>, staffId: string) =>
      prisma.posSyncIntent.create({
        data: {
          venueId,
          deviceId: CAJA,
          staffId,
          seq: i.seq,
          type: i.type,
          idempotencyKey: i.id,
          status: 'PROCESSING',
          resultJson: MARCA,
          createdAt: new Date(Date.now() - 120_000),
        },
      })

    const usado = (yo: Persona, i: { id: string; payload: Record<string, unknown> }, autorizo = gerente) => ({
      staffId: yo.staffId,
      entity: 'Order',
      data: {
        permission: 'tables:update',
        operationKey: llaveDe(String(i.payload.localOrderId).toLowerCase()),
        authorizedByStaffVenueId: autorizo.sv,
        localOrderId: i.payload.localOrderId,
        intentId: i.id,
      },
    })
    const rechazoDeHoy = (i: { id: string; type: string }) => ({
      id: i.id,
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
      message: `No tienes permiso para reproducir ${i.type}.`,
    })
    const bitacoraDelRechazo = (yo: Persona, i: { id: string; type: string }) => ({
      staffId: yo.staffId,
      venueId,
      action: 'PERMISSION_DENIED',
      entity: 'pos-sync-intent',
      entityId: i.id,
      data: { permission: 'tables:update', intentType: i.type, deviceId: CAJA },
    })
    /** La cuenta quedó abierta a su nombre, con el PIN gastado una vez y su fila de quién autorizó. */
    const abiertaConPin = async (yo: Persona, i: Awaited<ReturnType<typeof abrir>>, ack: any, autorizo = gerente) => {
      expect(ack).toMatchObject({ id: i.id, status: 'ACKED', result: { localOrderId: i.payload.localOrderId } })
      expect(await cuentasEn(i.payload.tableId)).toEqual([{ id: ack.result.orderId, servedById: yo.staffId }])
      expect(await delPin(String(i.payload.autorizacion))).toEqual({
        consumedAt: expect.any(Date),
        consumedRoute: llaveDe(String(i.payload.localOrderId).toLowerCase()),
      })
      expect(await bitacoras(ack.result.orderId, PIN_USADO)).toEqual([usado(yo, i, autorizo)])
    }

    describe('por la cola (`OPEN_TABLE`)', () => {
      it.each([
        ['con la hora del aparato', true],
        ['sin la hora', false],
      ])(
        'OPEN_TABLE con PIN de un mesero sin permiso: ACKED, cuenta a su nombre, PIN gastado y bitácora con quién autorizó (%s)',
        async (_que, conHora) => {
          const yo = await persona('WAITER', sinMesasSetId)
          const local = randomUUID()
          // iOS manda sus UUID en mayúsculas; la llave del PIN va en minúsculas.
          const localOrderId = local.toUpperCase()
          const abre = { ...(await abrir(localOrderId, await pinDeAbrir(local, yo))), staffId: yo.staffId }
          if (!conHora) delete (abre as Partial<typeof abre>).createdAtLocal
          const ronda = intento('ADD_ITEMS', { localOrderId, items: [{ productId: producto100, quantity: 1 }] })
          const efectivo = intento('PAY_CASH', { localOrderId, amountCents: 10000, tipCents: 0, method: 'CASH' })

          const r = await subir(yo.staffId, [abre, ronda, efectivo])
          expect([r.status, r.body.data.map((a: any) => [a.id, a.status])]).toEqual([
            200,
            [
              [abre.id, 'ACKED'],
              [ronda.id, 'ACKED'],
              [efectivo.id, 'ACKED'],
            ],
          ])
          await abiertaConPin(yo, abre, r.body.data[0])
          const o = await prisma.order.findUniqueOrThrow({
            where: { id: r.body.data[0].result.orderId },
            select: { total: true, paymentStatus: true, payments: { select: { amount: true, method: true } } },
          })
          expect([o.total.toNumber(), o.paymentStatus, o.payments.map(p => [p.amount.toNumber(), p.method])]).toEqual([
            100,
            'PAID',
            [[100, 'CASH']],
          ])
          expect(bitacorasDeHoy(abre.id, 'PERMISSION_DENIED')).toHaveLength(0)
        },
      )

      it('la respuesta se perdió y la cola lo repite: la misma cuenta, un gasto', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        const primera = await subir(yo.staffId, [abre])
        const gasto = await delPin(String(abre.payload.autorizacion))

        const repetida = await subir(yo.staffId, [abre])
        expect([repetida.status, repetida.body]).toEqual([200, primera.body])
        await abiertaConPin(yo, abre, repetida.body.data[0])
        expect(await delPin(String(abre.payload.autorizacion))).toEqual(gasto)
      })

      it('la reserva quedó abierta sin huella y se retoma: se aplica con el mismo PIN', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        await reservaAbierta(abre, yo.staffId)

        const r = await subir(yo.staffId, [abre])
        expect(r.status).toBe(200)
        await abiertaConPin(yo, abre, r.body.data[0])
        expect(await reserva(abre.id)).toMatchObject({ status: 'ACKED' })
      })

      it('quedó abierta CON huella: contesta la misma cuenta, sin otro gasto', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        const primera = await subir(yo.staffId, [abre])
        const gasto = await delPin(String(abre.payload.autorizacion))
        const { orderId } = primera.body.data[0].result
        await prisma.posSyncIntent.update({
          where: { venueId_idempotencyKey: { venueId, idempotencyKey: abre.id } },
          data: {
            status: 'PROCESSING',
            resultJson: { ...MARCA, huella: { orderId, isNewOrder: true } },
            createdAt: new Date(Date.now() - 120_000),
          },
        })

        const r = await subir(yo.staffId, [abre])
        expect([r.status, r.body.data[0].result?.orderId]).toEqual([200, orderId])
        await abiertaConPin(yo, abre, r.body.data[0])
        expect(await delPin(String(abre.payload.autorizacion))).toEqual(gasto)
      })

      describe('vale al darla: vencido, con el interruptor apagado y con el gerente dado de baja, abre igual', () => {
        const interruptor = (managerPinOverrideEnabled: boolean) =>
          prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled } })
        afterEach(() => interruptor(true))

        it.each<[string, (autorizo: Persona, token: string) => Promise<unknown>]>([
          [
            'vencido',
            (_g, token) => prisma.permissionOverride.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 60_000) } }),
          ],
          ['con el interruptor apagado', () => interruptor(false)],
          [
            'con el gerente dado de baja',
            async g => {
              await prisma.staffVenue.update({ where: { id: g.sv }, data: { active: false } })
              await prisma.staff.update({ where: { id: g.staffId }, data: { active: false } })
            },
          ],
          [
            'con el gerente sin ese permiso',
            g => prisma.staffVenue.update({ where: { id: g.sv }, data: { permissionSetId: soloVeSetId } }),
          ],
        ])('%s', async (_que, despues) => {
          const yo = await persona('WAITER', sinMesasSetId)
          const autorizo = await persona('MANAGER')
          const local = randomUUID()
          const abre = await abrir(local, await pinDeAbrir(local, yo, { authorizedById: autorizo.sv }))
          await despues(autorizo, String(abre.payload.autorizacion))

          const r = await subir(yo.staffId, [abre])
          expect(r.status).toBe(200)
          await abiertaConPin(yo, abre, r.body.data[0], autorizo)
        })
      })

      describe('un PIN que no es de esta cuenta y esta persona', () => {
        const casos: Array<[string, (local: string, yo: Persona) => Promise<string | undefined>]> = [
          ['sin PIN', async () => undefined],
          ['con algo que no es un UUID', async () => 'x'],
          ['con un UUID que nadie dio', async () => randomUUID()],
          ['con PIN de otra cuenta', (_local, yo) => pinDeAbrir(randomUUID(), yo)],
          ['con PIN de otra persona', local => pinDeAbrir(local, otroMesero)],
          ['con PIN que no dice quién lo pidió', (local, yo) => pinDeAbrir(local, yo, { requestedById: null })],
          ['con PIN de otra sucursal', (local, yo) => pinDeAbrir(local, yo, { venueId: OTRA_SUCURSAL })],
          ['con PIN de otro permiso', (local, yo) => pinDeAbrir(local, yo, { permission: 'orders:update' })],
          ['con un PIN suelto', (_local, yo) => pin(null, { permission: 'tables:update', requestedById: yo.sv })],
          [
            'con PIN ya gastado en su llave',
            (local, yo) => pinDeAbrir(local, yo, { consumedAt: new Date(), consumedRoute: llaveDe(local) }),
          ],
          ['con PIN ya gastado en otra cosa', (local, yo) => pinDeAbrir(local, yo, { consumedAt: new Date(), consumedRoute: 'otra' })],
        ]
        const comoEstaba = async (token?: string) => (token ? prisma.permissionOverride.findUnique({ where: { token } }) : null)

        // sin PIN, con PIN de otra cuenta, de otra persona, de otra sucursal, de otro permiso o ya gastado
        it.each(casos)('sin el permiso, %s: PERMISSION_DENIED de hoy', async (_que, darPin) => {
          const yo = await persona('WAITER', sinMesasSetId)
          const local = randomUUID()
          const token = await darPin(local, yo)
          const abre = await abrir(local, token)
          const antes = await comoEstaba(token)

          const r = await subir(yo.staffId, [abre])
          expect([r.status, r.body.data]).toEqual([200, [rechazoDeHoy(abre)]])
          expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)
          expect(await comoEstaba(token)).toEqual(antes)
          expect(bitacorasDeHoy(abre.id, 'PERMISSION_DENIED')).toEqual([bitacoraDelRechazo(yo, abre)])
        })

        it.each(casos)('con el permiso ya ganado, %s: abre como hoy', async (_que, darPin) => {
          const yo = await persona('WAITER', conMesasSetId)
          const local = randomUUID()
          const token = await darPin(local, yo)
          const abre = await abrir(local, token)
          const antes = await comoEstaba(token)

          const r = await subir(yo.staffId, [abre])
          expect([r.status, r.body.data[0].status]).toEqual([200, 'ACKED'])
          expect(await cuentasEn(abre.payload.tableId)).toEqual([{ id: r.body.data[0].result.orderId, servedById: yo.staffId }])
          expect(await comoEstaba(token)).toEqual(antes)
          expect(await bitacoras(r.body.data[0].result.orderId, PIN_USADO)).toHaveLength(0)
        })
      })

      it('gana el permiso antes de subir: abre, gasta el PIN y la bitácora dice quién autorizó', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        await prisma.staffVenue.update({ where: { id: yo.sv }, data: { permissionSetId: conMesasSetId } })

        const r = await subir(yo.staffId, [abre])
        expect(r.status).toBe(200)
        await abiertaConPin(yo, abre, r.body.data[0])
      })

      it.each<[string, (yo: Persona) => Promise<unknown>]>([
        ['de la sucursal', yo => prisma.staffVenue.update({ where: { id: yo.sv }, data: { active: false } })],
        ['del negocio', yo => prisma.staff.update({ where: { id: yo.staffId }, data: { active: false } })],
      ])('la persona dada de baja %s: rechazado como hoy', async (_que, darDeBaja) => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        await darDeBaja(yo)

        const r = await subir(yo.staffId, [abre])
        expect([r.status, r.body.data]).toEqual([200, [rechazoDeHoy(abre)]])
        expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)
        expect(await delPin(String(abre.payload.autorizacion))).toEqual(SIN_GASTAR)
      })

      it.each(['CLEAR_TABLE', 'MOVE_ORDER'])('%s con autorizacion: no vale, aunque pida el mismo permiso', async type => {
        const yo = await persona('WAITER', sinMesasSetId)
        const localOrderId = randomUUID()
        const orderId = await cuenta()
        const antes = await foto(orderId)
        const autorizacion = await pinDeAbrir(localOrderId, yo)
        const mesa = await nuevaMesa()
        const otro = intento(type, { orderId, localOrderId, tableId: mesa, targetTableId: mesa, autorizacion })

        const r = await subir(yo.staffId, [otro])
        expect([r.status, r.body.data]).toEqual([200, [rechazoDeHoy(otro)]])
        expect(await foto(orderId)).toBe(antes)
        expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)
        expect(bitacorasDeHoy(otro.id, 'PERMISSION_DENIED')).toEqual([bitacoraDelRechazo(yo, otro)])
      })

      it('otro intento gasta el mismo PIN en ese momento: PERMISSION_DENIED y no queda ninguna cuenta abierta', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        const token = String(abre.payload.autorizacion)
        const gastoDelOtro = { consumedAt: new Date(), consumedRoute: 'otro-intento' }
        const aparcada = aparcarLaSiguienteTransaccion(prisma)
        try {
          const otro = enEspera(prisma.$transaction(tx => tx.permissionOverride.update({ where: { token }, data: gastoDelOtro })))
          const pid = await aTiempo(aparcada.pid, 20_000, 'no se pudo gastar el PIN')
          const enviado = enEspera(subir(yo.staffId, [abre]).then(r => r))
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"PermissionOverride"/ })).not.toBeNull()
          aparcada.soltar()
          await otro
          const r = await enviado
          expect([r.status, r.body.data]).toEqual([200, [rechazoDeHoy(abre)]])
        } finally {
          aparcada.soltar()
          aparcada.restaurar()
        }
        expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)
        expect(await delPin(token)).toEqual(gastoDelOtro)
        expect(await mesaDe(abre)).toEqual({ status: 'AVAILABLE', currentOrderId: null })
        // El rechazo se guarda sin huella de una cuenta, y deja la misma línea que el de quien no trae PIN.
        expect(await reserva(abre.id)).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED', resultJson: null })
        expect(bitacorasDeHoy(abre.id, 'PERMISSION_DENIED')).toEqual([bitacoraDelRechazo(yo, abre)])
      })

      it('la mesa ya tenía la cuenta de esa persona y se adopta: ACKED, el PIN se gasta una vez y sigue siendo una sola cuenta', async () => {
        const yo = await persona('WAITER', conMesasSetId)
        const abierta = await abrir(randomUUID())
        const [primera] = (await subir(yo.staffId, [abierta])).body.data
        await prisma.staffVenue.update({ where: { id: yo.sv }, data: { permissionSetId: sinMesasSetId } })
        // Quieta desde antes de que este aparato la «abriera»: así se adopta (D51).
        const hace = (ms: number) => new Date(Date.now() - ms)
        await prisma.order.update({ where: { id: primera.result.orderId }, data: { createdAt: hace(120_000) } })
        await prisma.$executeRaw`UPDATE "Table" SET "updatedAt" = ${hace(120_000)} WHERE id = ${String(abierta.payload.tableId)}`

        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        abre.payload.tableId = abierta.payload.tableId
        const r = await subir(yo.staffId, [abre])
        expect(r.body.data[0]).toMatchObject({ result: { orderId: primera.result.orderId, isNewOrder: false } })
        await abiertaConPin(yo, abre, r.body.data[0])
        expect(await mesaDe(abre)).toEqual({ status: 'OCCUPIED', currentOrderId: primera.result.orderId })
      })

      it('si la bitácora no se puede escribir, no queda ni la cuenta ni el gasto', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        await conLaBitacoraRota(PIN_USADO, async () => {
          const r = await subir(yo.staffId, [abre])
          expect([r.status, r.body.data[0].status, r.body.data[0].errorCode]).toEqual([200, 'REJECTED', 'BUSINESS_RULE'])
        })
        expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)
        expect(await delPin(String(abre.payload.autorizacion))).toEqual(SIN_GASTAR)
      })

      describe('la base falla al buscar el PIN', () => {
        let espia: jest.SpyInstance | undefined
        const sinBase = () => {
          espia = jest.spyOn(prisma.permissionOverride, 'findFirst').mockRejectedValueOnce(new Error('sin base'))
        }
        const reintenta = (i: { id: string }) => ({
          id: i.id,
          status: 'RETRY',
          errorCode: 'INTENT_RESERVATION_FAILED',
          message: 'No se pudo reservar la operación de forma segura. Reintenta.',
        })
        afterEach(() => espia?.mockRestore())

        it('la base falla al buscar el PIN: RETRY, los demás intentos del lote no salen con 500, la reserva se libera y al repetir abre', async () => {
          const yo = await persona('WAITER', sinMesasSetId)
          const local = randomUUID()
          const antes = intento('ADD_ITEMS', { orderId: await cuenta(), items: [{ productId: producto100, quantity: 1 }] })
          const abre = await abrir(local, await pinDeAbrir(local, yo))
          const ronda = intento('ADD_ITEMS', { localOrderId: local, items: [{ productId: producto100, quantity: 1 }] })
          sinBase()

          const r = await subir(yo.staffId, [antes, abre, ronda])
          expect([r.status, r.body.data.length]).toEqual([200, 2])
          expect(r.body.data[0]).toMatchObject({ id: antes.id, status: 'ACKED' })
          expect(r.body.data[1]).toEqual(reintenta(abre))
          expect(await reserva(abre.id)).toBeNull()
          expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)
          expect(await delPin(String(abre.payload.autorizacion))).toEqual(SIN_GASTAR)

          const otraVez = await subir(yo.staffId, [abre, ronda])
          expect(otraVez.body.data.map((a: any) => a.status)).toEqual(['ACKED', 'ACKED'])
          await abiertaConPin(yo, abre, otraVez.body.data[0])
        })

        it('lo mismo al retomar: RETRY sin tocar la reserva, y al repetir abre', async () => {
          const yo = await persona('WAITER', sinMesasSetId)
          const local = randomUUID()
          const abre = await abrir(local, await pinDeAbrir(local, yo))
          const abierta = await reservaAbierta(abre, yo.staffId)
          sinBase()

          const r = await subir(yo.staffId, [abre])
          expect([r.status, r.body.data]).toEqual([200, [reintenta(abre)]])
          expect(await reserva(abre.id)).toEqual(abierta)
          expect(await cuentasEn(abre.payload.tableId)).toHaveLength(0)

          const otraVez = await subir(yo.staffId, [abre])
          await abiertaConPin(yo, abre, otraVez.body.data[0])
        })
      })
    })

    describe('fichas de barra (`POST …/tab-slots/ensure`)', () => {
      const RUTA = () => `/m/venues/${venueId}/tab-slots/ensure`
      const asegurar = (staffId: string, body: Record<string, unknown>) => request(pos).post(RUTA()).set('x-test-staff', staffId).send(body)
      const fichas = () => prisma.table.count({ where: { venueId, isTabSlot: true } })
      const SURTIDO = { success: true, data: { creadas: 30, libres: 30 } }
      beforeEach(() => prisma.table.deleteMany({ where: { venueId, isTabSlot: true, orders: { none: {} } } }))

      it('ensure con PIN: 200, crea fichas y no gasta', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const autorizacion = await pinDeAbrir(local, yo)
        const r = await asegurar(yo.staffId, { autorizacion, localOrderId: local.toUpperCase() })
        expect([r.status, r.body]).toEqual([200, SURTIDO])
        expect(await fichas()).toBe(30)
        expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)
      })

      it('con el PIN que ya abrió esa cuenta: 200 y sigue con su único gasto', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const local = randomUUID()
        const abre = await abrir(local, await pinDeAbrir(local, yo))
        const abierta = await subir(yo.staffId, [abre])
        const r = await asegurar(yo.staffId, { autorizacion: abre.payload.autorizacion, localOrderId: local })
        expect([r.status, r.body]).toEqual([200, SURTIDO])
        await abiertaConPin(yo, abre, abierta.body.data[0])
      })

      it('sin PIN y sin permiso: el 403 de hoy', async () => {
        const yo = await persona('WAITER', sinMesasSetId)
        const r = await asegurar(yo.staffId, { localOrderId: randomUUID(), autorizacion: null })
        expect([r.status, r.body.overridable]).toEqual([403, true])
        expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
        expect(await fichas()).toBe(0)
      })

      it('sin cuerpo y con permiso, como hoy', async () => {
        const yo = await persona('WAITER', conMesasSetId)
        const r = await request(pos).post(RUTA()).set('x-test-staff', yo.staffId)
        expect([r.status, r.body]).toEqual([200, SURTIDO])
      })

      it.each<[string, (local: string, yo: Persona) => Promise<Record<string, unknown>>]>([
        ['de otra persona', async local => ({ autorizacion: await pinDeAbrir(local, otroMesero), localOrderId: local })],
        ['de otra cuenta', async (local, yo) => ({ autorizacion: await pinDeAbrir(randomUUID(), yo), localOrderId: local })],
        ['sin decir de qué cuenta', async (local, yo) => ({ autorizacion: await pinDeAbrir(local, yo) })],
      ])('un PIN %s: 403 con su texto y ninguna ficha', async (_que, cuerpo) => {
        const yo = await persona('WAITER', sinMesasSetId)
        const body = await cuerpo(randomUUID(), yo)
        const r = await asegurar(yo.staffId, body)
        expect([r.status, r.body]).toEqual([
          403,
          { code: 'AUTORIZACION_NO_SIRVE', error: 'La autorización ya no sirve para abrir esta cuenta. Pide el PIN otra vez.' },
        ])
        expect(await fichas()).toBe(0)
        expect(await delPin(String(body.autorizacion))).toEqual(SIN_GASTAR)
      })

      it('una autorizacion que no es un UUID: 400 y ninguna ficha', async () => {
        const yo = await persona('WAITER', conMesasSetId)
        const r = await asegurar(yo.staffId, { autorizacion: 'x', localOrderId: randomUUID() })
        expect([r.status, r.body.error]).toEqual([400, 'Autorización inválida'])
        expect(await fichas()).toBe(0)
      })
    })
  })

  describe('cobrar la mesa de otro mesero', () => {
    const RASTRO: Accion = 'CAPTURED_PAYMENT_ON_FOREIGN_TABLE'
    const MESA_AJENA = 'TABLE_OWNED_BY_OTHER'
    const reglas = (data: { enforceTableOwnership?: boolean; managerPinOverrideEnabled?: boolean }) =>
      prisma.venueSettings.update({ where: { venueId }, data })
    beforeAll(() => reglas({ enforceTableOwnership: true }))
    afterEach(() => reglas({ managerPinOverrideEnabled: true }))
    afterAll(() => reglas({ enforceTableOwnership: false }))

    /** Una cuenta de `pesos` en una mesa de `mesero`. Quien cobra es `otroMesero`, que de fábrica no trae `tables:pay-any`. */
    const cuentaEnMesa = async (pesos: number) => {
      const orderId = await cuenta([{ productId: producto100, price: pesos }])
      const tableId = await nuevaMesa()
      await prisma.order.update({ where: { id: orderId }, data: { tableId } })
      await prisma.table.update({ where: { id: tableId }, data: { status: 'OCCUPIED', currentOrderId: orderId } })
      return orderId
    }
    /** Un PIN que el gerente ya tecleó para que `otroMesero` cobre `orderId`. */
    const pinDeCobrar = (orderId: string, otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {}) =>
      pin(`cuenta:cobrar-ajena:${orderId}`, { permission: 'tables:pay-any', requestedById: otroMesero.sv, ...otro })
    const pagar = (orderId: string, centavos: number, method = 'CASH') =>
      request(pos)
        .post(`/m/venues/${venueId}/orders/${orderId}/pay`)
        .set('x-test-staff', otroMesero.staffId)
        .send({ amount: centavos, tip: 0, method, idempotencyKey: randomUUID() })
    const cobroSinRed = (orderId: string, centavos: number) =>
      intento('PAY_CASH', { orderId, amountCents: centavos, tipCents: 0, method: 'CASH' })
    const cobros = async (orderId: string) =>
      (await prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map(p => [
        p.amount.toNumber(),
        p.method,
        p.processedById,
      ])
    const mio = (pesos: number, method = 'CASH') => [pesos, method, otroMesero.staffId]
    const pagada = async (orderId: string) =>
      (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentStatus: true } })).paymentStatus === 'PAID'
    /** Cobrar no gasta el PIN ni escribe nada por él, y no deja el rastro de una mesa ajena. */
    const comoSiFueraSuya = async (orderId: string, token: string) => {
      expect(await delPin(token)).toEqual(SIN_GASTAR)
      expect(bitacorasDeHoy(orderId, RASTRO)).toHaveLength(0)
      expect(await bitacoras(orderId, PIN_USADO)).toHaveLength(0)
      expect(bitacorasDeHoy(orderId, PIN_USADO)).toHaveLength(0)
    }
    /** El 403 de hoy, y la cuenta igual. */
    const rechazaEnVivo = async (orderId: string, centavos: number) => {
      const antes = await foto(orderId)
      const r = await pagar(orderId, centavos)
      expect([r.status, r.body.code, r.body.ownerId]).toEqual([403, MESA_AJENA, mesero.staffId])
      expect(await cobros(orderId)).toHaveLength(0)
      expect(await foto(orderId)).toBe(antes)
    }

    it('en vivo: sin PIN, 403 TABLE_OWNED_BY_OTHER; con PIN, cobra', async () => {
      const orderId = await cuentaEnMesa(100)
      await rechazaEnVivo(orderId, 10000)

      const token = await pinDeCobrar(orderId)
      const r = await pagar(orderId, 10000)
      expect([r.status, r.body.success]).toEqual([200, true])
      expect(await cobros(orderId)).toEqual([mio(100)])
      expect(await pagada(orderId)).toBe(true)
      await comoSiFueraSuya(orderId, token)
    })

    it('con tarjeta de regalo: sin PIN, el mismo 403; con PIN, pasa a buscar la tarjeta', async () => {
      const permissions = ['orders:read', 'payments:create', 'giftCards:redeem']
      const setId = (await prisma.permissionSet.create({ data: { venueId, name: `Saldo ${RUN}`, permissions } })).id
      const yo = await persona('WAITER', setId)
      const orderId = await cuentaEnMesa(100)
      const conSaldo = () =>
        request(pos)
          .post(`/m/venues/${venueId}/orders/${orderId}/pay-gift-card`)
          .set('x-test-staff', yo.staffId)
          .send({ amount: 100, idempotencyKey: randomUUID(), proof: { kind: 'CODE', code: 'NOEXISTE1234' } })
      const sinPin = await conSaldo()
      expect([sinPin.status, sinPin.body.code]).toEqual([403, MESA_AJENA])

      await pinDeCobrar(orderId, { requestedById: yo.sv })
      const conPin = await conSaldo()
      expect([conPin.status, conPin.body.code]).toEqual([404, 'GIFT_CARD_NOT_FOUND'])
    })

    it('dividido en tres cobros: los tres, con un PIN (el último, sin red y con el PIN ya vencido)', async () => {
      const orderId = await cuentaEnMesa(300)
      const token = await pinDeCobrar(orderId)
      for (const parte of [1, 2]) expect([parte, (await pagar(orderId, 10000)).status]).toEqual([parte, 200])
      await prisma.permissionOverride.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 60_000) } })
      const tercero = await subir(otroMesero.staffId, [cobroSinRed(orderId, 10000)])
      expect(tercero.body.data).toMatchObject([{ status: 'ACKED' }])

      expect(await cobros(orderId)).toEqual([mio(100), mio(100), mio(100)])
      expect(await pagada(orderId)).toBe(true)
      await comoSiFueraSuya(orderId, token)
    })

    describe('vencido, con el interruptor apagado o el gerente dado de baja después: cobra', () => {
      it.each<[string, (autorizo: Persona, token: string) => Promise<unknown>]>([
        [
          'vencido',
          (_g, token) => prisma.permissionOverride.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 60_000) } }),
        ],
        ['con el interruptor apagado', () => reglas({ managerPinOverrideEnabled: false })],
        [
          'con el gerente dado de baja',
          async g => {
            await prisma.staffVenue.update({ where: { id: g.sv }, data: { active: false } })
            await prisma.staff.update({ where: { id: g.staffId }, data: { active: false } })
          },
        ],
      ])('%s: efectivo, transferencia y otra forma', async (_que, despues) => {
        const autorizo = await persona('MANAGER')
        const orderId = await cuentaEnMesa(300)
        const token = await pinDeCobrar(orderId, { authorizedById: autorizo.sv })
        await despues(autorizo, token)

        const formas = ['CASH', 'BANK_TRANSFER', 'OTHER']
        for (const forma of formas) expect([forma, (await pagar(orderId, 10000, forma)).status]).toEqual([forma, 200])
        expect(await cobros(orderId)).toEqual(formas.map(forma => mio(100, forma)))
        expect(await pagada(orderId)).toBe(true)
        await comoSiFueraSuya(orderId, token)
      })
    })

    describe('con el PIN de otra persona, otra cuenta u otro permiso: 403', () => {
      it.each<[string, (orderId: string) => Promise<unknown>]>([
        ['de otra persona', orderId => pinDeCobrar(orderId, { requestedById: limitado.sv })],
        ['que no dice quién lo pidió', orderId => pinDeCobrar(orderId, { requestedById: null })],
        ['de otra cuenta', async () => pinDeCobrar(await cuentaEnMesa(100))],
        // La misma llave: quien arma la petición a mano pide el PIN con un permiso que sí le dan.
        ['de otro permiso', orderId => pinDeCobrar(orderId, { permission: 'orders:update' })],
        ['de otra sucursal', orderId => pinDeCobrar(orderId, { venueId: OTRA_SUCURSAL })],
        ['de hace 61 días', orderId => pinDeCobrar(orderId, { createdAt: new Date(Date.now() - 61 * 24 * 60 * 60_000) })],
        ['suelto', () => pin(null, { permission: 'tables:pay-any', requestedById: otroMesero.sv })],
      ])('%s', async (_que, darPin) => {
        const orderId = await cuentaEnMesa(100)
        await darPin(orderId)
        await rechazaEnVivo(orderId, 10000)
      })
    })

    it('reasignan la cuenta a otro mesero tras el PIN: cobra', async () => {
      const orderId = await cuentaEnMesa(100)
      const token = await pinDeCobrar(orderId)
      await prisma.order.update({ where: { id: orderId }, data: { servedById: limitado.staffId } })
      expect((await pagar(orderId, 10000)).status).toBe(200)
      expect(await cobros(orderId)).toEqual([mio(100)])
      await comoSiFueraSuya(orderId, token)
    })

    /** Lo que devuelve `envio` cuando la cuenta era suya al revisarla y, antes de que la tome el cobro, se la pasan a `mesero`. */
    const mientrasLaReasignan = async (orderId: string, envio: () => Promise<request.Response>) => {
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      try {
        const laReasignan = enEspera(
          prisma.$transaction(tx => tx.order.update({ where: { id: orderId }, data: { servedById: mesero.staffId } })),
        )
        const pid = await aTiempo(aparcada.pid, 20_000, 'no se pudo reasignar la cuenta')
        const enviado = enEspera(envio())
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Order"/ })).not.toBeNull()
        aparcada.soltar()
        await laReasignan
        return await enviado
      } finally {
        aparcada.soltar()
        aparcada.restaurar()
      }
    }

    describe('/pay: la mesa cambia de dueño entre el middleware y el candado y el PIN también vale ahí', () => {
      it.each([
        ['con PIN', true],
        ['sin PIN, el 403 de hoy', false],
      ])('%s', async (_que, conPin) => {
        const orderId = await cuentaEnMesa(100)
        // Todavía es suya: el middleware lo deja pasar sin buscar ningún PIN.
        await prisma.order.update({ where: { id: orderId }, data: { servedById: otroMesero.staffId } })
        if (conPin) await pinDeCobrar(orderId)
        const r = await mientrasLaReasignan(orderId, () => pagar(orderId, 10000).then(r => r))
        expect([r.status, r.body.code]).toEqual(conPin ? [200, undefined] : [403, MESA_AJENA])
        expect(await cobros(orderId)).toEqual(conPin ? [mio(100)] : [])
        expect(bitacorasDeHoy(orderId, RASTRO)).toHaveLength(0)
      })
    })

    it.each([
      ['con PIN, aunque ya haya vencido: registrado y sin CAPTURED_PAYMENT_ON_FOREIGN_TABLE', true],
      ['sin PIN: registrado y con él, como hoy', false],
    ])('por la cola %s', async (_que, conPin) => {
      const orderId = await cuentaEnMesa(100)
      const token = conPin ? await pinDeCobrar(orderId, { expiresAt: new Date(Date.now() - 60_000) }) : null
      const r = await subir(otroMesero.staffId, [cobroSinRed(orderId, 10000)])
      expect([r.status, r.body.data[0].status]).toEqual([200, 'ACKED'])
      expect(await cobros(orderId)).toEqual([mio(100)])
      expect(await pagada(orderId)).toBe(true)
      if (token) await comoSiFueraSuya(orderId, token)
      else expect(bitacorasDeHoy(orderId, RASTRO)).toMatchObject([{ staffId: otroMesero.staffId, data: { tableOwnerId: mesero.staffId } }])
    })

    it('cerrar en $0 una cuenta ajena: con PIN sí, en vivo y por la cola; sin PIN, no', async () => {
      const enVivo = await cuentaEnMesa(0)
      const sinRed = await cuentaEnMesa(0)
      await rechazaEnVivo(enVivo, 0)
      const rechazado = await subir(otroMesero.staffId, [cobroSinRed(sinRed, 0)])
      expect(rechazado.body.data).toMatchObject([{ status: 'REJECTED', errorCode: MESA_AJENA }])
      expect([await pagada(enVivo), await pagada(sinRed)]).toEqual([false, false])

      await pinDeCobrar(enVivo)
      await pinDeCobrar(sinRed)
      expect((await pagar(enVivo, 0)).status).toBe(200)
      const cerrada = await subir(otroMesero.staffId, [cobroSinRed(sinRed, 0)])
      expect(cerrada.body.data).toMatchObject([{ status: 'ACKED' }])
      expect([await pagada(enVivo), await pagada(sinRed)]).toEqual([true, true])
    })

    it('el PIN de cobrar no deja editar la mesa de otro, tampoco por la cola', async () => {
      const orderId = await cuentaEnMesa(100)
      await pinDeCobrar(orderId)
      const antes = await foto(orderId)
      const ronda = intento('ADD_ITEMS', { orderId, items: [{ productId: producto100, quantity: 1 }] })
      expect((await subir(otroMesero.staffId, [ronda])).body.data).toMatchObject([{ status: 'REJECTED', errorCode: MESA_AJENA }])
      expect(await foto(orderId)).toBe(antes)
    })

    describe('la base falla al buscar el PIN', () => {
      let espia: jest.SpyInstance | undefined
      const sinBase = (falla: Error = Object.assign(new Error("Can't reach database server"), { code: 'P1001' })) => {
        espia = jest.spyOn(prisma.permissionOverride, 'findFirst').mockRejectedValueOnce(falla)
      }
      afterEach(() => espia?.mockRestore())

      describe('bajo el candado, con la mesa que cambia de dueño', () => {
        /** La cuenta sin lo que escribió quien la reasignó. */
        const sinSuDueno = async (orderId: string) => ({ ...JSON.parse(await foto(orderId)), servedById: null, updatedAt: null })
        const cuentaSuya = async () => {
          const orderId = await cuentaEnMesa(100)
          await prisma.order.update({ where: { id: orderId }, data: { servedById: otroMesero.staffId } })
          await pinDeCobrar(orderId)
          return orderId
        }

        it('en vivo: 500, ningún cobro y la cuenta igual', async () => {
          const orderId = await cuentaSuya()
          const antes = await sinSuDueno(orderId)
          sinBase()
          const r = await mientrasLaReasignan(orderId, () => pagar(orderId, 10000).then(r => r))
          expect(espia).toHaveBeenCalledTimes(1)
          expect(r.status).toBe(500)
          expect(await cobros(orderId)).toHaveLength(0)
          expect(await sinSuDueno(orderId)).toEqual(antes)
        })

        it('por la cola, sin ningún código: RETRY y la cuenta igual; al repetir queda registrado una vez', async () => {
          const orderId = await cuentaSuya()
          const antes = await sinSuDueno(orderId)
          const cobro = cobroSinRed(orderId, 10000)
          sinBase(new Error('terminating connection due to administrator command'))
          const r = await mientrasLaReasignan(orderId, () => subir(otroMesero.staffId, [cobro]).then(r => r))
          expect(espia).toHaveBeenCalledTimes(1)
          expect([r.status, r.body.data[0].status]).toEqual([200, 'RETRY'])
          expect(await reserva(cobro.id)).toBeNull()
          expect(await cobros(orderId)).toHaveLength(0)
          expect(await sinSuDueno(orderId)).toEqual(antes)

          expect((await subir(otroMesero.staffId, [cobro])).body.data).toMatchObject([{ status: 'ACKED' }])
          expect(await cobros(orderId)).toEqual([mio(100)])
        })
      })

      it('la base falla al buscar el PIN de un cobro de la cola: RETRY, y al repetir queda registrado una vez', async () => {
        const orderId = await cuentaEnMesa(100)
        const token = await pinDeCobrar(orderId)
        const cobro = cobroSinRed(orderId, 10000)
        sinBase()
        const r = await subir(otroMesero.staffId, [cobro])
        expect([r.status, r.body.data[0].status]).toEqual([200, 'RETRY'])
        expect(await reserva(cobro.id)).toBeNull()
        expect(await cobros(orderId)).toHaveLength(0)

        for (const vez of [1, 2]) {
          const otraVez = await subir(otroMesero.staffId, [cobro])
          expect([vez, otraVez.body.data[0].status]).toEqual([vez, 'ACKED'])
        }
        expect(await cobros(orderId)).toEqual([mio(100)])
        await comoSiFueraSuya(orderId, token)
      })

      it('en vivo: 500 y ningún cobro', async () => {
        const orderId = await cuentaEnMesa(100)
        await pinDeCobrar(orderId)
        sinBase()
        expect((await pagar(orderId, 10000)).status).toBe(500)
        expect(await cobros(orderId)).toHaveLength(0)
      })
    })
  })
})
