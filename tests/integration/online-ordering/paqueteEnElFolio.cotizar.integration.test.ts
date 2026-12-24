/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 5: qué paquete se vende en la tienda y cómo se cotiza.
 *
 * Por el código real: `quoteCart` (renglones de paquete aparte, con su foto), `paquetesVendiblesEnTienda` (qué se vende), la foto
 * guardable (`toQuoteSnapshot` / `fromQuoteSnapshot`) y las rutas públicas de verdad (`POST /quote` y `POST /orders`, con su validador
 * y la sesión de la clienta firmada como la da «Entrar»). Un carrito sin paquetes cotiza exactamente como antes.
 */
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma, type IvaTratamiento, type ProductType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { generateCustomerSession } from '@/jwt.service'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { quoteCart, toPublicQuote } from '@/services/online-ordering/quote.service'
import { fromQuoteSnapshot, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import { clearPublicMenuCache, getPublicMenu } from '@/services/online-ordering/menu.service'
import { getAvailablePacks } from '@/services/dashboard/creditPack.public.service'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(),
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({ notifyOrderEvent: jest.fn() }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
// El plan del negocio no es lo que se prueba aquí: la puerta de la ruta y la del pedido nuevo pasan.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  requirePublicVenueFeatureStrict: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(90_000)

const RUN = Date.now()
const SLUG = `itest-paquete-cotizar-${RUN}`
const TELEFONO = `+5255${String(RUN).slice(-8)}`

describe('Paquete en el folio: qué paquete se vende en la tienda y cómo se cotiza (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let otroVenueId: string | undefined
  let shakeId: string
  let customerId: string
  let packId: string
  let conCafeAgotado: string
  const noVendibles: Record<string, string> = {}
  /** Paquetes cuyas claves SAT salen de la categoría o del giro: su id y lo que debe traer su foto. */
  const claveResuelta: Record<string, [string, { satProductKey: string; satUnitKey: string }]> = {}
  /** hz:cf6cbc51:D5: paquetes con un renglón que sirve para varias, y las clases de ellos que mira una prueba. */
  const paraVarias: Record<string, string> = {}
  const clases: Record<string, string> = {}
  let sesion: string

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  const cotizarPorLaRuta = (items: unknown[], conSesion = true) => {
    const r = request(app).post(`/venues/${SLUG}/ordering/quote`)
    return (conSesion ? r.set('Authorization', `Bearer ${sesion}`) : r).send({ items })
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Paquete cotizar', email: `itest-paquete-cotizar-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const crearNegocio = (slug: string, currency = 'MXN') =>
      prisma.venue.create({
        data: { name: 'ITEST Paquete cotizar', slug, organizationId: org.id, timezone: 'America/Mexico_City', status: 'TRIAL', currency },
        select: { id: true },
      })
    venueId = (await crearNegocio(SLUG)).id
    otroVenueId = (await crearNegocio(`${SLUG}-otro`)).id
    await encenderIvaPorProducto(venueId)
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${RUN}` } })
    shakeId = (
      await prisma.product.create({
        data: { venueId, sku: `SH-${RUN}`, name: 'Shake', categoryId: category.id, price: new Prisma.Decimal(100), availableOnline: true },
        select: { id: true },
      })
    ).id
    const clase = (
      n: string,
      otros: {
        satProductKey?: string | null
        satUnitKey?: string | null
        ivaTratamiento?: IvaTratamiento
        allowCreditRedemption?: boolean
        deletedAt?: Date
        active?: boolean
        type?: ProductType
        categoryId?: string
      } = {},
    ) =>
      prisma.product
        .create({
          data: {
            venueId: venueId!,
            sku: `CL-${n}-${RUN}`,
            name: `Clase ${n}`,
            type: 'CLASS',
            categoryId: category.id,
            price: new Prisma.Decimal(200),
            satProductKey: '86132000',
            satUnitKey: 'E48',
            ...otros,
          },
          select: { id: true },
        })
        .then(p => p.id)
    const yoga = await clase('yoga')
    const pilates = await clase('pilates')
    const otraClave = await clase('otra-clave', { satProductKey: '86101700' })
    const enBlanco = await clase('en-blanco', { satProductKey: ' ' })
    // Como en la factura: la clave del producto, si no la de su categoría, si no la del giro.
    const categoria = async (n: string, defaultSatProductKey: string) =>
      (await prisma.menuCategory.create({ data: { venueId: venueId!, name: n, slug: `${n}-${RUN}`, defaultSatProductKey } })).id
    const SIN_CLAVES = { satProductKey: null, satUnitKey: null }
    const sinClaves = await clase('sin-claves', SIN_CLAVES)
    const sinClaves2 = await clase('sin-claves-2', SIN_CLAVES)
    const deCategoria = await clase('de-categoria', { ...SIN_CLAVES, categoryId: await categoria('barre', '86101700') })
    const deOtraCategoria = await clase('de-otra-categoria', { ...SIN_CLAVES, categoryId: await categoria('danza', '86101800') })
    const sinUnidad = await clase('sin-unidad', { satUnitKey: null })
    const otraUnidad = await clase('otra-unidad', { satUnitKey: 'ACT' })
    const exenta = await clase('exenta', { ivaTratamiento: 'EXENTO' })
    const frontera = await clase('frontera', { ivaTratamiento: 'IVA_8' })
    const bloqueada = await clase('bloqueada', { ivaTratamiento: 'BLOQUEADO_03' })
    const sinCreditos = await clase('sin-creditos', { allowCreditRedemption: false })
    const archivada = await clase('archivada', { deletedAt: new Date() })
    const desactivada = await clase('desactivada', { active: false })
    const servicioDesactivado = await clase('servicio-desactivado', { type: 'APPOINTMENTS_SERVICE', active: false })
    const eventoDesactivado = await clase('evento-desactivado', { type: 'EVENT', active: false })
    const cafeAgotado = await clase('cafe-agotado', { type: 'FOOD_AND_BEV', active: false })
    const exentaApagada = await clase('exenta-apagada', { ivaTratamiento: 'EXENTO', active: false })
    Object.assign(clases, { yoga, desactivada, yin: await clase('yin'), prenatal: await clase('prenatal') })
    /** `productos`: un renglón por cada uno; si es una lista, ese renglón sirve para todas (la primera va en `productId`). */
    const paquete = (
      data: Partial<Prisma.CreditPackUncheckedCreateInput> & { productos?: (string | string[])[] } = {},
      venue: string = venueId!,
    ) => {
      const { productos = [yoga], ...resto } = data
      return prisma.creditPack
        .create({
          data: {
            venueId: venue,
            name: '10 clases',
            price: new Prisma.Decimal(1000),
            validityDays: 30,
            items: {
              create: productos.map(p => {
                const [productId, ...otras] = [p].flat()
                return { productId, quantity: 10, alsoCovers: { create: otras.map(id => ({ productId: id })) } }
              }),
            },
            ...resto,
          },
          select: { id: true },
        })
        .then(p => p.id)
    }
    packId = await paquete({ productos: [yoga, pilates] })
    noVendibles.inactivo = await paquete({ active: false })
    noVendibles.maxPerCustomer = await paquete({ maxPerCustomer: 1 })
    noVendibles['de otro negocio'] = await paquete({}, otroVenueId)
    noVendibles['precio 0'] = await paquete({ price: new Prisma.Decimal(0) })
    noVendibles['otra moneda'] = await paquete({ currency: 'USD' })
    noVendibles['productos con distinta clave SAT'] = await paquete({ productos: [yoga, otraClave] })
    noVendibles['una clase con la clave en blanco'] = await paquete({ productos: [enBlanco] })
    noVendibles['clases sin clave en categorías de clave distinta'] = await paquete({ productos: [deCategoria, deOtraCategoria] })
    noVendibles['una clase con su clave y otra con la del giro'] = await paquete({ productos: [yoga, sinClaves] })
    claveResuelta['clases sin clave: la del giro'] = [
      await paquete({ productos: [sinClaves, sinClaves2] }),
      { satProductKey: '90101500', satUnitKey: 'E48' },
    ]
    claveResuelta['la clave sólo en la categoría'] = [
      await paquete({ productos: [deCategoria] }),
      { satProductKey: '86101700', satUnitKey: 'E48' },
    ]
    claveResuelta['una con su clave y otra sin unidad, que sale igual'] = [
      await paquete({ productos: [yoga, sinUnidad] }),
      { satProductKey: '86132000', satUnitKey: 'E48' },
    ]
    noVendibles['productos con distinta unidad'] = await paquete({ productos: [yoga, otraUnidad] })
    noVendibles['productos con distinto IVA'] = await paquete({ productos: [yoga, exenta] })
    noVendibles['IVA del 8 %'] = await paquete({ productos: [frontera] })
    noVendibles['IVA bloqueado'] = await paquete({ productos: [bloqueada] })
    noVendibles['una de sus clases no acepta paquetes de créditos'] = await paquete({ productos: [yoga, sinCreditos] })
    noVendibles['una de sus clases está archivada'] = await paquete({ productos: [yoga, archivada] })
    noVendibles['una de sus clases está desactivada'] = await paquete({ productos: [yoga, desactivada] })
    noVendibles['uno de sus servicios está desactivado'] = await paquete({ productos: [yoga, servicioDesactivado] })
    noVendibles['uno de sus eventos está desactivado'] = await paquete({ productos: [yoga, eventoDesactivado] })
    conCafeAgotado = await paquete({ productos: [yoga, cafeAgotado] })
    noVendibles['ninguna de las clases de un renglón se puede usar'] = await paquete({
      productos: [yoga, [desactivada, sinCreditos, archivada]],
    })
    paraVarias.unRenglon = await paquete({ productos: [[yoga, clases.yin, desactivada]] })
    paraVarias.dosRenglones = await paquete({ productos: [[yoga, clases.yin], pilates] })
    paraVarias.conExenta = await paquete({ productos: [[yoga, exenta]] })
    paraVarias.conExentaApagada = await paquete({ productos: [[yoga, exentaApagada]] })
    paraVarias.conCafeAgotado = await paquete({ productos: [[desactivada, cafeAgotado]] })

    customerId = (await prisma.customer.create({ data: { venueId, phone: TELEFONO, firstName: 'Ana' }, select: { id: true } })).id
    // La sesión que deja «Entrar» con el teléfono probado por WhatsApp.
    sesion = generateCustomerSession({
      sub: customerId,
      venueId,
      v: 0,
      contactos: [{ tipo: 'PHONE', valor: TELEFONO, metodo: 'WHATSAPP', probadoEn: Date.now() }],
    })
    // «Nadie», encendida, sin horario (siempre abierta) y con una caja que cobra folios vista hace un momento.
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId,
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        lastToPayPollAt: new Date(),
      },
    })
    clearPublicMenuCache()
  })

  afterAll(async () => {
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    const ambos = { venueId: { in: [venueId, otroVenueId!] } }
    await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } }))
    await step(() => prisma.activityLog.deleteMany({ where: ambos }))
    await step(() => prisma.onlineOrder.deleteMany({ where: ambos }))
    // Antes que los paquetes: un renglón lo referencia con RESTRICT.
    await step(() => prisma.orderItem.deleteMany({ where: { order: ambos } }))
    await step(() => prisma.order.deleteMany({ where: ambos }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: ambos } }))
    await step(() => prisma.creditPack.deleteMany({ where: ambos }))
    await step(() => prisma.product.deleteMany({ where: ambos }))
    await step(() => prisma.menuCategory.deleteMany({ where: ambos }))
    await step(() => prisma.customer.deleteMany({ where: ambos }))
    await step(() => prisma.onlineOrderingSettings.deleteMany({ where: ambos }))
    await step(() => prisma.venue.deleteMany({ where: { id: { in: [venueId!, otroVenueId!] } } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('shake $100 + paquete $1,000: total $1,100, subtotalSinPaquetes $100, el paquete con su lineIndex', async () => {
    const q = await quoteCart(
      venueId!,
      [
        { productId: shakeId, quantity: 1 },
        { creditPackId: packId, quantity: 1 },
      ],
      { customerId },
    )
    expect(q.ok).toBe(true)
    expect(q.issues).toEqual([])
    expect(q.total.toFixed(2)).toBe('1100.00')
    expect(q.subtotal.toFixed(2)).toBe('1100.00')
    expect(q.subtotalSinPaquetes.toFixed(2)).toBe('100.00')
    expect(q.lines).toEqual([expect.objectContaining({ productId: shakeId, lineIndex: 0 })])
    expect(q.packs).toEqual([expect.objectContaining({ lineIndex: 1, creditPackId: packId, name: '10 clases' })])
    expect(q.packs[0].unitPrice.toFixed(2)).toBe('1000.00')
    expect(q.packs[0].lineTotal.toFixed(2)).toBe('1000.00')
    // La foto trae la factura de cada producto y nunca la titular (la pone el pedido).
    expect(q.packs[0].snapshot).toMatchObject({ v: 1, creditPackId: packId, price: '1000.00', currency: 'MXN', validityDays: 30 })
    expect(q.packs[0].snapshot.items).toHaveLength(2)
    for (const i of q.packs[0].snapshot.items) {
      expect(i).toMatchObject({ quantity: 10, satProductKey: '86132000', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' })
    }
    expect(JSON.stringify(q.packs[0].snapshot)).not.toMatch(/titular|customerId/)
  })

  it.each(['clases sin clave: la del giro', 'la clave sólo en la categoría', 'una con su clave y otra sin unidad, que sale igual'])(
    '%s → se vende, y su foto trae la clave y la unidad con que se facturaría',
    async caso => {
      const [creditPackId, claves] = claveResuelta[caso]
      const q = await quoteCart(venueId!, [{ creditPackId, quantity: 1 }], { customerId })
      expect(q.issues).toEqual([])
      for (const i of q.packs[0].snapshot.items) expect(i).toMatchObject(claves)
    },
  )

  it('sólo el paquete también se cotiza', async () => {
    const q = await quoteCart(venueId!, [{ creditPackId: packId, quantity: 1 }], { customerId })
    expect(q).toMatchObject({ ok: true, lines: [], issues: [] })
    expect(q.total.toFixed(2)).toBe('1000.00')
    expect(q.subtotalSinPaquetes.toFixed(2)).toBe('0.00')
  })

  it('sin sesión → PACK_NEEDS_SESSION en su renglón y ok=false', async () => {
    const q = await quoteCart(venueId!, [
      { productId: shakeId, quantity: 1 },
      { creditPackId: packId, quantity: 1 },
    ])
    expect(q.ok).toBe(false)
    expect(q.issues).toEqual([{ code: 'PACK_NEEDS_SESSION', lineIndex: 1, message: 'Para comprar un paquete, entra a tu cuenta.' }])
    expect(q.packs).toEqual([])
  })

  it('sin sesión no lee los paquetes ni abre su transacción; con sesión, una', async () => {
    const abrir = jest.spyOn(prisma, '$transaction')
    try {
      const sinSesion = await quoteCart(venueId!, [{ creditPackId: packId, quantity: 1 }])
      expect(sinSesion.issues.map(i => i.code)).toEqual(['PACK_NEEDS_SESSION'])
      expect(abrir).not.toHaveBeenCalled()
      expect((await quoteCart(venueId!, [{ creditPackId: packId, quantity: 1 }], { customerId })).ok).toBe(true)
      expect(abrir).toHaveBeenCalledTimes(1)
    } finally {
      abrir.mockRestore()
    }
  })

  it('tienda en «Mi equipo» → PACK_NADIE_ONLY', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { requiresAcceptance: true } })
    try {
      const q = await quoteCart(venueId!, [{ creditPackId: packId, quantity: 1 }], { customerId })
      expect(q.ok).toBe(false)
      expect(q.issues).toEqual([{ code: 'PACK_NADIE_ONLY', lineIndex: 0, message: 'Esta tienda todavía no vende paquetes.' }])
    } finally {
      await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { requiresAcceptance: false } })
    }
  })

  it.each([
    'inactivo',
    'maxPerCustomer',
    'de otro negocio',
    'precio 0',
    'otra moneda',
    'productos con distinta clave SAT',
    'una clase con la clave en blanco',
    'clases sin clave en categorías de clave distinta',
    'una clase con su clave y otra con la del giro',
    'productos con distinta unidad',
    'productos con distinto IVA',
    'IVA del 8 %',
    'IVA bloqueado',
    'una de sus clases no acepta paquetes de créditos',
    'una de sus clases está archivada',
    'una de sus clases está desactivada',
    'uno de sus servicios está desactivado',
    'uno de sus eventos está desactivado',
    'ninguna de las clases de un renglón se puede usar',
  ])('paquete %s → PACK_UNAVAILABLE en su renglón', async caso => {
    const q = await quoteCart(
      venueId!,
      [
        { productId: shakeId, quantity: 1 },
        { creditPackId: noVendibles[caso], quantity: 1 },
      ],
      { customerId },
    )
    expect(q.ok).toBe(false)
    expect(q.issues).toEqual([{ code: 'PACK_UNAVAILABLE', lineIndex: 1, message: 'Este paquete ya no está a la venta.' }])
    expect(q.packs).toEqual([])
  })

  it('un producto agotado hoy (apagado en la lista de productos) no saca su paquete: sale en la carta y se cotiza como siempre', async () => {
    const q = await quoteCart(venueId!, [{ creditPackId: conCafeAgotado, quantity: 1 }], { customerId })
    expect(q).toMatchObject({ ok: true, issues: [], packs: [{ creditPackId: conCafeAgotado }] })
    clearPublicMenuCache()
    expect((await getPublicMenu(venueId!)).paquetes?.map(p => p.id)).toContain(conCafeAgotado)
    // La lista de reservas sí pide todo activo (hz:3a184f5b:D5): son dos reglas a propósito.
    expect((await getAvailablePacks(venueId!)).map(p => p.id)).not.toContain(conCafeAgotado)
  })

  // hz:cf6cbc51:D5: un renglón que sirve para varias clases, con un solo total.
  it('tienda: la cotización dice para qué sirve, y si la DUEÑA cambia Yin por Prenatal al mismo precio, la lista cambia', async () => {
    const cotizado = async (creditPackId: string) => (await cotizarPorLaRuta([{ creditPackId, quantity: 1 }])).body.data.packs[0]
    const visto = await cotizado(paraVarias.unRenglon)
    // Sólo las que hoy se pueden usar, por su nombre.
    expect(visto.packContents).toEqual({ sessions: 10, unlimited: false, validityDays: 30, goodFor: ['Clase yin', 'Clase yoga'] })
    // Con otro renglón no va: «20 sesiones · sirve para Yin y Yoga» sería falso para las 10 de Pilates.
    expect((await cotizado(paraVarias.dosRenglones)).packContents).toEqual({ sessions: 20, unlimited: false, validityDays: 30 })

    await prisma.creditPackItemProduct.updateMany({
      where: { productId: clases.yin, creditPackItem: { creditPackId: paraVarias.unRenglon } },
      data: { productId: clases.prenatal },
    })
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date() } })
    const r = await request(app)
      .post(`/venues/${SLUG}/ordering/orders`)
      .set('Authorization', `Bearer ${sesion}`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .send({
        items: [{ creditPackId: paraVarias.unRenglon, quantity: 1, packVersion: visto.packVersion }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '1000.00',
        customer: { name: 'Ana' },
      })
    // El precio es el mismo: lo que le dice a la ALUMNA qué cambió es la lista.
    expect(r.body).toMatchObject({
      code: 'PACK_CHANGED',
      details: { quote: { total: 1000, packs: [{ packContents: { goodFor: ['Clase prenatal', 'Clase yoga'] } }] } },
    })
  })

  it('tienda: la foto con que se vende lleva TODAS las clases del renglón, también la que hoy está apagada', async () => {
    const q = await quoteCart(venueId!, [{ creditPackId: paraVarias.dosRenglones, quantity: 1 }], { customerId })
    const factura = { quantity: 10, satProductKey: '86132000', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' }
    expect(q.packs[0].snapshot.items.find(i => i.productId === clases.yoga)).toEqual({
      productId: clases.yoga,
      ...factura,
      alsoProductIds: [clases.yin],
    })
    const conApagada = await quoteCart(venueId!, [{ creditPackId: paraVarias.unRenglon, quantity: 1 }], { customerId })
    expect(conApagada.packs[0].snapshot.items[0].alsoProductIds).toContain(clases.desactivada)
  })

  it('tienda: una clase ADICIONAL con otro IVA no se vende; un producto común agotado sí', async () => {
    const cotizar = (creditPackId: string) => quoteCart(venueId!, [{ creditPackId, quantity: 1 }], { customerId })
    for (const caso of ['conExenta', 'conExentaApagada']) {
      expect((await cotizar(paraVarias[caso])).issues.map(i => i.code)).toEqual(['PACK_UNAVAILABLE'])
    }
    // Su clase está desactivada; el café agotado (apagado por un rato) lo mantiene a la venta, y es lo único que nombra.
    expect(await cotizar(paraVarias.conCafeAgotado)).toMatchObject({ ok: true, issues: [], packs: [{ goodFor: ['Clase cafe-agotado'] }] })
  })

  it('el mismo paquete dos veces → PACK_DUPLICATE en el segundo renglón (lineIndex 2)', async () => {
    const q = await quoteCart(
      venueId!,
      [
        { productId: shakeId, quantity: 1 },
        { creditPackId: packId, quantity: 1 },
        { creditPackId: packId, quantity: 1 },
      ],
      { customerId },
    )
    expect(q.ok).toBe(false)
    expect(q.issues).toEqual([{ code: 'PACK_DUPLICATE', lineIndex: 2, message: 'Este paquete ya está en tu carrito.' }])
    expect(q.packs.map(p => p.lineIndex)).toEqual([1])
  })

  it('toQuoteSnapshot / fromQuoteSnapshot conservan los paquetes con su foto', async () => {
    const q = await quoteCart(
      venueId!,
      [
        { creditPackId: packId, quantity: 1 },
        { productId: shakeId, quantity: 2 },
      ],
      { customerId },
    )
    const foto = JSON.parse(JSON.stringify(toQuoteSnapshot(q))) // como la guarda el borrador (JSON)
    expect(foto.packs).toEqual([
      { lineIndex: 0, creditPackId: packId, name: '10 clases', unitPrice: '1000', lineTotal: '1000', snapshot: q.packs[0].snapshot },
    ])
    const vuelta = fromQuoteSnapshot(foto)
    expect(vuelta.total.toFixed(2)).toBe('1200.00')
    expect(vuelta.packs).toHaveLength(1)
    expect(vuelta.packs![0].lineTotal.toFixed(2)).toBe('1000.00')
    expect(vuelta.packs![0].snapshot).toEqual(q.packs[0].snapshot)
    expect(vuelta.lines).toEqual([expect.objectContaining({ productId: shakeId, quantity: 2, lineIndex: 1 })])
  })

  it('un carrito sin paquetes cotiza como antes: sin `packs` en la foto ni en la respuesta pública', async () => {
    const q = await quoteCart(venueId!, [{ productId: shakeId, quantity: 2 }])
    expect(q).toMatchObject({ ok: true, packs: [], issues: [] })
    expect(q.total.toFixed(2)).toBe('200.00')
    expect(q.subtotalSinPaquetes.toFixed(2)).toBe('200.00')
    expect(toQuoteSnapshot(q)).not.toHaveProperty('packs')
    expect(fromQuoteSnapshot(toQuoteSnapshot(q))).not.toHaveProperty('packs')
    expect(toPublicQuote(q)).not.toHaveProperty('packs')
  })

  it('POST /quote con sesión y un paquete → ok, con packs[0].lineTotal = 1000 (number) y sin la foto', async () => {
    const r = await cotizarPorLaRuta([
      { productId: shakeId, quantity: 1 },
      { creditPackId: packId, quantity: 1 },
    ])
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ ok: true, issues: [], subtotal: 1100, total: 1100 })
    expect(r.body.data.packs).toEqual([
      {
        lineIndex: 1,
        creditPackId: packId,
        name: '10 clases',
        unitPrice: 1000,
        lineTotal: 1000,
        packVersion: expect.stringMatching(/^[0-9a-f]{16}$/),
        packContents: { sessions: 20, unlimited: false, validityDays: 30 },
      },
    ])
  })

  // hz:79185340:D6: «Contar los días desde la primera clase reservada» viaja en la foto, cambia la versión y la tienda lo enseña.
  it('D6: con el interruptor → la foto lo lleva, packContents dice startsOnFirstClass y la versión cambia', async () => {
    const normal = (await cotizarPorLaRuta([{ creditPackId: packId, quantity: 1 }])).body.data.packs[0]
    await prisma.creditPack.update({ where: { id: packId }, data: { validityStartsOnFirstClass: true } })
    try {
      const r = await cotizarPorLaRuta([{ creditPackId: packId, quantity: 1 }])
      expect(r.body.data.packs[0].packContents).toEqual({
        sessions: 20,
        unlimited: false,
        validityDays: 30,
        startsOnFirstClass: true,
        // hz:05efe1a4:D2: con esto el carrito dice «desde tu primera clase» o «desde tu primera cita».
        productTypes: ['CLASS'],
      })
      expect(r.body.data.packs[0].packVersion).not.toBe(normal.packVersion)
      const q = await quoteCart(venueId!, [{ creditPackId: packId, quantity: 1 }], { customerId })
      expect(q.packs[0].snapshot).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: true })
    } finally {
      await prisma.creditPack.update({ where: { id: packId }, data: { validityStartsOnFirstClass: false } })
    }
    expect(normal.packContents).toEqual({ sessions: 20, unlimited: false, validityDays: 30 })
  })

  it('POST /quote sin sesión → el aviso PACK_NEEDS_SESSION en el renglón del paquete', async () => {
    const r = await cotizarPorLaRuta([{ creditPackId: packId, quantity: 1 }], false)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ ok: false, issues: [{ code: 'PACK_NEEDS_SESSION', lineIndex: 0 }] })
  })

  it('la ruta exige un producto o un paquete por renglón (nunca los dos) y el paquete de uno en uno', async () => {
    const dos = await cotizarPorLaRuta([{ productId: shakeId, creditPackId: packId, quantity: 1 }])
    expect(dos.status).toBe(400)
    expect(dos.text).toContain('Cada renglón lleva un producto o un paquete')
    const ninguno = await cotizarPorLaRuta([{ quantity: 1 }])
    expect(ninguno.status).toBe(400)
    const doble = await cotizarPorLaRuta([{ creditPackId: packId, quantity: 2 }])
    expect(doble.status).toBe(400)
    expect(doble.text).toContain('Un paquete se compra de uno en uno')
  })

  it('POST /orders con sesión y un paquete → crea el folio (prepararPedido recibe la sesión)', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date() } })
    const q = await cotizarPorLaRuta([{ creditPackId: packId, quantity: 1 }])
    const r = await request(app)
      .post(`/venues/${SLUG}/ordering/orders`)
      .set('Authorization', `Bearer ${sesion}`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .send({
        items: [
          { productId: shakeId, quantity: 1 },
          { creditPackId: packId, quantity: 1, packVersion: q.body.data.packs[0].packVersion },
        ],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '1100.00',
        customer: { name: 'Ana' },
      })
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ replay: false, orderNumber: expect.any(String), total: '1100.00' })
    const order = await prisma.order.findUniqueOrThrow({ where: { id: r.body.data.orderId }, select: { customerId: true, venueId: true } })
    expect(order).toEqual({ customerId, venueId })
  })

  it.each([
    { interruptor: 'Acepta paquetes de créditos', campo: 'allowCreditRedemption' },
    { interruptor: 'Disponible', campo: 'active' },
  ])(
    'el dueño apaga «$interruptor» de una de sus clases entre cotizar y pedir → 400 con PACK_UNAVAILABLE, sin folio',
    async ({ campo }) => {
      await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date() } })
      const { packVersion } = (await cotizarPorLaRuta([{ creditPackId: packId, quantity: 1 }])).body.data.packs[0]
      const { productId } = await prisma.creditPackItem.findFirstOrThrow({ where: { creditPackId: packId }, select: { productId: true } })
      await prisma.product.update({ where: { id: productId }, data: { [campo]: false } })
      try {
        const antes = await prisma.order.count({ where: { venueId: venueId! } })
        const r = await request(app)
          .post(`/venues/${SLUG}/ordering/orders`)
          .set('Authorization', `Bearer ${sesion}`)
          .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
          .send({
            items: [{ creditPackId: packId, quantity: 1, packVersion }],
            paymentMode: 'PAY_AT_PICKUP',
            expectedTotal: '1000.00',
            customer: { name: 'Ana' },
          })
        expect(r.status).toBe(400)
        expect(r.body).toMatchObject({ code: 'CART_INVALID', details: { issues: [{ code: 'PACK_UNAVAILABLE', lineIndex: 0 }] } })
        expect(await prisma.order.count({ where: { venueId: venueId! } })).toBe(antes)
      } finally {
        await prisma.product.update({ where: { id: productId }, data: { [campo]: true } })
      }
    },
  )

  it('POST /orders sin sesión y con un paquete → 400 PACK_NEEDS_SESSION (Task 7: antes de cotizar), sin folio', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date() } })
    const antes = await prisma.order.count({ where: { venueId: venueId! } })
    const r = await request(app)
      .post(`/venues/${SLUG}/ordering/orders`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .send({
        items: [{ creditPackId: packId, quantity: 1 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '1000.00',
        customer: { name: 'Ana' },
      })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'PACK_NEEDS_SESSION' })
    expect(await prisma.order.count({ where: { venueId: venueId! } })).toBe(antes)
  })
})
