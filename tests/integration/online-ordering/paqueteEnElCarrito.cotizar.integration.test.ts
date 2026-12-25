/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: lo que ya pagó con su paquete sale en $0 en el carrito de la tienda. Por la ruta de
 * verdad (`POST …/quote`), con la sesión de la clienta. Aquí nada se gasta. La cuenta pura, en `cubrir.test.ts`.
 *
 * Shake de $95 con proteína de $20 y jugo de $80. Dos relojes: la hora de la salida dice qué se vende; qué créditos valen, la de ahora.
 */
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))

import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { aplicarBeneficiosEnTx, type EleccionDeBeneficios, SIMULACION } from '@/services/online-ordering/beneficios.service'
import { crearCuentaDelPedidoEnTx, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import { type CartItemInput, cubrir, quoteCart } from '@/services/online-ordering/quote.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ADMITE_SALIDAS, H, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(90_000)

const enHoras = (n: number) => new Date(Date.now() + n * H)

describe('Créditos en el carrito: cotizar (integración, base real)', () => {
  // Antes de `mundoDeSalida`: los saldos apuntan a los productos y su limpieza corre después de ésta.
  afterAll(async () => {
    Object.assign(SIMULACION, original)
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.order.deleteMany(v)
    await prisma.couponCode.deleteMany({ where: { discount: { venueId: m.venueId } } })
    await prisma.discount.deleteMany(v)
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.creditPack.deleteMany(v)
  })
  const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
  const m = mundoDeSalida({ clave: 'creditos' })
  type Clienta = Awaited<ReturnType<typeof m.conTelefono>>
  let ana: Clienta
  let shake: string
  let jugo: string
  let agua: string
  let categoryId: string
  let proteina: string
  let packId: string

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const cotizar = async (items: object[], extra: object = { usarPaquetes: true }, sesion: string | null = ana.sesion) => {
    const r = request(app).post(`/venues/${m.slug}/ordering/quote`)
    const res = await (sesion ? r.set('Authorization', `Bearer ${sesion}`) : r).send({ items, ...extra })
    expect(res.status).toBe(200)
    return res.body.data
  }
  const conProteina = (quantity = 1, extra: object = {}) => ({
    productId: shake,
    quantity,
    modifiers: [{ modifierId: proteina }],
    ...extra,
  })

  /** La cuenta de verdad que nace de esos renglones; con `eleccion`, con sus beneficios como al pedir (estricto). */
  async function cuenta(items: CartItemInput[], porRenglon: Map<number, number>, eleccion?: EleccionDeBeneficios) {
    const quote = cubrir(await quoteCart(m.venueId, items), porRenglon)
    const folio = `itest-${cuid()}`
    const hecha = await withDeadlockRetry(
      async tx => {
        const { orderId } = await crearCuentaDelPedidoEnTx(tx, {
          venueId: m.venueId,
          externalId: folio,
          orderNumber: folio,
          quote: toQuoteSnapshot(quote),
          customer: { name: 'Clienta ITEST', phone: null, email: null },
          customerId: ana.id,
          note: null,
          paymentMode: 'PAY_AT_PICKUP',
        })
        const r = eleccion && (await aplicarBeneficiosEnTx(tx, { venueId: m.venueId, orderId, customerId: ana.id, eleccion }))
        return { orderId, total: r && Number(r.total) }
      },
      { etiqueta: 'itest.cuentaCubierta' },
    )
    return { ...hecha, folio }
  }
  /** Cotiza con esos beneficios y comprueba que la cuenta de verdad cobra lo mismo. */
  async function cotizarYPedir(items: CartItemInput[], beneficios: EleccionDeBeneficios = {}) {
    const q = await cotizar(items, { usarPaquetes: true, beneficios })
    expect(q).toMatchObject({ ok: true, beneficios: { calculados: true }, descartados: [] })
    const cubiertas = new Map<number, number>(q.lines.flatMap((l: any) => (l.conPaquete ? [[l.lineIndex, l.conPaquete.unidades]] : [])))
    expect((await cuenta(items, cubiertas, beneficios)).total).toBe(q.total)
    return q
  }

  /** Una compra suya con `cantidad` créditos; `cubre` = los productos que paga el mismo saldo. */
  async function compra(
    cantidad: number,
    o: { cubre?: string[] } & Pick<Prisma.CreditPackPurchaseUncheckedCreateInput, 'expiresAt' | 'daysFromFirstClass'> = {},
  ) {
    const { cubre = [shake], ...datos } = o
    const [productId, ...otras] = cubre
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId: m.venueId,
        customerId: ana.id,
        creditPackId: packId,
        amountPaid: 950,
        ...datos,
        itemBalances: {
          create: {
            productId,
            originalQuantity: cantidad,
            remainingQuantity: cantidad,
            alsoCovers: { create: otras.map(id => ({ productId: id })) },
          },
        },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    return { purchaseId: c.id, balanceId: c.itemBalances[0].id }
  }

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    categoryId = (await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: `barra-${m.RUN}` } })).id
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
            categoryId,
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
    agua = await bebida('Agua', 15)
    packId = (await prisma.creditPack.create({ data: { venueId: m.venueId, name: '10 shakes', price: 950 }, select: { id: true } })).id
    await prisma.loyaltyConfig.create({
      // Cada punto vale $1.
      data: { venueId: m.venueId, active: true, stampsEnabled: true, stampsRequired: 7, redemptionRate: 1, minPointsRedeem: 1 },
    })
  })

  // Cada caso con su propia clienta: los paquetes del anterior no estorban.
  beforeEach(async () => {
    // Aquí se mide QUÉ se cotiza, no la velocidad (como en `cotizacion.integration.test.ts`).
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    ana = await m.conTelefono()
  })

  it('🔴 un shake con proteína y 10 créditos: sólo la proteína, y dice cuántos le quedan. No gasta nada', async () => {
    const { balanceId } = await compra(10)
    const q = await cotizar([conProteina()])
    expect(q.lines).toEqual([expect.objectContaining({ unitPrice: 95, lineTotal: 20, conPaquete: { unidades: 1, quedan: 9 } })])
    expect(q).toMatchObject({ ok: true, subtotal: 20, total: 20, beneficios: { calculados: true } })
    expect(await prisma.creditItemBalance.findUnique({ where: { id: balanceId } })).toMatchObject({ remainingQuantity: 10 })
    expect(await prisma.creditTransaction.count({ where: { customerId: ana.id } })).toBe(0)
  })

  it('«págalo aparte»: a precio de lista, y dice cuántas unidades podría cubrir con lo que sobra', async () => {
    await compra(3)
    const uno = await cotizar([conProteina(1, { aparte: true })])
    expect(uno.lines[0]).toMatchObject({ lineTotal: 115, podrias: 1 })
    expect(uno.lines[0]).not.toHaveProperty('conPaquete')
    expect(uno.total).toBe(115)

    // Lo que recibiría si no fuera aparte, con el carrito en su orden: va primero, así que los suyos salen antes.
    const dos = await cotizar([conProteina(2, { aparte: true }), conProteina(2)])
    expect(dos.lines).toMatchObject([
      { lineTotal: 230, podrias: 2 },
      { lineTotal: 40, conPaquete: { unidades: 2, quedan: 1 } },
    ])
    const alReves = await cotizar([conProteina(2), conProteina(2, { aparte: true })])
    expect(alReves.lines[1]).toMatchObject({ lineTotal: 230, podrias: 1 })

    const sinSobra = await cotizar([conProteina(3), conProteina(1, { aparte: true })])
    expect(sinSobra.lines[1]).not.toHaveProperty('podrias')
  })

  it('🔴 un crédito y dos renglones: al pagar aparte el primero, el crédito pasa al otro y el primero todavía puede volver a usarlo', async () => {
    await compra(1)
    expect((await cotizar([conProteina(1, { aparte: true }), conProteina()])).lines).toMatchObject([
      { lineTotal: 115, podrias: 1 },
      { lineTotal: 20, conPaquete: { unidades: 1, quedan: 0 } },
    ])
  })

  it('dos renglones y un crédito: uno cubierto; `quedan` es lo que sobra tras todo el carrito y suma sus paquetes', async () => {
    await compra(1)
    const q = await cotizar([conProteina(), conProteina()])
    expect(q.lines).toMatchObject([{ lineTotal: 20, conPaquete: { unidades: 1, quedan: 0 } }, { lineTotal: 115 }])
    expect(q.lines[1]).not.toHaveProperty('conPaquete')
    expect(q.total).toBe(135)

    await compra(5)
    const conDos = await cotizar([conProteina(2), conProteina()])
    expect(conDos.lines.map((l: any) => l.conPaquete)).toEqual([
      { unidades: 2, quedan: 3 },
      { unidades: 1, quedan: 3 },
    ])
  })

  it('el pedido mínimo se mide con el precio de lista: $115 pasan el mínimo de $100 aunque sólo pague $20', async () => {
    await compra(1)
    await m.ajustar({ minOrderAmount: 100 })
    try {
      expect(await cotizar([conProteina()])).toMatchObject({ ok: true, total: 20, issues: [] })
      // Si no llega, el carrito enseña lo cubierto igual: no cambia de precio al agregar lo que falta.
      await m.ajustar({ minOrderAmount: 200 })
      expect(await cotizar([conProteina()])).toMatchObject({ ok: false, total: 20, issues: [{ code: 'BELOW_MINIMUM' }] })
    } finally {
      await m.ajustar({ minOrderAmount: 0 })
    }
  })

  describe('con un premio de «producto gratis»', () => {
    async function premio(parts?: object[]) {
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
          ...(parts && { parts: parts as Prisma.InputJsonValue }),
        },
      })
      return id
    }

    it.each([
      ['de los de antes', false],
      ['de una parte: algo de la barra', true],
    ])('🔴 cae en la unidad que paga, no en la cubierta · %s', async (_caso, conPartes) => {
      await compra(1)
      const barra = { tipo: 'CATEGORIA', categoryId, nombre: 'Barra', productIds: [shake, jugo, agua] }
      const premioId = await premio(conPartes ? [barra] : undefined)
      // Del shake cubierto sólo paga $20 de proteína, que no es la pieza: regala el agua de $15.
      const conAgua = await cotizar([{ productId: agua, quantity: 1 }, conProteina()], { usarPaquetes: true, beneficios: { premioId } })
      expect(conAgua).toMatchObject({ subtotal: 35, total: 20, aplicados: [{ tipo: 'PREMIO', monto: 15, lineIndex: 0 }] })

      const q = await cotizar([{ productId: jugo, quantity: 1 }, conProteina(2)], { usarPaquetes: true, beneficios: { premioId } })
      expect(q.lines[1]).toMatchObject({ lineTotal: 135, conPaquete: { unidades: 1, quedan: 0 } })
      // $80 + $135 − el shake que sí se cobra. Y apunta a SU renglón del carrito, aunque en la cuenta sean dos.
      expect(q).toMatchObject({ subtotal: 215, total: 120, aplicados: [{ tipo: 'PREMIO', monto: 95, lineIndex: 1 }] })
      expect(q.oferta.premio).toMatchObject({ id: premioId, lineIndex: 1 })
    })

    it('con todo cubierto no se ofrece: los extras no son la pieza', async () => {
      await compra(2)
      await premio()
      const q = await cotizar([conProteina(2)])
      expect(q).toMatchObject({ total: 40, beneficios: { calculados: true } })
      expect(q.oferta.premio).toBeNull()
    })
  })

  describe('con un 2×1 automático: lo cubierto cuenta como comprado, y el regalo cae en lo que paga', () => {
    /** Sólo para esta clienta: el 2×1 no se cruza con los demás casos. */
    async function dosPorUno(getItemIds: string[]) {
      const { id: customerGroupId } = await prisma.customerGroup.create({ data: { venueId: m.venueId, name: `2x1-${cuid()}` } })
      await prisma.customer.update({ where: { id: ana.id }, data: { customerGroupId } })
      await prisma.discount.create({
        data: {
          venueId: m.venueId,
          name: '2×1',
          type: 'PERCENTAGE',
          value: 100,
          scope: 'QUANTITY',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          buyItemIds: [shake],
          getItemIds,
          customerGroupId,
          isAutomatic: true,
          active: true,
        },
      })
    }

    it.each([
      { shakes: 2, creditos: 0, paga: 95 },
      { shakes: 2, creditos: 1, paga: 0 },
      { shakes: 4, creditos: 2, paga: 0 },
      { shakes: 3, creditos: 1, paga: 95 },
      { shakes: 2, creditos: 2, paga: 0 },
    ])('🔴 $shakes shakes con $creditos créditos: paga $$paga', async ({ shakes, creditos, paga }) => {
      if (creditos) await compra(creditos)
      await dosPorUno([shake])
      const q = await cotizarYPedir([{ productId: shake, quantity: shakes }])
      const porPagar = (shakes - creditos) * 95
      expect(q).toMatchObject({ subtotal: porPagar, total: paga })
      expect(q.aplicados.map((x: any) => x.monto)).toEqual(porPagar > paga ? [porPagar - paga] : [])
    })

    it('«compra un shake, llévate un jugo»: con el shake cubierto, el jugo sale gratis', async () => {
      await compra(1)
      await dosPorUno([jugo])
      const q = await cotizarYPedir([
        { productId: shake, quantity: 1 },
        { productId: jugo, quantity: 1 },
      ])
      expect(q).toMatchObject({ subtotal: 80, total: 0, aplicados: [{ monto: 80 }] })
    })
  })

  describe('con cupón o puntos: sólo rebajan lo que falta, y nunca queda en negativo', () => {
    // Dos shakes con proteína y un crédito: faltan $135 de los $230.
    it.each([
      [10, 121.5],
      [100, 0],
    ])('un cupón del %d %%: paga $%d', async (value, total) => {
      await compra(1)
      const code = `CRED${value}${m.RUN}`.toUpperCase()
      await prisma.discount.create({
        data: {
          venueId: m.venueId,
          name: 'Cupón',
          type: 'PERCENTAGE',
          value,
          scope: 'ORDER',
          isAutomatic: false,
          active: true,
          couponCodes: { create: { code } },
        },
      })
      expect(await cotizarYPedir([conProteina(2)], { cupon: code })).toMatchObject({
        subtotal: 135,
        total,
        aplicados: [{ tipo: 'CUPON', monto: 135 - total }],
      })
    })

    it.each([
      [50, 85],
      [500, 0],
    ])('%d puntos de $1: paga $%d', async (puntos, total) => {
      await compra(1)
      await prisma.customer.update({ where: { id: ana.id }, data: { loyaltyPoints: 500 } })
      const q = await cotizarYPedir([conProteina(2)], { puntos })
      expect(q).toMatchObject({ subtotal: 135, total, aplicados: [{ tipo: 'PUNTOS', monto: 135 - total }] })
      // Sólo se queman los que caben en lo que falta.
      expect(await prisma.customer.findUnique({ where: { id: ana.id } })).toMatchObject({ loyaltyPoints: 500 - (135 - total) })
    })
  })

  it('🔴 una tienda que no manda `usarPaquetes` recibe lo de siempre, tenga créditos o no; `conPaquete` no se le cree', async () => {
    const items = [conProteina(2), { productId: jugo, quantity: 1 }]
    const sinPaquete = await cotizar(items, {})
    await compra(10)
    expect(await cotizar(items, {})).toEqual(sinPaquete)
    expect(await cotizar(items, { usarPaquetes: false })).toEqual(sinPaquete)
    expect(await cotizar([conProteina(2, { conPaquete: 2 }), items[1]], {})).toEqual(sinPaquete)
    expect(sinPaquete).toMatchObject({ total: 310 })
    // Con `usarPaquetes` tampoco: lo decide el SERVIDOR, y aquí alcanza para los dos.
    expect((await cotizar([conProteina(2, { conPaquete: 1 })])).lines[0].conPaquete).toEqual({ unidades: 2, quedan: 8 })
  })

  it('sin sesión, o con sesión y sin créditos, `usarPaquetes` no cambia nada', async () => {
    const items = [conProteina()]
    expect(await cotizar(items, { usarPaquetes: true })).toEqual(await cotizar(items, {}))
    await compra(10)
    expect(await cotizar(items, { usarPaquetes: true }, null)).toEqual(await cotizar(items, {}, null))
  })

  it('un paquete de «shake o jugo» no paga el jugo si sus créditos están apagados, ni le quita el crédito al shake', async () => {
    await compra(1, { cubre: [shake, jugo] })
    const items = [{ productId: jugo, quantity: 1 }, conProteina(), { productId: jugo, quantity: 1, aparte: true }]
    expect((await cotizar(items)).lines).toMatchObject([{ lineTotal: 0, conPaquete: { unidades: 1, quedan: 0 } }, { lineTotal: 115 }, {}])
    await compra(1, { cubre: [shake, jugo] })
    await prisma.product.update({ where: { id: jugo }, data: { allowCreditRedemption: false } })
    try {
      const { lines } = await cotizar(items)
      expect(lines).toMatchObject([{ lineTotal: 80 }, { lineTotal: 20, conPaquete: { unidades: 1, quedan: 1 } }, { lineTotal: 80 }])
      expect(lines[0]).not.toHaveProperty('conPaquete')
      expect(lines[2]).not.toHaveProperty('podrias')
    } finally {
      await prisma.product.update({ where: { id: jugo }, data: { allowCreditRedemption: true } })
    }
  })

  it('si los beneficios no se alcanzan a calcular, lo cubierto se conserva', async () => {
    await compra(10)
    SIMULACION.global = 0
    const q = await cotizar([conProteina()])
    expect(q).toMatchObject({ total: 20, beneficios: { calculados: false } })
    expect(q.lines[0]).toMatchObject({ lineTotal: 20, conPaquete: { unidades: 1, quedan: 9 } })
  })

  describe('para la salida de su clase de mañana', () => {
    const paraSuSalida = async () => ({
      usarPaquetes: true,
      salidaCodigo: (await m.reserva(await m.clase(a('08:00')), { customerId: ana.id })).confirmationCode,
    })

    it('🔴 un paquete que hoy vale y vence antes de esa hora sí cubre: se gasta al pedir', async () => {
      await compra(10, { expiresAt: enHoras(0.1) })
      expect((await cotizar([conProteina()], await paraSuSalida())).lines[0]).toMatchObject({ lineTotal: 20, conPaquete: { unidades: 1 } })
    })

    it('🔴 uno «desde la primera clase» que hoy no se puede empezar, pero a esa hora sí, no cubre', async () => {
      const { purchaseId } = await compra(10, { daysFromFirstClass: 30 })
      const pase = await prisma.creditItemBalance.create({
        data: {
          creditPackPurchaseId: purchaseId,
          productId: m.yogaId,
          unlimited: true,
          originalQuantity: 99_999,
          remainingQuantity: 99_999,
        },
      })
      // Su clase es 30 días después de mañana: empezar a contar hoy la dejaría fuera por un día.
      const { id: reservationId } = await m.reserva(await m.clase(a('08:00', 30)), { customerId: ana.id })
      await prisma.creditTransaction.create({
        data: {
          venueId: m.venueId,
          customerId: ana.id,
          creditPackPurchaseId: purchaseId,
          creditItemBalanceId: pase.id,
          type: 'REDEEM',
          quantity: -1,
          reservationId,
        },
      })
      await prisma.$transaction(tx => recalcularVigencia(tx, [purchaseId]))
      const q = await cotizar([conProteina()], await paraSuSalida())
      expect(q).toMatchObject({ ok: true, total: 115 })
      expect(q.lines[0]).not.toHaveProperty('conPaquete')
    })
  })

  describe('la cuenta que nace de esa cotización', () => {
    const crear = async (
      porRenglon: Map<number, number>,
      items = [conProteina(3, { note: 'sin hielo' }), { productId: jugo, quantity: 1 }],
    ) => {
      const { orderId, folio } = await cuenta(items, porRenglon)
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: {
          total: true,
          items: {
            select: {
              externalId: true,
              sequence: true,
              productId: true,
              quantity: true,
              unitPrice: true,
              total: true,
              notes: true,
              creditPackId: true,
              modifiers: { select: { modifierId: true, quantity: true, price: true } },
            },
            orderBy: { externalId: 'asc' },
          },
        },
      })
      return {
        total: Number(order.total),
        items: order.items.map(({ externalId, unitPrice, total, modifiers, ...i }) => ({
          ...i,
          lugar: externalId!.replace(`${folio}-`, ''),
          unitPrice: Number(unitPrice),
          total: Number(total),
          extras: modifiers.map(x => [x.modifierId, x.quantity, Number(x.price)]),
        })),
      }
    }
    const comun = () => ({ sequence: 0, productId: shake, creditPackId: null, extras: [[proteina, 1, 20]] })
    const elJugo = () => ({
      lugar: '1',
      sequence: 1,
      productId: jugo,
      creditPackId: null,
      quantity: 1,
      unitPrice: 80,
      total: 80,
      notes: null,
      extras: [],
    })

    it('🔴 un renglón cubierto en parte son dos: el del paquete en $0 con sus extras, y el que se paga', async () => {
      const { total, items } = await crear(new Map([[0, 2]]))
      expect(items).toEqual([
        { ...comun(), lugar: '0', quantity: 1, unitPrice: 95, total: 115, notes: 'sin hielo' },
        { ...comun(), lugar: '0p', quantity: 2, unitPrice: 0, total: 40, notes: 'Pagado con paquete · sin hielo' },
        elJugo(),
      ])
      expect(total).toBe(235)
      expect(items.reduce((s, i) => s + i.total, 0)).toBe(total)
    })

    it('cubierto completo es uno solo; sin nota, la del paquete va sola', async () => {
      const { total, items } = await crear(new Map([[0, 1]]), [conProteina()])
      expect(items).toEqual([{ ...comun(), lugar: '0p', quantity: 1, unitPrice: 0, total: 20, notes: 'Pagado con paquete' }])
      expect(total).toBe(20)
    })

    it('sin nada cubierto sale exactamente como hoy', async () => {
      const { total, items } = await crear(new Map())
      expect(items).toEqual([{ ...comun(), lugar: '0', quantity: 3, unitPrice: 95, total: 345, notes: 'sin hielo' }, elJugo()])
      expect(total).toBe(425)
    })
  })
})
