/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: la DUEÑA crea y edita un paquete con UN total para varias clases. Sólo Stripe se
 * simula.
 *
 * Lo que un mock no ve: qué renglones y qué clases quedan de verdad, que lo ya vendido no se mueve, y que un guardado rechazado (la tablet
 * vieja, una clase que ya no está disponible) no deja nada a medias.
 */
const mockStripe = {
  products: { create: jest.fn(async () => ({ id: 'prod_itest' })) },
  prices: { create: jest.fn(async () => ({ id: 'price_itest' })), update: jest.fn() },
}
jest.mock('stripe', () => jest.fn(() => mockStripe))

import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { clasesDe, OTRAS_IDS } from '@/services/credits/coberturaDelSaldo'
import {
  createCreditPack,
  getCreditPackById,
  redeemItemManually,
  updateCreditPack,
} from '@/services/dashboard/creditPack.dashboard.service'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { asentar, elSaldo, enFila } from './enFila'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

type Renglon = Parameters<typeof createCreditPack>[1]['items'][number]
type Cambio = Parameters<typeof updateCreditPack>[2]

const EN_EL_PANEL = {
  statusCode: 400,
  code: 'CREDIT_SHARED_EDIT_IN_PANEL',
  message: 'Este paquete sirve para varias clases o citas: cámbialo en el panel actualizado.',
}
const conTexto = (message: string) => ({ statusCode: 400, message })
const REPETIDA = conTexto('No se puede incluir el mismo producto mas de una vez en un paquete')
const NO_EXISTE = conTexto('Uno o mas productos no existen o no estan activos en esta sucursal')
const TOPE = conTexto('Un paquete para varias clases o citas puede incluir hasta 100 en total.')

describe('D5 · la DUEÑA crea y edita un paquete con un total para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let venueId: string
  let c: (typeof estudio)['clases']
  let s: (typeof estudio)['servicios']

  beforeEach(async () => {
    estudio = await sembrarEstudio('editar')
    venueId = estudio.venue.id
    c = estudio.clases
    s = estudio.servicios
  })
  afterEach(() => estudio.limpiar())

  /** Un renglón con cantidad, como lo manda el panel: siempre con `unlimited` y `alsoProductIds` (`[]` si es una sola clase). */
  const renglon = ([productId, ...alsoProductIds]: string[], quantity: number): Renglon => ({
    productId,
    quantity,
    unlimited: false,
    alsoProductIds,
  })
  const crear = (items: Renglon[]) => createCreditPack(venueId, { name: 'Paquete', price: 1000, validityDays: 30, items })
  const editar = (id: string, cambio: Cambio) => updateCreditPack(venueId, id, cambio)
  const vender = (id: string) => sellPackInPerson(venueId, id, estudio.ana.id, estudio.staffVenueId)
  const apagar = (id: string) => prisma.product.update({ where: { id }, data: { active: false } })

  /** Los renglones guardados, por el nombre de su primera clase. */
  const renglones = async (creditPackId: string) =>
    (await prisma.creditPackItem.findMany({ where: { creditPackId }, include: OTRAS_IDS, orderBy: { product: { name: 'asc' } } })).map(
      r => ({
        id: r.id,
        clases: clasesDe(r),
        quantity: r.quantity,
        unlimited: r.unlimited,
      }),
    )
  const uno = (clases: string[], quantity: number, id: unknown = expect.any(String)) => ({
    id,
    clases: [clases[0], ...clases.slice(1).sort()],
    quantity,
    unlimited: false,
  })

  /** Cada fila de los renglones con su `xmin`: cambia si alguien la reescribe, aunque quede igual. */
  const filas = (id: string) => prisma.$queryRaw<unknown[]>`
    SELECT i.id, i."productId", i.xmin::text FROM "CreditPackItem" i WHERE i."creditPackId" = ${id}
    UNION ALL
    SELECT i.id, o."productId", o.xmin::text FROM "CreditPackItem" i JOIN "CreditPackItemProduct" o ON o."creditPackItemId" = i.id
    WHERE i."creditPackId" = ${id}
    ORDER BY 1, 2`
  const todo = async (id: string) => [await prisma.creditPack.findUniqueOrThrow({ where: { id } }), await filas(id)]

  /** Lo que compró Ana: para qué sirve cada saldo, con cuánto nació, cuánto le queda y a qué renglón apunta. */
  const vendido = async () =>
    (
      await prisma.creditItemBalance.findMany({
        where: { creditPackPurchase: { customerId: estudio.ana.id } },
        include: OTRAS_IDS,
        orderBy: { productId: 'asc' },
      })
    ).map(b => ({
      clases: clasesDe(b),
      de: b.originalQuantity,
      quedan: b.remainingQuantity,
      unlimited: b.unlimited,
      renglon: b.creditPackItemId,
    }))

  it('crea «8 en total»', async () => {
    const { hatha, ...otras } = c
    const seis = [hatha, ...Object.values(otras)]
    const pack = await crear([renglon(seis, 8)])

    expect(pack.items).toHaveLength(1)
    expect(pack.items[0]).toMatchObject({
      productId: hatha,
      quantity: 8,
      unlimited: false,
      alsoProductIds: Object.values(otras).sort(),
      product: { id: hatha, name: 'Ashtanga, Hatha y 4 más' },
    })
    expect(pack.items[0].covers).toEqual(
      (['ashtanga', 'hatha', 'prenatal', 'restaurativo', 'vinyasa', 'yin'] as const).map(n => ({
        id: c[n],
        name: n[0].toUpperCase() + n.slice(1),
        type: 'CLASS',
      })),
    )
    expect(pack.items[0]).not.toHaveProperty('alsoCovers')
    expect(await renglones(pack.id)).toEqual([uno(seis, 8)])
    expect((await getCreditPackById(venueId, pack.id)).items).toEqual(pack.items)
  })

  it('de seis Ilimitados a «8 en total», con ventas: lo vendido se queda con sus seis', async () => {
    const seis = Object.values(c)
    const id = await estudio.paquete(seis.map(clase => ({ cubre: [clase], quantity: 99_999, unlimited: true })))
    const deHatha = (await renglones(id)).find(r => r.clases[0] === c.hatha)!.id
    await vender(id)

    const editado = await editar(id, { items: [renglon([c.hatha, ...seis.filter(x => x !== c.hatha)], 8)] })

    expect(editado.items.map(i => i.product.name)).toEqual(['Ashtanga, Hatha y 4 más'])
    expect(await renglones(id)).toEqual([uno([c.hatha, ...seis.filter(x => x !== c.hatha)], 8, deHatha)])
    expect(await vendido()).toEqual(
      [...seis].sort().map(x => ({ clases: [x], de: 99_999, quedan: 99_999, unlimited: true, renglon: x === c.hatha ? deHatha : null })),
    )
  })

  it('quitar la primera clase de uno ya vendido: el saldo sigue sirviendo para Hatha, con 5 de 8', async () => {
    const id = await estudio.paquete([{ cubre: [c.hatha, c.yin, c.vinyasa], quantity: 8 }])
    await vender(id)
    await prisma.creditItemBalance.updateMany({
      where: { creditPackPurchase: { customerId: estudio.ana.id } },
      data: { remainingQuantity: 5 },
    })

    await editar(id, { items: [renglon([c.yin, c.vinyasa], 8)] })

    expect(await renglones(id)).toEqual([uno([c.yin, c.vinyasa], 8)])
    expect(await vendido()).toEqual([
      { clases: [c.hatha, ...[c.yin, c.vinyasa].sort()], de: 8, quedan: 5, unlimited: false, renglon: null },
    ])
  })

  it('quitar una clase mientras la CAJERA canjea a quien tiene dos de esos saldos: se forman, ninguno se traba', async () => {
    const id = await estudio.paquete([
      { cubre: [c.hatha, c.yin], quantity: 8 },
      { cubre: [c.vinyasa], quantity: 1 },
    ])
    const { id: creditPackItemId } = await prisma.creditPackItem.findFirstOrThrow({ where: { creditPackId: id, productId: c.hatha } })
    const comprar = (saldoId: string) =>
      prisma.creditPackPurchase.create({
        data: {
          ...{ venueId, customerId: estudio.ana.id, creditPackId: id, amountPaid: 1000 },
          itemBalances: { create: { id: saldoId, creditPackItemId, productId: c.hatha, originalQuantity: 8, remainingQuantity: 8 } },
        },
      })
    // Al revés de como se toman: sin ordenar, la edición tomaría primero el de id mayor.
    const [menor, mayor] = [cuid(), cuid()].sort()
    await comprar(mayor)
    await comprar(menor)

    const dos = await enFila(elSaldo(menor), [
      () => asentar(redeemItemManually(venueId, menor, estudio.staffVenueId, undefined, undefined, 1, null)),
      () => asentar(editar(id, { items: [renglon([c.vinyasa], 1)] })),
    ])
    expect(dos).toEqual([
      { ok: true, error: null },
      { ok: true, error: null },
    ])
    expect((await vendido()).map(b => [b.quedan, b.renglon])).toEqual(
      expect.arrayContaining([
        [7, null],
        [8, null],
      ]),
    )
  })

  it('mandar las mismas clases en otro orden no toca el renglón', async () => {
    const id = await estudio.paquete([{ cubre: [c.hatha, c.yin, c.vinyasa], quantity: 8 }])
    const antes = await filas(id)
    await editar(id, { price: 900, items: [renglon([c.vinyasa, c.hatha, c.yin], 8)] })
    expect(await filas(id)).toEqual(antes)
  })

  it('cambiar la lista conserva el renglón, y lo vendido conserva la suya', async () => {
    const id = await estudio.paquete([{ cubre: [c.hatha, c.yin], quantity: 8 }])
    const [{ id: suRenglon }] = await renglones(id)
    await vender(id)

    await editar(id, { items: [renglon([c.hatha, c.vinyasa, c.prenatal], 8)] })
    expect(await renglones(id)).toEqual([uno([c.hatha, c.vinyasa, c.prenatal], 8, suRenglon)])

    await editar(id, { items: [renglon([c.hatha], 10)] }) // y de vuelta a una sola clase
    expect(await renglones(id)).toEqual([uno([c.hatha], 10, suRenglon)])
    expect(await vendido()).toEqual([{ clases: [c.hatha, c.yin], de: 8, quedan: 8, unlimited: false, renglon: suRenglon }])
  })

  it('partir uno compartido en dos renglones', async () => {
    const id = await estudio.paquete([{ cubre: [c.hatha, c.yin, c.vinyasa], quantity: 8 }])
    const [{ id: suRenglon }] = await renglones(id)
    await editar(id, { items: [renglon([c.vinyasa], 3), renglon([c.yin, c.hatha], 5)] })
    expect(await renglones(id)).toEqual([uno([c.hatha, c.yin], 5, suRenglon), uno([c.vinyasa], 3)])
  })

  it('pasar una clase de un renglón al otro: cada renglón sigue siendo el suyo', async () => {
    const id = await estudio.paquete([
      { cubre: [c.hatha, c.yin], quantity: 8 },
      { cubre: [c.vinyasa, c.prenatal], quantity: 4 },
    ])
    const [{ id: deHatha }, { id: deVinyasa }] = await renglones(id)
    await editar(id, { items: [renglon([c.hatha, c.prenatal], 8), renglon([c.vinyasa, c.yin], 4)] })
    expect(await renglones(id)).toEqual([uno([c.hatha, c.prenatal], 8, deHatha), uno([c.vinyasa, c.yin], 4, deVinyasa)])
  })

  describe('editor viejo (la tablet de hoy: nunca manda `alsoProductIds`)', () => {
    let id: string
    const viejo = (productId: string, quantity: number) => ({ productId, quantity })

    beforeEach(async () => {
      id = await estudio.paquete([
        { cubre: [c.hatha, c.yin, c.vinyasa], quantity: 8 },
        { cubre: [s.facial], quantity: 2 },
      ])
    })

    const rechaza = async (items: Renglon[]) => {
      const antes = await todo(id)
      await expect(editar(id, { name: 'Otro', price: 1, items })).rejects.toMatchObject(EN_EL_PANEL)
      expect(await todo(id)).toEqual(antes)
    }

    it.each([
      ['otra cantidad', { quantity: 9 }],
      ['99,999', { quantity: 99_999 }],
      ['Ilimitado', { unlimited: true }],
    ])('editor viejo, %s: 400 CREDIT_SHARED_EDIT_IN_PANEL y no cambia nada', (_que, cambio) =>
      rechaza([{ ...viejo(c.hatha, 8), ...cambio }, viejo(s.facial, 2)]),
    )

    it.each<[string, () => Renglon[]]>([
      ['quita el renglón compartido', () => [viejo(s.facial, 2)]],
      ['agrega Yin como renglón propio', () => [viejo(c.hatha, 8), viejo(s.facial, 2), viejo(c.yin, 3)]],
      [
        'manda el paquete como era antes, con el masaje que la DUEÑA ya quitó',
        () => [viejo(c.hatha, 8), viejo(s.facial, 2), viejo(s.masaje, 1)],
      ],
      ['cambia el facial por el masaje', () => [viejo(c.hatha, 8), viejo(s.masaje, 2)]],
      [
        'mezcla un renglón con alsoProductIds: [] y otro sin la llave',
        () => [{ ...viejo(c.hatha, 8), alsoProductIds: [] }, viejo(s.facial, 2)],
      ],
    ])('editor viejo que %s: el mismo 400', (_que, items) => rechaza(items()))

    it('editor viejo idéntico: cambia precio y vigencia y no toca ningún renglón', async () => {
      const antes = await filas(id)
      const editado = await editar(id, { price: 900, validityDays: 60, items: [viejo(s.facial, 2), viejo(c.hatha, 8)] })
      expect([Number(editado.price), editado.validityDays]).toEqual([900, 60])
      expect(editado.items.map(i => i.product.name).sort()).toEqual(['Facial', 'Hatha, Vinyasa o Yin'])

      // Idéntico también si el compartido trae la llave, con su misma lista.
      const conSuLista = { ...viejo(c.hatha, 8), alsoProductIds: [c.vinyasa, c.yin] }
      expect(Number((await editar(id, { price: 800, items: [conSuLista, viejo(s.facial, 2)] })).price)).toBe(800)
      expect(await filas(id)).toEqual(antes)
    })

    it('editor viejo idéntico con Yin inactiva en la lista: guarda el precio', async () => {
      const items = [viejo(c.hatha, 8), viejo(s.facial, 2)]
      await apagar(c.yin)
      expect(Number((await editar(id, { price: 900, items })).price)).toBe(900)
      await apagar(c.hatha) // ni la primera, que sí la manda la tablet
      expect(Number((await editar(id, { price: 800, items })).price)).toBe(800)
      expect(await renglones(id)).toEqual([uno([s.facial], 2), uno([c.hatha, c.yin, c.vinyasa], 8)])
    })

    it('editor viejo idéntico de un Ilimitado compartido: sin la marca y con cualquier número, sigue igual', async () => {
      const { id: ilimitado } = await crear([{ productId: c.hatha, unlimited: true, alsoProductIds: [c.yin] }])
      const antes = await filas(ilimitado)
      await editar(ilimitado, { price: 900, items: [viejo(c.hatha, 8)] })
      await expect(editar(ilimitado, { validityDays: null, items: [viejo(c.hatha, 8)] })).rejects.toMatchObject({
        code: 'CREDIT_UNLIMITED_NEEDS_VALIDITY',
      })
      expect(await filas(ilimitado)).toEqual(antes)
      expect(await renglones(ilimitado)).toEqual([{ ...uno([c.hatha, c.yin], 99_999), unlimited: true }])
    })

    it('la tablet que esperaba a que la DUEÑA guardara ve el paquete ya compartido: el mismo 400', async () => {
      const separado = await estudio.paquete([
        { cubre: [c.hatha], quantity: 8 },
        { cubre: [c.yin], quantity: 8 },
      ])
      const [duena, tablet] = await enFila(
        tx => tx.$queryRaw`SELECT id FROM "CreditPack" WHERE id = ${separado} FOR UPDATE`,
        [
          () => asentar(editar(separado, { items: [renglon([c.hatha, c.yin], 8)] })),
          () => asentar(editar(separado, { price: 900, items: [viejo(c.hatha, 8), viejo(c.yin, 8)] })),
        ],
      )
      expect(duena).toEqual({ ok: true, error: null })
      expect(tablet.error).toMatchObject({ code: EN_EL_PANEL.code })
      expect(await renglones(separado)).toEqual([uno([c.hatha, c.yin], 8)])
    })
  })

  it.each<[string, Partial<Renglon>]>([
    ['viejo', {}],
    ['nuevo', { unlimited: false, alsoProductIds: [] }],
  ])('un paquete sin renglones compartidos se edita como hoy, con editor %s', async (_cual, llaves) => {
    const id = await estudio.paquete([
      { cubre: [s.masaje], quantity: 3 },
      { cubre: [s.facial], quantity: 2 },
    ])
    const deMasaje = (await renglones(id))[1].id
    const con = (productId: string, quantity: number) => ({ productId, quantity, ...llaves })

    const editado = await editar(id, { items: [con(s.masaje, 5), con(c.yin, 4)] })

    expect(await renglones(id)).toEqual([uno([s.masaje], 5, deMasaje), uno([c.yin], 4)])
    // Y contesta lo de siempre, sin llaves nuevas.
    for (const { items } of [editado, await getCreditPackById(venueId, id)])
      for (const i of items) expect(Object.keys(i).sort()).toEqual(['creditPackId', 'id', 'product', 'productId', 'quantity', 'unlimited'])

    await apagar(c.yin)
    await expect(editar(id, { price: 1, items: [con(s.masaje, 5), con(c.yin, 4)] })).rejects.toMatchObject(NO_EXISTE)
  })

  it('panel con Yin inactiva: «Para guardar, quita “Yin” del paquete: ya no está disponible.»', async () => {
    const items = [renglon([c.hatha, c.yin, c.vinyasa], 8), renglon([s.facial], 2)]
    const { id } = await crear(items)
    const antes = await todo(id)

    await apagar(c.yin)
    const una = conTexto('Para guardar, quita “Yin” del paquete: ya no está disponible.')
    await expect(editar(id, { price: 1, items })).rejects.toMatchObject(una)
    mockStripe.products.create.mockClear()
    await expect(crear(items)).rejects.toMatchObject(una)
    expect(mockStripe.products.create).not.toHaveBeenCalled() // tampoco deja un producto en Stripe

    await apagar(c.vinyasa)
    const dos = conTexto('Para guardar, quita “Vinyasa” y “Yin” del paquete: ya no están disponibles.')
    await expect(editar(id, { price: 1, items })).rejects.toMatchObject(dos)
    expect(await todo(id)).toEqual(antes)

    await editar(id, { items: [renglon([c.hatha], 8), renglon([s.facial], 2)] }) // sin ellas, guarda
    expect(await renglones(id)).toEqual([uno([s.facial], 2), uno([c.hatha], 8)])
  })

  it('una clase dos veces, más de 100 o de otra sucursal: 400 al crear y al editar; 100 pasan', async () => {
    const otro = await sembrarEstudio('editar-otra')
    try {
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: c.hatha } })
      const ids = Array.from({ length: 101 }, () => cuid())
      await prisma.product.createMany({
        data: ids.map(id => ({ id, venueId, categoryId, sku: id, name: id, type: 'CLASS' as const, price: 200 })),
      })
      const id = await estudio.paquete([{ cubre: [c.hatha, c.yin], quantity: 8 }])
      const guardarlo = [crear, (items: Renglon[]) => editar(id, { items })]

      for (const guardar of guardarlo) {
        await expect(guardar([renglon([c.hatha, c.yin, c.hatha], 8)])).rejects.toMatchObject(REPETIDA)
        await expect(guardar([renglon([c.hatha, c.yin], 8), renglon([c.yin], 2)])).rejects.toMatchObject(REPETIDA)
        await expect(guardar([renglon(ids.slice(0, 100), 8), renglon(ids.slice(100), 2)])).rejects.toMatchObject(TOPE)
        await expect(guardar([renglon([c.hatha, otro.clases.yin], 8)])).rejects.toMatchObject(NO_EXISTE)
      }
      expect(await renglones(id)).toEqual([uno([c.hatha, c.yin], 8)])

      for (const guardar of guardarlo) {
        const pack = await guardar([renglon(ids.slice(0, 99), 8), renglon([c.prenatal], 2)])
        expect((await renglones(pack.id)).map(r => r.clases.length).sort()).toEqual([1, 99])
      }
      // Sin ningún renglón para varias no hay tope, como hoy.
      expect((await crear(ids.map(x => renglon([x], 1)))).items).toHaveLength(101)
    } finally {
      await otro.limpiar()
    }
  })
})
