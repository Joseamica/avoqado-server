/**
 * hz:a3cf9914:D15 y D23 · la cortesía dada sin red, AL AZAR (semilla fija). Dos meseros tocan cortesías, un %, un fijo y un 100 % con la lista
 * de lo que veían; mientras, la caja agrega, anula, regala, pone y quita descuentos (también a mano), cobra, separa, junta y cancela; y se
 * pierden respuestas (el POST sí llegó) y acuses (el SERVIDOR se reinició). Después de CADA subida, un oráculo mira sólo la base:
 *  - Un toque que ya tenía recibo (de su POST o de la cola) contesta lo mismo, también su «no», y no cambia nada.
 *  - Hecho sin escribir: de lo que veía esa caja no se debe nada, o su cortesía ya les dio a ESOS productos su tope (Codex r6 #4).
 *  - «Por revisar»: no cambió nada y hay algo que revisar. En una cuenta abierta, sólo si pasó a otra cuenta o ya había una rebaja igual.
 *  - Aplicado: sólo toca lo de la lista, y queda completo o topado. Nunca RETRY; la cuenta guardada es la del recálculo.
 * Las escenas sueltas viven en `mobileWriters.atomic`; esto busca la combinación que nadie pensó. Para buscar más:
 *   AZAR_CASOS=600 AZAR_SEMILLA=9 npx jest --selectProjects=integration --testPathPattern cortesiaSinRed.azar
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  applyOrderDiscount,
  cancelOrder,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { compOrderItem, compWholeOrder, recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { applyServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { DESCUENTO_SIN_PENDIENTE } from '@/services/shared/llaveDelDescuentoDeMesa'
import { voidOrderItem } from '@/services/mobile/void-item.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { applyOrderDiscount as descuentoPorLaRuta } from '@/controllers/mobile/order.mobile.controller'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as basePlan from '@/services/access/basePlan.service'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'
import * as guardiaDeCortesia from '@/middlewares/cortesiaPidePermiso.middleware'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(database.pathname)
) {
  throw new Error('This suite requires an explicitly selected isolated local test database.')
}

const CASOS = Number(process.env.AZAR_CASOS ?? 25)
const SEMILLA = Number(process.env.AZAR_SEMILLA ?? 1)
let estado = 1
const azar = () => (estado = (estado * 48271) % 2147483647) / 2147483647
const uno = <T>(xs: readonly T[]): T => xs[Math.floor(azar() * xs.length)]
const cents = (n: unknown) => Math.round(Number(n ?? 0) * 100)

const venueId = `cortesia-azar-${randomUUID()}`
let staffId: string | undefined
const productos: Array<{ id: string; precio: number }> = []
let promotionId: string
let cargoId: string
let selections: Array<{ groupId: string; optionId: string }>
type Tipo = 'COMP' | 'PERCENTAGE' | 'FIXED_AMOUNT'
/** Los descuentos del catálogo; `tope` en centavos (null = sin tope: una cortesía regala los platillos). */
const catalogo: Record<string, { id: string; type: Tipo; value: number; tope: number | null }> = {}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Azar' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Catálogo', slug: 'catalogo' } })
  for (const precio of [100, 50, 33.33, 7.77, 0]) {
    const p = await prisma.product.create({
      data: { venueId, categoryId: categoria.id, name: `Producto ${precio}`, sku: `AZ-${precio}`, price: precio },
    })
    productos.push({ id: p.id, precio })
  }
  const combo = await prisma.promotion.create({
    data: {
      venueId,
      name: 'Combo',
      type: 'BUNDLE',
      pricingMode: 'FIXED_TOTAL',
      priceCents: 9000,
      status: 'PUBLISHED',
      daysOfWeek: [],
      groups: {
        create: [
          { name: 'Plato', displayOrder: 0, options: { create: [{ productId: productos[0].id }] } },
          { name: 'Bebida', displayOrder: 1, options: { create: [{ productId: productos[1].id }] } },
        ],
      },
    },
    include: { groups: { include: { options: true }, orderBy: { displayOrder: 'asc' } } },
  })
  promotionId = combo.id
  selections = combo.groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
  const alta = async (clave: string, type: Tipo, value: number, tope: number | null = null) => {
    const { id } = await prisma.discount.create({ data: { venueId, name: clave, type, value, scope: 'ORDER', maxDiscountAmount: tope } })
    catalogo[clave] = { id, type, value, tope: tope === null ? null : cents(tope) }
  }
  await alta('cortesía sin tope', 'COMP', 100)
  await alta('cortesía hasta $40', 'COMP', 100, 40)
  await alta('cortesía hasta $200', 'COMP', 100, 200)
  await alta('10 %', 'PERCENTAGE', 10)
  await alta('100 %', 'PERCENTAGE', 100)
  await alta('$100 fijo', 'FIXED_AMOUNT', 100)
  const deCategoria = await prisma.discount.create({
    data: { venueId, name: '15 % de la categoría', type: 'PERCENTAGE', value: 15, scope: 'CATEGORY', targetCategoryIds: [categoria.id] },
  })
  catalogo['15 % de la categoría'] = { id: deCategoria.id, type: 'PERCENTAGE', value: 15, tope: null }
  cargoId = (await prisma.serviceCharge.create({ data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10 } })).id
})

beforeEach(() => {
  jest.spyOn(featureAccess, 'hasFeatureAccess').mockResolvedValue({ hasAccess: true } as any)
  jest.spyOn(basePlan, 'venueHasFeatureAccess').mockResolvedValue(true)
  jest.spyOn(tableOwnership, 'isTableOwnershipEnforced').mockResolvedValue(false)
  jest.spyOn(guardiaDeCortesia, 'tieneCortesiaAutorizada').mockReturnValue(true)
})
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  if (!venueId) return
  await prisma.posSyncIntent.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.serviceCharge.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } }) // sin él, `undefined` borraría a todos
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.idempotencyRequest.deleteMany({ where: { organizationId: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

type Toque = { id: string; orderId: string; cual?: string; base: string[]; payload: Record<string, unknown> }

/** Una mesa, dos meseros y una caja: `correr()` hace los pasos y juzga cada subida. Al fallar enseña los pasos. */
async function caso(n: number) {
  estado = SEMILLA * 100_003 + n * 7_919 + 1
  for (let i = 0; i < 5; i++) azar()
  const desde = new Date()
  const pasos: string[] = []
  const colas: Record<string, Toque[]> = { A: [], B: [] }
  const aparatos: Record<string, string> = { A: randomUUID(), B: randomUUID(), caja: randomUUID() }
  const vistas: Record<string, string[]> = {}
  const mesa = await prisma.table.create({ data: { venueId, number: `azar-${randomUUID()}`, capacity: 4, qrCode: randomUUID() } })
  const original = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      tableId: mesa.id,
      subtotal: 0,
      discountAmount: 0,
      taxAmount: 0,
      total: 0,
      remainingBalance: 0,
    },
  })

  const mandar = async (quien: string, id: string, type: 'ADD_ITEMS' | 'APPLY_DISCOUNT', payload: Record<string, unknown>) =>
    (
      await processIntents({
        venueId,
        staffId: staffId!,
        deviceId: aparatos[quien],
        authorizeIntent: () => true,
        intents: [{ id, type, payload }],
      })
    )[0]
  const ronda = () =>
    Array.from({ length: 1 + Math.floor(azar() * 2) }, () => {
      if (azar() < 0.25) return { quantity: 1, promotionRef: { promotionId, promotionInstanceId: randomUUID(), selections } }
      const p = uno(productos)
      return { productId: p.id, quantity: azar() < 0.2 ? 2 : 1, unitPrice: cents(p.precio) }
    })
  /** Las llaves de renglón que el aparato predice para una ronda suya (la de cada pieza en un combo). */
  const llaves = (id: string, items: ReturnType<typeof ronda>) =>
    items.flatMap((x, i) => ('promotionRef' in x ? selections.map(s => `sync:${id}:${i}:g:${s.groupId}`) : [`sync:${id}:${i}`]))

  const cuentas = (soloVivas = false) =>
    prisma.order.findMany({
      where: { venueId, createdAt: { gte: desde }, ...(soloVivas ? { status: { notIn: ['CANCELLED', 'DELETED'] } } : {}) },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        subtotal: true,
        discountAmount: true,
        total: true,
        paidAmount: true,
        remainingBalance: true,
        items: {
          orderBy: { id: 'asc' },
          select: { id: true, externalId: true, total: true, discountAmount: true, orderPromotionId: true, isCortesia: true },
        },
        orderDiscounts: { orderBy: { id: 'asc' }, select: { id: true, discountId: true, amount: true, reparto: true } },
      },
    })
  const foto = async () =>
    JSON.stringify([
      await cuentas(),
      await prisma.discount.findMany({ where: { venueId }, orderBy: { id: 'asc' }, select: { id: true, currentUses: true } }),
    ])
  /** Lo que ya quedó guardado de ese toque, lo haya escrito su POST o la cola. */
  const reciboDe = async (id: string) => {
    const recibo = await prisma.posSyncIntent.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: `http:v1:${id}` } },
      select: { resultJson: true },
    })
    const { outcome, rejection } = (recibo?.resultJson ?? {}) as { outcome?: string; rejection?: { code: string; message: string } }
    return { entro: outcome === 'APPLIED', no: outcome === 'REJECTED' ? rejection! : null }
  }
  type Reparto = {
    base?: string[]
    renglones?: Record<string, number>
    espejo?: boolean
    deValeV7?: boolean
    guardaLoQueCabe?: boolean
  } | null
  /** Lo que esa fila le quita a cada renglón. Una espejo duplica el descuento propio del renglón y la de un vale V7 es sólo reporte. */
  const rebajasDe = (fila: { reparto: unknown }) => {
    const r = fila.reparto as Reparto
    return r?.espejo || r?.deValeV7 ? {} : (r?.renglones ?? {})
  }
  type Cuenta = Awaited<ReturnType<typeof cuentas>>[number]
  type Renglon = Cuenta['items'][number]
  /** Lo que un renglón pone en su cuenta antes de las rebajas: su precio sin su descuento propio (el de un combo ya viene neto). */
  const pone = (r: Renglon) => (r.isCortesia ? 0 : r.orderPromotionId ? cents(r.total) : cents(r.total) - cents(r.discountAmount))
  /** Lo que se debe hoy de un renglón. */
  const debeDe = (c: Cuenta, r: Renglon) => Math.max(0, pone(r) - c.orderDiscounts.reduce((s, f) => s + Number(rebajasDe(f)[r.id] ?? 0), 0))

  /** Con la base y nada más: de lo que ese mesero veía, qué se debe hoy, qué le dio ya ese descuento y qué rebajaría todavía. */
  const loQueVeia = async (t: Toque) => {
    const lista = new Set(t.base)
    const vivas = await cuentas(true)
    const { id, type, value, tope } = catalogo[t.cual!]
    const original = vivas.find(c => c.id === t.orderId)
    const suyas = original?.orderDiscounts.filter(f => f.discountId === id && !(f.reparto as Reparto)?.deValeV7) ?? []
    const vistos = vivas.flatMap(c =>
      c.items.filter(r => lista.has(r.id) || (r.externalId && lista.has(r.externalId))).map(r => ({ c, r })),
    )
    const aqui = vistos.filter(x => x.c.id === t.orderId)
    const porCobrar = original?.items.reduce((s, r) => s + (type === 'PERCENTAGE' && r.orderPromotionId ? 0 : debeDe(original, r)), 0) ?? 0
    return {
      original,
      // Sin pagos y viva: ahí un descuento todavía se puede poner.
      abierta: !!original && original.paymentStatus !== 'PAID' && cents(original.paidAmount) === 0,
      vivos: vistos.length,
      seDebe: vistos.reduce((s, x) => s + debeDe(x.c, x.r), 0),
      enOtra: vistos.some(x => x.c.id !== t.orderId && pone(x.r) > 0),
      sinMarcar: aqui.some(x => !x.r.isCortesia && cents(x.r.total) > 0), // regalar $0 no regala nada
      topo: tope !== null && aqui.reduce((s, x) => s + suyas.reduce((d, f) => d + Number(rebajasDe(f)[x.r.id] ?? 0), 0), 0) >= tope,
      suyas: suyas.length,
      rebaja: suyas.some(f => cents(f.amount) > 0),
      // Lo más que rebajaría hoy: un % no toca promociones ni combos, y puede redondear a cero.
      cabria: type === 'PERCENTAGE' ? Math.round((porCobrar * value) / 100) : Math.min(porCobrar, cents(value)),
    }
  }

  /**
   * La cuenta guardada es la que da el recálculo. La cortesía con tope de la cola reparte justo su importe; una puesta en línea conserva
   * el suyo aunque ya no quepa (como cualquier fijo de cuenta), y entonces no se debe nada.
   */
  const cuadra = async () => {
    for (const c of await cuentas(true)) {
      if (cents(c.paidAmount) > 0) continue
      for (const f of c.orderDiscounts) {
        const reparto = f.reparto as Reparto
        const falta = cents(f.amount) - Object.values(reparto?.renglones ?? {}).reduce((s, x) => s + Number(x), 0)
        const cabe = reparto?.guardaLoQueCabe === true
        expect({ fila: f.id, falta: cabe || c.items.some(r => debeDe(c, r) > 0) ? falta : 0 }).toEqual({ fila: f.id, falta: 0 })
      }
      const DESHACER = new Error('deshacer')
      let otra: any
      await prisma
        .$transaction(async tx => {
          otra = await recalculateOrderTotals(c.id, 0, 0, tx)
          throw DESHACER
        })
        .catch(e => {
          if (e !== DESHACER) throw e
        })
      expect([cents(otra.subtotal), cents(otra.discountAmount), cents(otra.total)]).toEqual([
        cents(c.subtotal),
        cents(c.discountAmount),
        cents(c.total),
      ])
      expect(cents(c.total)).toBeGreaterThanOrEqual(0)
    }
  }

  const juzgar = async (
    t: Toque,
    { status, message }: { status: string; message?: string },
    antes: string,
    previo: Awaited<ReturnType<typeof reciboDe>>,
  ) => {
    const despues = await foto()
    const { type, tope, id, value } = catalogo[t.cual!]
    if (previo.entro || previo.no) {
      expect(despues).toBe(antes)
      const hecho = previo.entro || previo.no!.code === DESCUENTO_SIN_PENDIENTE
      expect({ status, message }).toEqual(
        hecho ? { status: 'ACKED', message: undefined } : { status: 'REJECTED', message: previo.no!.message },
      )
      return
    }
    const { entro } = await reciboDe(t.id)
    const v = await loQueVeia(t)
    if (status === 'REJECTED') {
      expect(despues).toBe(antes)
      expect(entro).toBe(false)
      const hayQueRevisar =
        type === 'COMP'
          ? v.vivos === 0 || v.enOtra || (v.seDebe > 0 && !v.topo && (!v.abierta || v.suyas > 0))
          : !v.rebaja && (!v.abierta || (type === 'FIXED_AMOUNT' && v.suyas > 0))
      expect({ hayQueRevisar, v }).toMatchObject({ hayQueRevisar: true })
      return
    }
    expect(status).toBe('ACKED')
    if (!entro) {
      expect(despues).toBe(antes)
      const nadaPendiente =
        type === 'COMP'
          ? // Si ya no queda nada de lo que veía, no es «hecho»: el mesero tiene que saberlo (Codex r7 #2).
            v.vivos > 0 && (v.topo || (v.seDebe === 0 && !v.enOtra && !(tope === null && v.abierta && v.suyas === 0 && v.sinMarcar)))
          : v.rebaja || (type === 'PERCENTAGE' && v.suyas > 0) || v.cabria === 0
      expect({ nadaPendiente, v }).toMatchObject({ nadaPendiente: true })
      return
    }
    // La aplicó la cola AHORA: gasta exactamente UN uso.
    const usosDe = (f: string) => (JSON.parse(f)[1] as Array<{ id: string; currentUses: number }>).find(d => d.id === id)!.currentUses
    expect(usosDe(despues)).toBe(usosDe(antes) + 1)
    // Va una rebaja de cada descuento por cuenta, como en línea: si ya la tenía, no se pone otra.
    const [cuentasAntes] = JSON.parse(antes) as [Cuenta[]]
    const mesaAntes = cuentasAntes.find(c => c.id === t.orderId)!
    expect(mesaAntes.orderDiscounts.filter(f => f.discountId === id && !(f.reparto as Reparto)?.deValeV7)).toEqual([])
    const eranFilas = new Set(cuentasAntes.flatMap(c => c.orderDiscounts.map(f => f.id)))
    const nuevas = v.original!.orderDiscounts.filter(f => !eranFilas.has(f.id))
    if (type !== 'COMP') {
      // La lista sólo acota la cortesía: un % o un fijo van sobre toda la cuenta (el importe del % lo vuelve a calcular `cuadra`).
      const debia = mesaAntes.items.reduce((s, r) => s + debeDe(mesaAntes, r), 0)
      const puesto = nuevas.map(f => [f.discountId, (f.reparto as Reparto)?.base, type === 'PERCENTAGE' ? v.rebaja : cents(f.amount)])
      expect({ puesto, v }).toMatchObject({ puesto: [[id, undefined, type === 'PERCENTAGE' ? true : Math.min(cents(value), debia)]] })
      return
    }
    const eraCortesia = new Set(cuentasAntes.flatMap(c => c.items.filter(r => r.isCortesia).map(r => r.id)))
    const lista = new Set(t.base)
    const enLista = new Set(
      v.original!.items.filter(r => lista.has(r.id) || (r.externalId !== null && lista.has(r.externalId))).map(r => r.id),
    )
    const marcados = v.original!.items.filter(r => r.isCortesia && !eraCortesia.has(r.id)).map(r => r.id)
    const tocados = [...marcados, ...nuevas.flatMap(f => Object.keys(rebajasDe(f)))]
    expect(tocados.filter(r => !enLista.has(r))).toEqual([])
    // Sin tope marca TODO lo que veía, aunque otro descuento ya deje la cuenta en $0 (Codex r8 #3); con tope pone UNA rebaja por lo que se
    // debía de lo visto, hasta su tope, y no marca ninguno (Codex r7 #3).
    const seDebia = mesaAntes.items.filter(r => enLista.has(r.id)).reduce((s, r) => s + debeDe(mesaAntes, r), 0)
    expect({ marca: marcados.length > 0, rebajas: nuevas.map(f => [f.discountId, cents(f.amount)]), v }).toMatchObject(
      tope === null ? { marca: true, rebajas: [], v: { sinMarcar: false } } : { marca: false, rebajas: [[id, Math.min(tope, seDebia)]] },
    )
    const neto = (c: Cuenta) => cents(c.subtotal) - cents(c.discountAmount)
    if (tope !== null) expect(neto(mesaAntes) - neto(v.original!)).toBeLessThanOrEqual(tope)
    // Y nunca se aplica (ni gasta un uso) para regalar $0.
    const valian = new Set(cuentasAntes.flatMap(c => c.items.filter(r => cents(r.total) > 0).map(r => r.id)))
    expect({ regalaAlgo: tocados.some(r => valian.has(r)), v }).toMatchObject({ regalaAlgo: true })
    expect({ completa: v.seDebe === 0 || v.topo, v }).toMatchObject({ completa: true })
  }

  /** La respuesta del POST se pierde: el mesero sólo sabe que lo tocó. */
  const post = async (t: Toque, quien: string) => {
    let error: any
    let salida: any
    const res: any = { status: () => res, json: (b: unknown) => ((salida = b), res) }
    const req: any = {
      params: { venueId, orderId: t.orderId },
      authContext: { userId: staffId },
      body: { discountId: catalogo[t.cual!].id, httpOperation: { version: 1, id: t.id, deviceId: aparatos[quien] } },
    }
    await descuentoPorLaRuta(req, res, ((e: unknown) => (error = e)) as any)
    if (error && !(error.statusCode >= 400 && error.statusCode < 500)) throw error
    return salida?.httpOperation?.outcome ?? `✗ ${error?.message}`
  }

  const tocar = async (quien: 'A' | 'B') => {
    const vivas = await cuentas(true)
    const cuenta = vivas.length ? uno(vivas) : null
    const orderId = cuenta?.id ?? original.id
    // Lo que ve: lo de ahora, o lo que veía hace rato (su pantalla no se ha puesto al día).
    const deAhora = (cuenta?.items ?? []).map(r => (r.externalId && azar() < 0.5 ? r.externalId : r.id))
    const base = azar() < 0.75 ? deAhora : (vistas[quien + orderId] ?? deAhora)
    vistas[quien + orderId] = deAhora
    // O sólo lo primero que hubo en la mesa: así es fácil que después ya no quede nada de lo que veía.
    const vista = azar() < 0.35 ? base.slice(0, 1 + Math.floor(azar() * 2)) : [...base]
    for (const q of colas[quien]) if (!q.cual && q.orderId === orderId) vista.push(...q.base)
    if (azar() < 0.25) {
      const id = randomUUID()
      const items = ronda()
      colas[quien].push({ id, orderId, base: llaves(id, items), payload: { orderId, items } })
      vista.push(...llaves(id, items))
      pasos.push(`${quien} manda una ronda sin red (${llaves(id, items).length} renglones)`)
    }
    const cual = uno([
      'cortesía sin tope',
      'cortesía sin tope',
      'cortesía hasta $40',
      'cortesía hasta $40',
      'cortesía hasta $200',
      '10 %',
      '100 %',
      '$100 fijo',
    ])
    const id = randomUUID()
    const t: Toque = { id, orderId, cual, base: vista, payload: { orderId, discountId: catalogo[cual].id, baseItemIds: vista } }
    const conRed = colas[quien].length === 0 && azar() < 0.5
    colas[quien].push(t)
    pasos.push(
      `${quien} toca «${cual}» viendo ${vista.length} renglones en ${orderId.slice(-4)}` +
        (conRed ? ` · el POST contestó ${await post(t, quien)} y se perdió` : ' · sin red'),
    )
  }

  const subir = async (quien: 'A' | 'B') => {
    const t = colas[quien][0]
    if (!t) return
    if (!t.cual) {
      const ack = await mandar(quien, t.id, 'ADD_ITEMS', t.payload)
      pasos.push(`${quien} sube su ronda: ${ack.status} ${ack.message ?? ''}`)
      expect(ack.status).not.toBe('RETRY')
      colas[quien].shift()
      return
    }
    const antes = await foto()
    const previo = await reciboDe(t.id)
    const ack = await mandar(quien, t.id, 'APPLY_DISCOUNT', t.payload)
    pasos.push(`${quien} sube «${t.cual}»: ${ack.status} ${ack.message ?? ''}`)
    await juzgar(t, ack, antes, previo)
    if (azar() < 0.4) {
      await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: t.id } })
      if (azar() < 0.5) {
        pasos.push('  · se perdió el acuse: lo volverá a subir después')
        return
      }
      const quieto = await foto()
      const otra = await mandar(quien, t.id, 'APPLY_DISCOUNT', t.payload)
      pasos.push(`  · se perdió el acuse y lo sube otra vez: ${otra.status}`)
      expect([otra.status, otra.message]).toEqual([ack.status, ack.message])
      expect(await foto()).toBe(quieto)
    }
    colas[quien].shift()
  }

  /** Lo que hace la caja en línea. Un «no» de negocio es parte del juego; cualquier otra cosa truena. */
  const caja = async () => {
    const vivas = await cuentas(true)
    if (vivas.length === 0) return
    const c = uno(vivas)
    const renglon = c.items.length ? uno(c.items) : null
    const debe = cents(c.remainingBalance)
    const acciones: Array<[string, () => Promise<unknown>]> = [
      ['agrega una ronda', () => mandar('caja', randomUUID(), 'ADD_ITEMS', { orderId: c.id, items: ronda() })],
      ['agrega una ronda', () => mandar('caja', randomUUID(), 'ADD_ITEMS', { orderId: c.id, items: ronda() })],
    ]
    if (renglon) {
      acciones.push(
        ['anula un producto', () => voidOrderItem({ venueId, orderId: c.id, itemId: renglon.id, reason: 'Error', actorId: staffId! })],
        ['anula un producto', () => voidOrderItem({ venueId, orderId: c.id, itemId: renglon.id, reason: 'Error', actorId: staffId! })],
        ['regala un producto', () => compOrderItem({ venueId, orderId: c.id, itemId: renglon.id, reason: 'Cortesía', staffId })],
      )
      const mitad = c.items.filter(() => azar() < 0.5).map(r => r.id)
      if (mitad.length && mitad.length < c.items.length)
        acciones.push(['separa la cuenta', () => splitOrderItems(venueId, c.id, mitad, staffId)])
    }
    // Justo lo que veía un mesero que todavía no sube su toque (Codex r7 #2).
    const espera = [...colas.A, ...colas.B].filter(t => t.cual && t.orderId === c.id)
    if (espera.length && azar() < 0.6) {
      const suyos = new Set(uno(espera).base)
      const vistos = c.items.filter(r => suyos.has(r.id) || (r.externalId && suyos.has(r.externalId)))
      const anula = async () => {
        for (const r of vistos) await voidOrderItem({ venueId, orderId: c.id, itemId: r.id, reason: 'Error', actorId: staffId! })
      }
      for (let i = 0; i < 4; i++) acciones.push([`anula los ${vistos.length} que veía un mesero`, anula])
    }
    for (const clave of Object.keys(catalogo))
      if (azar() < 0.4) acciones.push([`pone «${clave}»`, () => applyOrderDiscount(venueId, c.id, catalogo[clave].id, staffId, true, {})])
    if (azar() < 0.2) acciones.push(['pone el cargo por servicio', () => applyServiceCharge(venueId, c.id, cargoId, staffId)])
    if (azar() < 0.2)
      acciones.push(['da «Cortesía en la cuenta»', () => compWholeOrder({ venueId, orderId: c.id, reason: 'Cortesía', staffId })])
    if (azar() < 0.3) {
      const manual = uno([
        { type: 'PERCENTAGE' as const, value: 15 },
        { type: 'PERCENTAGE' as const, value: 100 },
        { type: 'FIXED_AMOUNT' as const, value: 60.01 },
      ])
      acciones.push([
        `pone a mano ${manual.value} ${manual.type === 'PERCENTAGE' ? '%' : 'pesos'}`,
        () => applyOrderDiscount(venueId, c.id, { ...manual, name: 'A mano', llave: randomUUID() }, staffId, true, {}),
      ])
    }
    for (const f of c.orderDiscounts) acciones.push(['quita un descuento', () => removeOrderDiscount(venueId, c.id, f.id, staffId)])
    if (debe > 0 && azar() < 0.35) {
      const monto = azar() < 0.4 ? debe : Math.max(1, Math.floor(debe * azar()))
      acciones.push([
        `cobra $${monto / 100}`,
        () => payCashOrder(venueId, c.id, { amount: monto, tip: 0, staffId, idempotencyKey: randomUUID(), isOfflineReplay: true }),
      ])
    }
    const otra = vivas.find(x => x.id !== c.id)
    if (otra) acciones.push(['junta las cuentas', () => mergeOrders(venueId, c.id, otra.id, staffId)])
    if (azar() < 0.1) acciones.push(['cancela la cuenta', () => cancelOrder(venueId, c.id, 'Error', staffId)])
    const [nombre, hacer] = uno(acciones)
    try {
      const r: any = await hacer()
      pasos.push(`CAJA ${nombre} (${c.id.slice(-4)})${r?.status === 'REJECTED' ? ` ✗ ${r.message}` : ''}`)
    } catch (e: any) {
      if (!(e?.statusCode >= 400 && e.statusCode < 500)) throw e
      pasos.push(`CAJA ${nombre} (${c.id.slice(-4)}) ✗ ${e.message}`)
    }
  }

  try {
    await mandar('caja', randomUUID(), 'ADD_ITEMS', { orderId: original.id, items: [...ronda(), ...ronda()] })
    for (let i = 0; i < 9; i++) {
      const x = azar()
      if (x < 0.3) await tocar(azar() < 0.5 ? 'A' : 'B')
      else if (x < 0.55) await subir(azar() < 0.5 ? 'A' : 'B')
      else await caja()
    }
    for (const quien of ['A', 'B'] as const) for (let i = 0; i < 12 && colas[quien].length; i++) await subir(quien)
    await cuadra()
  } catch (e: any) {
    e.message = `caso ${n} (AZAR_SEMILLA=${SEMILLA})\n  ${pasos.join('\n  ')}\n\n${e.message}\n\n${JSON.stringify(await cuentas())}`
    throw e
  }
}

describe('hz:a3cf9914 · la cortesía dada sin red, al azar', () => {
  it.each(Array.from({ length: CASOS }, (_, n) => n))('caso %i', n => caso(n), 60_000)
})
