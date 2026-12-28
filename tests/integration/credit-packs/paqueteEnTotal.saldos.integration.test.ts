/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: un saldo para varias clases sale UNA vez en cada pantalla, con sus clases y un solo
 * «quedan 5 de 8»: la página de reservas, Mi cuenta, la tablet, las compras del panel y el folio de la tienda. A la alumna no se le nombra
 * la clase que ya no puede pagar con él; lo comprado las dice todas. Un mock no ve qué saldos deja pasar el filtro.
 */
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { estadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { getCustomerPurchases } from '@/services/dashboard/creditPack.dashboard.service'
import { lookupCustomerCredits } from '@/services/dashboard/creditPack.public.service'
import { getCustomerCreditsById, sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { getCustomerPortal } from '@/services/public/customerPortal.public.service'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

describe('D5 · cada pantalla enseña un solo saldo con sus clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  beforeEach(async () => {
    estudio = await sembrarEstudio('saldos')
  })
  afterEach(() => estudio.limpiar())

  /** 5 de 8 para las seis clases. La primera es Hatha. */
  const deSeisClases = () => estudio.saldo({ cubre: Object.values(estudio.clases), cantidad: 8, quedan: 5 })
  /** «Acepta paquetes» apagado. */
  const apagar = (id: string) => prisma.product.update({ where: { id }, data: { allowCreditRedemption: false } })

  // Las compras de Ana como le llegan a cada pantalla.
  const json = async (respuesta: Promise<unknown>) => JSON.parse(JSON.stringify(await respuesta))
  const pagina = async (opts?: Parameters<typeof lookupCustomerCredits>[2]) =>
    (await json(lookupCustomerCredits(estudio.venue.id, estudio.ana.id, opts))).purchases
  const miCuenta = async () => (await json(getCustomerPortal(estudio.venue.id, estudio.ana.id))).credits.purchases
  const tablet = async () => (await json(getCustomerCreditsById(estudio.venue.id, estudio.ana.id))).purchases
  const panel = async () => (await json(getCustomerPurchases(estudio.venue.id, { customerId: estudio.ana.id }))).purchases

  /** Esa compra salió de un folio pagado de la tienda: su paquete, como lo ve el panel ahí. */
  async function folio(purchaseId: string) {
    const venueId = estudio.venue.id
    const { creditPackId } = await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: purchaseId } })
    const cuenta = { venueId, orderNumber: cuid(), subtotal: 1000, taxAmount: 0, total: 1000 }
    const { id: orderId } = await prisma.order.create({ data: { ...cuenta, status: 'COMPLETED', paymentStatus: 'PAID' } })
    const renglon = { orderId, creditPackId, quantity: 1, productName: 'Paquete', unitPrice: 1000, taxAmount: 0, total: 1000 }
    const { id: orderItemId } = await prisma.orderItem.create({ data: renglon })
    await prisma.creditPackPurchase.update({ where: { id: purchaseId }, data: { orderItemId } })
    return (await json(estadoDelPaqueteEnElFolio({ venueId, orderId, puede: () => true }))).paquetes[0]
  }

  describe('la página de reservas, al elegir una clase', () => {
    it('Yin, sola o junto con un masaje: sale el saldo cuya primera clase es Hatha', async () => {
      const { hatha, yin } = estudio.clases
      const { purchaseId, balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8, quedan: 5 })
      const elDeHatha = { id: balanceId, productId: hatha, remainingQuantity: 5, originalQuantity: 8, product: { name: 'Hatha o Yin' } }

      expect(await pagina({ productId: yin })).toMatchObject([{ id: purchaseId, itemBalances: [elDeHatha] }])
      expect(await pagina({ productIds: [yin, estudio.servicios.masaje] })).toMatchObject([{ id: purchaseId, itemBalances: [elDeHatha] }])
    })

    it('Hatha con «Acepta paquetes» apagado: no sale, aunque todavía pague Yin', async () => {
      const { hatha, yin } = estudio.clases
      const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8, quedan: 5 })
      await apagar(hatha)

      expect(await pagina({ productId: hatha })).toEqual([])
      expect(await pagina({ productIds: [hatha, estudio.servicios.masaje] })).toEqual([])
      expect(await pagina({ productIds: [hatha, yin] })).toMatchObject([{ itemBalances: [{ id: balanceId, product: { name: 'Yin' } }] }])
    })
  })

  it.each([
    ['la página de reservas', pagina],
    ['Mi cuenta', miCuenta],
  ])('%s: no nombra la que ya no acepta paquetes ni la archivada', async (_, compras) => {
    const { hatha, yin, vinyasa, ashtanga, restaurativo, prenatal } = estudio.clases
    const { balanceId } = await deSeisClases()
    await estudio.saldo({ cubre: [hatha], cantidad: 2 }) // sólo para Hatha: apagada, como hoy, no sale
    const imageUrl = 'https://example.test/hatha.jpg'
    await prisma.product.update({ where: { id: hatha }, data: { allowCreditRedemption: false, imageUrl } })
    await prisma.product.update({ where: { id: vinyasa }, data: { deletedAt: new Date() } })

    const saldos = (await compras()).flatMap((p: { itemBalances: unknown[] }) => p.itemBalances)
    expect(saldos).toMatchObject([{ id: balanceId, productId: hatha, remainingQuantity: 5, originalQuantity: 8 }])
    const [{ product, covers, alsoProductIds, ...resto }] = saldos
    expect(product).toStrictEqual({ id: hatha, name: 'Ashtanga, Prenatal y 2 más', type: 'CLASS', imageUrl })
    expect(covers).toStrictEqual([
      { id: ashtanga, name: 'Ashtanga', type: 'CLASS' },
      { id: prenatal, name: 'Prenatal', type: 'CLASS' },
      { id: restaurativo, name: 'Restaurativo', type: 'CLASS' },
      { id: yin, name: 'Yin', type: 'CLASS' },
    ])
    expect(alsoProductIds).toEqual([yin, vinyasa, ashtanga, restaurativo, prenatal].sort())
    expect(resto).not.toHaveProperty('alsoCovers')
  })

  it.each([
    ['la tablet', tablet, false],
    ['las compras del panel, que además dicen cuáles (`covers`)', panel, true],
  ])('%s: lo comprado las dice todas, también la que ya no acepta paquetes', async (_, compras, diceCuales) => {
    const { hatha, yin, vinyasa, ashtanga, restaurativo, prenatal } = estudio.clases
    const { balanceId } = await deSeisClases()
    await apagar(hatha)

    const [{ itemBalances }] = await compras()
    expect(itemBalances).toMatchObject([
      { id: balanceId, remainingQuantity: 5, originalQuantity: 8, product: { id: hatha, name: 'Ashtanga, Hatha y 4 más' } },
    ])
    for (const nuevo of ['alsoCovers', 'alsoProductIds']) expect(itemBalances[0]).not.toHaveProperty(nuevo)
    const covers = [
      { id: ashtanga, name: 'Ashtanga' },
      { id: hatha, name: 'Hatha' },
      { id: prenatal, name: 'Prenatal' },
      { id: restaurativo, name: 'Restaurativo' },
      { id: vinyasa, name: 'Vinyasa' },
      { id: yin, name: 'Yin' },
    ].map(c => ({ ...c, type: 'CLASS' })) // hz:05efe1a4:D2: el panel elige con él «clase», «cita» o «créditos»
    expect(itemBalances[0].covers).toEqual(diceCuales ? covers : undefined)
  })

  it('la venta en la tablet, y su reintento con la misma llave: igual', async () => {
    const deliveryKey = cuid()
    const paquete = await estudio.paquete([{ cubre: Object.values(estudio.clases), quantity: 8 }])
    const vender = () => json(sellPackInPerson(estudio.venue.id, paquete, estudio.ana.id, estudio.staffVenueId, { deliveryKey }))

    const venta = await vender()
    expect(venta.itemBalances).toMatchObject([
      { remainingQuantity: 8, originalQuantity: 8, product: { id: estudio.clases.hatha, name: 'Ashtanga, Hatha y 4 más' } },
    ])
    expect(venta.itemBalances[0]).not.toHaveProperty('alsoCovers')
    expect(await vender()).toEqual(venta)
  })

  it('el folio de la tienda: 5 de 8 para todas, y sugiere devolver 5 de 8', async () => {
    const { hatha } = estudio.clases
    const { purchaseId } = await deSeisClases()
    await apagar(hatha)

    expect(await folio(purchaseId)).toMatchObject({
      sugeridoCents: 62_500, // de $1,000
      compra: { id: purchaseId, clases: [{ productId: hatha, nombre: 'Ashtanga, Hatha y 4 más', total: 8, restantes: 5 }] },
    })
  })

  it('un saldo de una sola clase sale idéntico a hoy en las cinco', async () => {
    const { yin } = estudio.clases
    const { purchaseId } = await estudio.saldo({ cubre: [yin], cantidad: 8, quedan: 5 })
    /** La compra, leída con la consulta de antes de D5. */
    const comoHoy = (id: string, product: Prisma.ProductSelect) =>
      prisma.creditPackPurchase.findUniqueOrThrow({
        where: { id },
        include: {
          creditPack: { select: { name: true } },
          itemBalances: { orderBy: { id: 'asc' }, include: { product: { select: product } } },
        },
      })
    const identico = (ahora: unknown, hoy: unknown) => expect(JSON.stringify(ahora)).toBe(JSON.stringify(hoy))

    const compra = await comoHoy(purchaseId, { id: true, name: true, type: true, imageUrl: true })
    identico(await miCuenta(), [compra])
    identico(await tablet(), [compra])
    identico(await pagina({ productId: yin }), [{ ...compra, itemBalances: compra.itemBalances.map(b => ({ ...b, sufficient: true })) }])
    identico((await panel())[0].itemBalances, (await comoHoy(purchaseId, { id: true, name: true, type: true })).itemBalances)
    identico((await folio(purchaseId)).compra.clases, [{ productId: yin, nombre: 'Yin', total: 8, restantes: 5 }])

    const paquete = await estudio.paquete([{ cubre: [yin], quantity: 8 }])
    const venta = await json(sellPackInPerson(estudio.venue.id, paquete, estudio.ana.id, estudio.staffVenueId))
    identico(venta, await comoHoy(venta.id, { id: true, name: true, imageUrl: true }))
  })
})
