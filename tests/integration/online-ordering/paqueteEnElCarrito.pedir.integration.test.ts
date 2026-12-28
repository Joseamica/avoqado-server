/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: pedir en la tienda gasta el crédito del paquete. Por la ruta de verdad (`POST
 * …/orders`), con la sesión de la clienta. Todo o nada: si ya no le alcanza no queda cuenta, guardado, movimiento ni canje.
 *
 * Shake de $95 con proteína de $20 y jugo de $80. Los cruces se FUERZAN: otra transacción tiene el saldo hasta que Postgres dice que los
 * pedidos lo esperan.
 */
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { BadRequestError } from '@/errors/AppError'
import * as gasto from '@/services/credits/paqueteDelPedido'
import * as cocina from '@/services/kds/kitchenDisplayStations'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { elSaldo, enFila, sinReintentoPorInterbloqueo } from '../credit-packs/enFila'
import { ADMITE_SALIDAS, H, TZ, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(90_000)

const enHoras = (n: number) => new Date(Date.now() + n * H)

describe('Créditos en el carrito: pedir (integración, base real)', () => {
  const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
  // Antes de `mundoDeSalida`: los saldos apuntan a los productos y su limpieza corre después de ésta.
  afterAll(async () => {
    Object.assign(SIMULACION, original)
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.orderItem.deleteMany({ where: { order: v.where, creditPackId: { not: null } } })
    await prisma.creditPack.deleteMany(v)
  })
  const m = mundoDeSalida({ clave: 'gasto' })
  type Clienta = Awaited<ReturnType<typeof m.conTelefono>>
  let ana: Clienta
  let shake: string
  let jugo: string
  let barraId: string
  let proteina: string
  let packId: string

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const llave = () => randomUUID().replace(/-/g, '')
  type Pide = { key?: string; sesion?: string | null } & Record<string, unknown>
  const pedir = async (items: object[], expectedTotal: string, { key = llave(), sesion = ana.sesion, ...extra }: Pide = {}) => {
    const r = request(app).post(`/venues/${m.slug}/ordering/orders`).set('Idempotency-Key', key)
    return (sesion ? r.set('Authorization', `Bearer ${sesion}`) : r).send({
      items,
      expectedTotal,
      paymentMode: 'PAY_AT_PICKUP',
      customer: { name: 'Clienta ITEST' },
      ...extra,
    })
  }
  /** El pedido entró; devuelve lo que contestó. */
  const entro = async (p: ReturnType<typeof pedir>) => {
    const res = await p
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 201, error: undefined })
    return res.body.data
  }
  /** Lo que la tienda manda al confirmar lo que dice esa cotización. */
  const confirmar = (items: object[], quote: any) =>
    [
      items.map((i, lineIndex) => {
        const l = quote.lines.find((x: any) => x.lineIndex === lineIndex)
        const p = quote.packs?.find((x: any) => x.lineIndex === lineIndex)
        // Sin créditos queda `undefined`, y el JSON no lo manda.
        return { ...i, conPaquete: l?.conPaquete?.unidades, ...(p && { packVersion: p.packVersion }) }
      }),
      quote.total.toFixed(2),
    ] as const

  const conProteina = (quantity = 1, extra: object = {}) => ({
    productId: shake,
    quantity,
    modifiers: [{ modifierId: proteina }],
    ...extra,
  })

  /** Una compra suya con `cantidad` créditos de shake. */
  async function compra(cantidad: number, datos: Pick<Prisma.CreditPackPurchaseUncheckedCreateInput, 'expiresAt'> = {}) {
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId: m.venueId,
        customerId: ana.id,
        creditPackId: packId,
        amountPaid: 950,
        ...datos,
        itemBalances: { create: { productId: shake, originalQuantity: cantidad, remainingQuantity: cantidad } },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    return { purchaseId: c.id, balanceId: c.itemBalances[0].id }
  }
  const saldo = async (id: string) =>
    (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id }, select: { remainingQuantity: true } })).remainingQuantity
  const movimientos = () =>
    prisma.creditTransaction.findMany({
      where: { customerId: ana.id },
      select: { type: true, quantity: true, orderId: true, guardadoId: true, reason: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    })
  /** Lo que ella dejó escrito: cuentas, guardados y movimientos de crédito. */
  const rastro = async () => [
    await prisma.order.count({ where: { venueId: m.venueId, customerId: ana.id } }),
    await prisma.onlineOrderGuardado.count({ where: { venueId: m.venueId, customerId: ana.id } }),
    (await movimientos()).length,
  ]
  const cuenta = async (orderId: string) => {
    const o = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        total: true,
        status: true,
        paymentStatus: true,
        onlineOrder: { select: { status: true } },
        items: { select: { sequence: true, quantity: true, unitPrice: true, total: true, notes: true }, orderBy: { externalId: 'asc' } },
      },
    })
    return {
      ...o,
      total: Number(o.total),
      items: o.items.map(i => ({ ...i, unitPrice: Number(i.unitPrice), total: Number(i.total) })),
    }
  }
  const suCuenta = async () => {
    const { id } = await prisma.order.findFirstOrThrow({ where: { venueId: m.venueId, customerId: ana.id }, select: { id: true } })
    return { id, ...(await cuenta(id)) }
  }
  /** Un premio suyo de «shake gratis». */
  async function premio() {
    const { id: stampCardId } = await prisma.stampCard.create({
      data: { customerId: ana.id, venueId: m.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
    })
    const { id } = await prisma.stampReward.create({
      data: {
        stampCardId,
        customerId: ana.id,
        venueId: m.venueId,
        rewardType: 'FREE_PRODUCT',
        rewardLabel: 'Shake gratis',
        parts: [{ tipo: 'PRODUCTO', productId: shake, nombre: 'Shake' }] as Prisma.InputJsonValue,
      },
    })
    return id
  }
  const conPrecio = async (precio: number, hacer: () => Promise<void>) => {
    await prisma.modifier.update({ where: { id: proteina }, data: { price: precio } })
    try {
      await hacer()
    } finally {
      await prisma.modifier.update({ where: { id: proteina }, data: { price: 20 } })
    }
  }

  // La hora de su salida nunca cae cerca de la hora en que corre la prueba: son dos relojes distintos.
  const horaDeHoy = Number(formatInTimeZone(new Date(), TZ, 'H'))
  const [EMPIEZA, SALE] = horaDeHoy >= 7 && horaDeHoy < 11 ? ['15:00', '16:00'] : ['08:00', '09:00']
  const paraSuSalida = async () => ({
    modalidad: 'AL_LLEGAR',
    salidaCodigo: (await m.reserva(await m.clase(a(EMPIEZA)), { customerId: ana.id })).confirmationCode,
    salidaVista: a(SALE).toISOString(),
  })
  const suGuardado = () => prisma.onlineOrderGuardado.findFirstOrThrow({ where: { venueId: m.venueId, customerId: ana.id } })
  const llega = async (acepta: Pick<Parameters<typeof yaLlego>[0], 'totalAceptado' | 'quitarBeneficios'> = {}) =>
    yaLlego({
      venueId: m.venueId,
      guardadoId: (await suGuardado()).id,
      staffId: m.staffId!,
      now: new Date(a(SALE).getTime() - 5 * 60_000),
      ...acepta,
    })

  beforeAll(async () => {
    await m.ponerTienda()
    barraId = (await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: `barra-${m.RUN}` } })).id
    const extras = await prisma.modifierGroup.create({
      data: {
        venueId: m.venueId,
        name: 'Extras',
        required: false,
        allowMultiple: true,
        modifiers: { create: { name: 'Proteína', price: 20 } },
      },
      select: { id: true, modifiers: { select: { id: true } } },
    })
    proteina = extras.modifiers[0].id
    const bebida = async (name: string, price: number, conExtras = false) =>
      (
        await prisma.product.create({
          data: {
            venueId: m.venueId,
            categoryId: barraId,
            sku: `${name}-${m.RUN}`,
            name,
            price,
            availableOnline: true,
            allowCreditRedemption: true,
            ...(conExtras && { modifierGroups: { create: { groupId: extras.id } } }),
          },
          select: { id: true },
        })
      ).id
    shake = await bebida('Shake', 95, true)
    jugo = await bebida('Jugo', 80)
    packId = (await prisma.creditPack.create({ data: { venueId: m.venueId, name: '10 shakes', price: 950 }, select: { id: true } })).id
    await prisma.loyaltyConfig.create({ data: { venueId: m.venueId, active: true, stampsEnabled: true, stampsRequired: 7 } })
  })

  // Cada caso con su propia clienta, en una tienda de «Nadie» abierta a toda hora y con su caja a la vista.
  beforeEach(async () => {
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    const vista = new Date()
    await m.ajustar({ ...ADMITE_SALIDAS, hours: Prisma.DbNull, lastToPayPollAt: vista, lastInboxPollAt: vista })
    ana = await m.conTelefono()
  })

  describe('pedir ahora', () => {
    it('🔴 un shake con proteína y paquete: folio por $20, el renglón en $0 con su nota, un crédito menos y su movimiento', async () => {
      const { balanceId } = await compra(10)
      const r = await entro(pedir([conProteina(1, { conPaquete: 1, note: 'sin hielo' })], '20.00'))
      expect(r).toMatchObject({ total: '20.00', status: 'PENDING_ACCEPTANCE' })
      const { id, total, items } = await suCuenta()
      expect(total).toBe(20)
      expect(items).toEqual([{ sequence: 0, quantity: 1, unitPrice: 0, total: 20, notes: 'Pagado con paquete · sin hielo' }])
      expect(await saldo(balanceId)).toBe(9)
      expect(await movimientos()).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: id, guardadoId: null, reason: `Pedido en línea ${r.orderNumber}` },
      ])
    })

    it('cantidad 3 y dos con paquete: dos renglones en el mismo lugar, y sólo se gastan dos', async () => {
      const { balanceId } = await compra(10)
      await entro(pedir([conProteina(3, { conPaquete: 2 }), { productId: jugo, quantity: 1 }], '235.00'))
      const { total, items } = await suCuenta()
      expect(total).toBe(235)
      expect(items).toEqual([
        { sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: null },
        { sequence: 0, quantity: 2, unitPrice: 0, total: 40, notes: 'Pagado con paquete' },
        { sequence: 1, quantity: 1, unitPrice: 80, total: 80, notes: null },
      ])
      // Le alcanzaba para los tres: el SERVIDOR cubre lo que ella vio, ni más ni menos.
      expect(await saldo(balanceId)).toBe(8)
      expect((await movimientos()).reduce((s, x) => s + x.quantity, 0)).toBe(-2)
    })

    it('🔴 la misma llave dos veces, y dos a la vez: un folio y un solo gasto', async () => {
      const { balanceId } = await compra(10)
      const items = [conProteina(1, { conPaquete: 1 })]
      const key = llave()
      const una = await entro(pedir(items, '20.00', { key }))
      const otra = await pedir(items, '20.00', { key })
      expect(otra.body.data).toMatchObject({ trackingToken: una.trackingToken, replay: true })
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 0, 1], 9])

      const juntas = llave()
      const dos = await enFila(elSaldo(balanceId), [
        () => pedir(items, '20.00', { key: juntas }),
        () => pedir(items, '20.00', { key: juntas }),
      ])
      expect(new Set(dos.map(r => r.body.data.trackingToken)).size).toBe(1)
      expect(dos.map(r => r.body.data.replay).sort()).toEqual([false, true])
      expect([await rastro(), await saldo(balanceId)]).toEqual([[2, 0, 2], 8])
    })

    it('🔴 ya no le alcanza: 409 con la cotización de hoy y nada escrito; pedir lo que dice esa cotización entra', async () => {
      const { balanceId } = await compra(1)
      const items = [conProteina(2, { conPaquete: 2 })]
      const key = llave()
      const no = await pedir(items, '40.00', { key })
      expect(no.status).toBe(409)
      expect(no.body).toMatchObject({ code: 'PRICE_CHANGED', final: true, details: { quote: { total: 135 } } })
      expect(no.body.details.quote.lines[0].conPaquete).toEqual({ unidades: 1, quedan: 0 })
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 1])

      // La decisión es de la llave: aunque ya le alcance, un reenvío contesta lo mismo.
      await compra(5)
      const reenvio = await pedir(items, '40.00', { key })
      expect([reenvio.status, reenvio.body]).toEqual([409, no.body])
      expect(await rastro()).toEqual([0, 0, 0])

      await entro(pedir(...confirmar(items, no.body.details.quote)))
      expect((await suCuenta()).total).toBe(135)
      expect(await rastro()).toEqual([1, 0, 1])
    })

    it('🔴 la caja gastó el último mientras ella pedía: 409 sin paquete, y nada escrito', async () => {
      const { balanceId } = await compra(1)
      const items = [conProteina(1, { conPaquete: 1 })]
      const [no] = await enFila(
        async tx => {
          await elSaldo(balanceId)(tx)
          await tx.creditItemBalance.update({ where: { id: balanceId }, data: { remainingQuantity: 0 } })
        },
        [() => pedir(items, '20.00')],
      )
      expect([no.status, no.body.code, no.body.details.quote.total]).toEqual([409, 'PRICE_CHANGED', 115])
      expect(no.body.details.quote.lines[0]).not.toHaveProperty('conPaquete')
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 0])
      await entro(pedir(...confirmar(items, no.body.details.quote)))
      expect((await suCuenta()).total).toBe(115)
    })

    it('todo cubierto y sin extras en «Nadie»: nace pagado y por entregar, sin nada por cobrar', async () => {
      const { balanceId } = await compra(1)
      const marca = jest.spyOn(cocina, 'debeMarcarCocina').mockResolvedValueOnce(true)
      const r = await entro(pedir([{ productId: shake, quantity: 1, conPaquete: 1 }], '0.00'))
      marca.mockRestore()
      expect(r).toMatchObject({ total: '0.00', status: 'ACCEPTED' })
      expect(await suCuenta()).toMatchObject({
        total: 0,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        onlineOrder: { status: 'ACCEPTED' },
      })
      expect(await saldo(balanceId)).toBe(0)
      // Pagado sin cobro, pero se prepara y descuenta su inventario como cualquier venta.
      const { id } = await suCuenta()
      expect(await prisma.payment.count({ where: { orderId: id } })).toBe(0)
      expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, sourceId: id, effectKind: 'SALE' } })).toBe(1)
      expect((await prisma.order.findUniqueOrThrow({ where: { id }, select: { kitchenPendingAt: true } })).kitchenPendingAt).not.toBeNull()
      expect(armarComandasTrasCommit).toHaveBeenCalledWith(m.venueId, id, 'ROUND')
    })

    it('🔴 una tienda sólo de tarjeta: en $0 entra y espera a que lo acepten; con algo por pagar, el rechazo de siempre y nada gastado', async () => {
      await m.ajustar({ requiresAcceptance: true, acceptsPayAtPickup: false })
      const { balanceId } = await compra(3)
      const customer = { name: 'Clienta ITEST', phone: ana.telefono }
      const conExtra = await pedir([conProteina(1, { conPaquete: 1 })], '20.00', { customer })
      expect([conExtra.status, conExtra.body.code]).toEqual([400, 'PAYMENT_MODE_NOT_ACCEPTED'])
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 3])

      const r = await entro(pedir([{ productId: shake, quantity: 1, conPaquete: 1 }], '0.00', { customer }))
      expect(r).toMatchObject({ total: '0.00', status: 'PENDING_ACCEPTANCE' })
      expect(await suCuenta()).toMatchObject({ total: 0, paymentStatus: 'PENDING', onlineOrder: { status: 'PENDING_ACCEPTANCE' } })
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 0, 1], 2])
    })

    it('🔴 sin sesión: 409 con el precio de lista, y dice que fue la sesión', async () => {
      await compra(10)
      const no = await pedir([conProteina(1, { conPaquete: 1 })], '20.00', { sesion: null })
      expect(no.status).toBe(409)
      expect(no.body).toMatchObject({ code: 'PRICE_CHANGED', details: { motivo: 'SIN_SESION', quote: { total: 115 } } })
      expect(no.body.details.quote.lines[0]).not.toHaveProperty('conPaquete')
      expect(await rastro()).toEqual([0, 0, 0])
    })

    it('🔴 un cuerpo de la tienda de hoy: tenga créditos o no, paga completo y no gasta', async () => {
      const { balanceId } = await compra(10)
      const r = await entro(pedir([conProteina()], '115.00'))
      expect(r.total).toBe('115.00')
      expect((await suCuenta()).items).toEqual([{ sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: null }])
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 0, 0], 10])
    })
  })

  describe('con un premio', () => {
    sinReintentoPorInterbloqueo()

    it('🔴 premio y paquete en el mismo pedido: el premio rebaja sólo lo que falta', async () => {
      const { balanceId } = await compra(1)
      const premioId = await premio()
      // Dos shakes con proteína: uno con el paquete ($20) y el otro ($115) con el premio encima (−$95).
      await entro(pedir([conProteina(2, { conPaquete: 1 })], '40.00', { beneficios: { premioId } }))
      expect((await suCuenta()).total).toBe(40)
      expect(await saldo(balanceId)).toBe(0)
      expect(await prisma.stampReward.findUnique({ where: { id: premioId } })).toMatchObject({ status: 'REDEEMED' })
    })

    it('🔴 dos pedidos suyos a la vez con el mismo premio: el segundo no gasta su crédito', async () => {
      const { balanceId } = await compra(10)
      const premioId = await premio()
      const items = [conProteina(2, { conPaquete: 1 })]
      const dos = await enFila(elSaldo(balanceId), [
        () => pedir(items, '40.00', { beneficios: { premioId } }),
        () => pedir(items, '40.00', { beneficios: { premioId } }),
      ])
      expect(dos.map(r => r.status)).toEqual([201, 409])
      // Sin el premio, la cotización nueva ofrece cubrir los dos con lo que le queda.
      expect(dos[1].body).toMatchObject({
        code: 'PRICE_CHANGED',
        details: { descartados: ['PREMIO'], quote: { total: 40, lines: [{ conPaquete: { unidades: 2, quedan: 7 } }] } },
      })
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 0, 1], 9])
    })

    it('🔴 el crédito va antes que el premio: mientras espera el saldo, no tiene tomado el premio (quien los tome en ese orden no se traba)', async () => {
      const { balanceId } = await compra(1)
      const premioId = await premio()
      const [pedido] = await prisma.$transaction(
        async tx => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
          await elSaldo(balanceId)(tx)
          const pidiendo = pedir([conProteina(2, { conPaquete: 1 })], '40.00', { beneficios: { premioId } })
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /CreditItemBalance/ })).not.toBeNull()
          await tx.$queryRaw`SELECT id FROM "StampReward" WHERE id = ${premioId} FOR UPDATE NOWAIT`
          return [pidiendo]
        },
        { timeout: 30_000 },
      )
      await entro(pedido)
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 0, 1], 0])
    })

    it('🔴 le alcanza el premio pero ya no el paquete: tampoco se gasta el premio', async () => {
      const { balanceId } = await compra(1)
      const premioId = await premio()
      const no = await pedir([conProteina(3, { conPaquete: 2 })], '60.00', { beneficios: { premioId } })
      expect([no.status, no.body.code]).toEqual([409, 'PRICE_CHANGED'])
      expect(await prisma.stampReward.findUnique({ where: { id: premioId } })).toMatchObject({ status: 'PENDING' })
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 1])
      // La cotización nueva trae las dos cosas: su premio y el crédito que le queda.
      expect(no.body.details.quote).toMatchObject({ total: 155, lines: [{ conPaquete: { unidades: 1, quedan: 0 } }] })
    })
  })

  describe('el 409 dice lo que de verdad pagaría', () => {
    it('🔴 subió el extra: con algo cubierto lo conserva ($25) y confirmarlo entra', async () => {
      await compra(10)
      const items = [conProteina(1, { conPaquete: 1 })]
      await conPrecio(25, async () => {
        const no = await pedir(items, '20.00')
        expect([no.status, no.body.code, no.body.details.quote.total]).toEqual([409, 'PRICE_CHANGED', 25])
        expect(no.body.details.quote.lines[0].conPaquete).toEqual({ unidades: 1, quedan: 9 })
        expect(await rastro()).toEqual([0, 0, 0])
        await entro(pedir(...confirmar(items, no.body.details.quote)))
        expect((await suCuenta()).total).toBe(25)
      })
    })

    it('🔴 el mismo caso con la tienda de hoy: el 409 de siempre, sin paquete, y confirmarlo entra', async () => {
      const { balanceId } = await compra(10)
      const items = [conProteina()]
      await conPrecio(25, async () => {
        const no = await pedir(items, '115.00')
        expect([no.status, no.body.code, no.body.details.quote.total]).toEqual([409, 'PRICE_CHANGED', 120])
        expect(no.body.details.quote.lines[0]).not.toHaveProperty('conPaquete')
        await entro(pedir(...confirmar(items, no.body.details.quote)))
        expect((await suCuenta()).total).toBe(120)
      })
      expect(await saldo(balanceId)).toBe(10)
    })

    it('«págalo aparte» en lo único que lleva: el 409 le recuerda que podría', async () => {
      await compra(10)
      await conPrecio(25, async () => {
        const no = await pedir([conProteina(1, { aparte: true })], '115.00')
        expect(no.body.details.quote).toMatchObject({ total: 120, lines: [{ podrias: 1 }] })
      })
    })

    it('🔴 se perdió su premio: conserva lo cubierto; con la tienda de hoy, ni lo menciona', async () => {
      await compra(10)
      const premioId = await premio()
      await prisma.stampReward.update({ where: { id: premioId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
      const nueva = [conProteina(2, { conPaquete: 1 })]
      const no = await pedir(nueva, '40.00', { beneficios: { premioId } })
      expect(no.body).toMatchObject({ code: 'PRICE_CHANGED', details: { descartados: ['PREMIO'] } })
      // Dos créditos le alcanzan hoy para los dos: la cotización los ofrece y ella decide.
      expect(no.body.details.quote).toMatchObject({ total: 40, lines: [{ conPaquete: { unidades: 2, quedan: 8 } }] })
      await entro(pedir(...confirmar(nueva, no.body.details.quote)))

      const vieja = await pedir([conProteina()], '20.00', { beneficios: { premioId } })
      expect(vieja.body).toMatchObject({ code: 'PRICE_CHANGED', details: { descartados: ['PREMIO'], quote: { total: 115 } } })
      expect(vieja.body.details.quote.lines[0]).not.toHaveProperty('conPaquete')
    })

    it('🔴 cambió el paquete que compra: conserva lo cubierto y confirmarlo entra; con la tienda de hoy, ni lo menciona', async () => {
      const { balanceId } = await compra(10)
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: m.yogaId }, select: { categoryId: true } })
      const { id: pilates } = await prisma.product.create({
        data: {
          venueId: m.venueId,
          sku: `PILATES-${m.RUN}`,
          name: 'Pilates',
          type: 'CLASS',
          categoryId,
          price: 200,
          satProductKey: '86132000',
          satUnitKey: 'E48',
        },
        select: { id: true },
      })
      const { id: creditPackId } = await prisma.creditPack.create({
        data: {
          venueId: m.venueId,
          name: '10 clases',
          price: 1000,
          validityDays: 30,
          items: { create: { productId: pilates, quantity: 10 } },
        },
        select: { id: true },
      })
      const paquete = { creditPackId, quantity: 1, packVersion: 'la-de-ayer' }
      const items = [conProteina(1, { conPaquete: 1 }), paquete]
      const no = await pedir(items, '1020.00')
      expect([no.status, no.body.code, no.body.details.quote.total]).toEqual([409, 'PACK_CHANGED', 1020])
      expect(no.body.details.quote.lines[0].conPaquete).toEqual({ unidades: 1, quedan: 9 })
      expect(await rastro()).toEqual([0, 0, 0])

      const vieja = await pedir([conProteina(), paquete], '1115.00')
      expect([vieja.body.code, vieja.body.details.quote.total]).toEqual(['PACK_CHANGED', 1115])
      expect(vieja.body.details.quote.lines[0]).not.toHaveProperty('conPaquete')

      await entro(pedir(...confirmar(items, no.body.details.quote)))
      expect((await suCuenta()).total).toBe(1020)
      expect(await saldo(balanceId)).toBe(9)
    })
  })

  describe('para la salida de su clase', () => {
    beforeEach(() => m.ajustar({ hours: ADMITE_SALIDAS.hours, bebidasPorSalida: 100 }))

    it('🔴 se gasta al pedir, con el guardado; no hay cuenta todavía', async () => {
      // Vale ahora y vence antes de que salga: cuenta el reloj de verdad, no la hora de la salida.
      const { balanceId } = await compra(10, { expiresAt: enHoras(0.1) })
      const extra = await paraSuSalida()
      const key = llave()
      const r = await entro(pedir([conProteina(1, { conPaquete: 1 })], '20.00', { ...extra, key }))
      const g = await suGuardado()
      expect(g).toMatchObject({ status: 'GUARDADO', request: { items: [{ conPaquete: 1 }] } })
      expect(Number(g.total)).toBe(20)
      expect(await movimientos()).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: null, guardadoId: g.id, reason: `Pedido en línea ${r.orderNumber}` },
      ])
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 1, 1], 9])
      const otra = await pedir([conProteina(1, { conPaquete: 1 })], '20.00', { ...extra, key })
      expect(otra.body.data).toMatchObject({ trackingToken: r.trackingToken, replay: true })
      expect(await rastro()).toEqual([0, 1, 1])
    })

    it('🔴 ya no le alcanza: 409 con lo que se vende a esa hora, sin guardado ni gasto; confirmarlo entra', async () => {
      // El shake sólo se vende a la hora de su salida: la cotización del 409 es con esa hora, no con la de ahora.
      const [abre, cierra] = SALE === '16:00' ? ['15:30', '16:30'] : ['08:30', '09:30']
      await prisma.menuCategory.update({ where: { id: barraId }, data: { availableFrom: abre, availableUntil: cierra } })
      try {
        const { balanceId } = await compra(1)
        const extra = await paraSuSalida()
        const items = [conProteina(2, { conPaquete: 2 })]
        const key = llave()
        const no = await pedir(items, '40.00', { ...extra, key })
        expect([no.status, no.body.code]).toEqual([409, 'PRICE_CHANGED'])
        expect(no.body.details.quote).toMatchObject({ ok: true, total: 135, lines: [{ conPaquete: { unidades: 1, quedan: 0 } }] })
        expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 1])
        await compra(5)
        const reenvio = await pedir(items, '40.00', { ...extra, key })
        expect([reenvio.status, reenvio.body]).toEqual([409, no.body])
        await entro(pedir(...confirmar(items, no.body.details.quote), extra))
        expect(await rastro()).toEqual([0, 1, 1])
      } finally {
        await prisma.menuCategory.update({ where: { id: barraId }, data: { availableFrom: null, availableUntil: null } })
      }
    })

    it('🔴 un rechazo definitivo en el gasto no deja un guardado sin pagar: «Ya llegó» lo entregaría gratis', async () => {
      const { balanceId } = await compra(1)
      const falla = jest.spyOn(gasto, 'gastarPaqueteEnTx').mockRejectedValueOnce(new BadRequestError('Definitivo'))
      const no = await pedir([conProteina(1, { conPaquete: 1 })], '20.00', await paraSuSalida())
      expect(falla).toHaveBeenCalledTimes(1)
      falla.mockRestore()
      expect(no.status).toBe(400)
      expect([await rastro(), await saldo(balanceId)]).toEqual([[0, 0, 0], 1])
    })

    it.each<[string, (c: { purchaseId: string; balanceId: string }) => Promise<unknown>]>([
      [
        'vencido',
        c => prisma.creditPackPurchase.update({ where: { id: c.purchaseId }, data: { expiresAt: enHoras(-1), status: 'EXPIRED' } }),
      ],
      ['agotado', c => prisma.creditItemBalance.update({ where: { id: c.balanceId }, data: { remainingQuantity: 0 } })],
      ['con sus créditos apagados', () => prisma.product.update({ where: { id: shake }, data: { allowCreditRedemption: false } })],
      ['con créditos de sobra', () => Promise.resolve()],
    ])('🔴 «Ya llegó» respeta lo que ya pagó y no gasta otra vez: el paquete %s', async (_caso, cambia) => {
      const c = await compra(10)
      await entro(pedir([conProteina(3, { conPaquete: 2, note: 'sin hielo' })], '155.00', await paraSuSalida()))
      expect(await saldo(c.balanceId)).toBe(8)
      await cambia(c)
      const antes = await saldo(c.balanceId)
      try {
        const r = await llega()
        expect(r).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
        const { total, items } = await cuenta(r.orderId!)
        expect(total).toBe(155)
        expect(items).toEqual([
          { sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: 'sin hielo' },
          { sequence: 0, quantity: 2, unitPrice: 0, total: 40, notes: 'Pagado con paquete · sin hielo' },
        ])
        const gastos = await movimientos()
        expect(gastos.map(x => x.type)).toEqual(['REDEEM'])
        expect(gastos[0].guardadoId).toBe((await suGuardado()).id)
        expect(await saldo(c.balanceId)).toBe(antes)
      } finally {
        await prisma.product.update({ where: { id: shake }, data: { allowCreditRedemption: true } })
      }
    })

    it('«Ya llegó» con todo cubierto: nace pagado, sin nada por cobrar', async () => {
      await compra(1)
      await entro(pedir([{ productId: shake, quantity: 1, conPaquete: 1 }], '0.00', await paraSuSalida()))
      const r = await llega()
      expect(r.orderId).toBeTruthy()
      expect(await cuenta(r.orderId!)).toMatchObject({ total: 0, status: 'COMPLETED', paymentStatus: 'PAID' })
      expect(await rastro()).toEqual([1, 1, 1])
    })

    it('🔴 perdió su premio antes de llegar: la caja avisa y, al aceptar, nace con lo del paquete en $0 y sin otro gasto', async () => {
      const { balanceId } = await compra(10)
      const premioId = await premio()
      await entro(pedir([conProteina(2, { conPaquete: 1 })], '40.00', { ...(await paraSuSalida()), beneficios: { premioId } }))
      await prisma.stampReward.update({ where: { id: premioId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
      expect(await llega()).toMatchObject({ outcome: 'CAMBIO_DE_TOTAL', antes: '40.00', ahora: '135.00', quitar: ['PREMIO'] })
      expect(await rastro()).toEqual([0, 1, 1])

      const r = await llega({ quitarBeneficios: ['PREMIO'], totalAceptado: '135.00' })
      expect(r).toMatchObject({ outcome: 'OK' })
      const { total, items } = await cuenta(r.orderId!)
      expect(total).toBe(135)
      expect(items).toEqual([
        { sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: null },
        { sequence: 0, quantity: 1, unitPrice: 0, total: 20, notes: 'Pagado con paquete' },
      ])
      expect((await movimientos()).map(x => x.type)).toEqual(['REDEEM'])
      expect(await saldo(balanceId)).toBe(9)
    })

    it('🔴 subió el extra: la caja pide confirmar $25, no el precio completo', async () => {
      await compra(1)
      await entro(pedir([conProteina(1, { conPaquete: 1 })], '20.00', await paraSuSalida()))
      await conPrecio(25, async () => {
        expect(await llega()).toMatchObject({ outcome: 'CAMBIO_DE_TOTAL', antes: '20.00', ahora: '25.00' })
      })
      expect(await rastro()).toEqual([0, 1, 1])
    })

    it('un guardado de antes de este cambio se convierte como hoy, tenga créditos o no', async () => {
      const { balanceId } = await compra(10)
      await entro(pedir([conProteina()], '115.00', await paraSuSalida()))
      const r = await llega()
      expect((await cuenta(r.orderId!)).items).toEqual([{ sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: null }])
      expect([await rastro(), await saldo(balanceId)]).toEqual([[1, 1, 0], 10])
    })
  })
})
