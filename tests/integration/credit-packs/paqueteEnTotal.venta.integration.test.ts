/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: un paquete para varias clases se ofrece y se vende mientras a cada renglón le quede UNA
 * clase usable, y cada pantalla dice para cuáles sirve hoy. Por los controladores de verdad: la página de reservas, el POS, el kiosco y la
 * lista del panel (la que lee la tablet). Sólo Stripe se simula. La tienda se prueba en `paqueteEnElFolio.cotizar` y en `menu`.
 *
 * Lo que un mock no ve: qué paquetes trae la base con una clase apagada, y que uno normal contesta el mismo JSON que antes de que existiera esto.
 */
const mockCrear = jest.fn(async (_pedido: any) => ({ id: 'cs_itest_venta', url: 'https://checkout.stripe.com/c/cs_itest_venta' }))
jest.mock('stripe', () => jest.fn(() => ({ checkout: { sessions: { create: mockCrear } } })))
jest.mock('@/services/payments/ecommerceCapability', () => ({
  ...jest.requireActual('@/services/payments/ecommerceCapability'),
  canVenueChargeOnline: jest.fn(async () => true),
  resolveChargeableStripeMerchant: jest.fn(async () => ({
    id: 'ecm_itest_venta',
    platformFeeBps: 100,
    providerCredentials: { connectAccountId: 'acct_test' },
  })),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))

import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getCreditPacks } from '@/controllers/dashboard/creditPack.dashboard.controller'
import { kioskPacks } from '@/controllers/kiosk/kioskCheckIn.controller'
import { listPacks } from '@/controllers/mobile/creditPack.mobile.controller'
import { createCheckout, getAvailablePacks } from '@/controllers/public/creditPack.public.controller'
import { paquetesVendiblesEnTienda, seUsaEnLaTienda } from '@/services/online-ordering/paqueteDeLaTienda'
import { leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const app = express()
app.use(express.json())
app.get('/pagina/:venueSlug', getAvailablePacks)
app.post('/pagina/:venueSlug/:packId', createCheckout)
app.get('/pos/:venueId', listPacks)
app.get('/kiosco/:venueId', kioskPacks)
app.get('/panel/:venueId', getCreditPacks)
app.use((e: any, _req: Request, res: Response, _next: NextFunction) =>
  res.status(e.statusCode ?? 500).json({ code: e.code, error: e.message }),
)

describe('D5 · vender un paquete para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let seis: string[]

  beforeEach(async () => {
    estudio = await sembrarEstudio('venta')
    seis = Object.values(estudio.clases) // la primera es Hatha
  })
  afterEach(() => estudio.limpiar())

  const pagina = (query = {}) => request(app).get(`/pagina/${estudio.venue.slug}`).query(query)
  const pos = (query = {}) => request(app).get(`/pos/${estudio.venue.id}`).query(query)
  const kiosco = () => request(app).get(`/kiosco/${estudio.venue.id}`)
  const panel = () => request(app).get(`/panel/${estudio.venue.id}`)
  /** Los paquetes que contesta una pantalla: la página y el panel mandan la lista; el POS y el kiosco, en `packs`. */
  const paquetes = async (pantalla: request.Test): Promise<any[]> => {
    const { body } = await pantalla
    return body.packs ?? body
  }
  const apagar = (id: string, data: Prisma.ProductUpdateInput = { active: false }) => prisma.product.update({ where: { id }, data })
  /** Abre el pago con lo que se vio en la lista: 200, o el código del rechazo. */
  const pagar = async (pack: string, version: string) => {
    const { status, body } = await request(app)
      .post(`/pagina/${estudio.venue.slug}/${pack}`)
      .send({
        phone: '+525512345678',
        successUrl: 'https://x.test/si',
        cancelUrl: 'https://x.test/no',
        shown: { priceCents: 100_000, validityDays: 30, version },
      })
    return body.code ?? status
  }
  /** Así van en `covers`. */
  const conNombre = (...nombres: string[]) =>
    nombres.map(name => ({ id: estudio.clases[name.toLowerCase() as keyof typeof estudio.clases], name, type: 'CLASS' }))

  it('Yin apagada: se vende y sólo nombra las usables; alsoProductIds conserva las 6', async () => {
    await estudio.paquete([{ cubre: seis, quantity: 8 }])
    await apagar(estudio.clases.yin)
    const [hatha, ...otras] = seis
    for (const lista of [pagina, pos, kiosco]) {
      const [{ items }] = await paquetes(lista())
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ productId: hatha, quantity: 8, alsoProductIds: [...otras].sort() })
      expect(items[0].covers).toEqual(conNombre('Ashtanga', 'Hatha', 'Prenatal', 'Restaurativo', 'Vinyasa'))
      // Lo demás de `product` sigue siendo lo de la primera, y ninguna bandera llega a la ALUMNA.
      const product = { id: hatha, name: 'Ashtanga, Hatha y 3 más', type: 'CLASS', price: '200', imageUrl: null, duration: null }
      expect(items[0].product).toEqual(product)
      expect(items[0]).not.toHaveProperty('alsoCovers')
    }
  })

  it('ninguna usable: no sale', async () => {
    const { clases, servicios } = estudio
    await estudio.paquete([
      { cubre: [clases.hatha, clases.yin], quantity: 8 },
      { cubre: [servicios.masaje], quantity: 2 },
    ])
    await apagar(clases.hatha)
    expect(await paquetes(pagina())).toHaveLength(1) // le queda Yin
    await apagar(clases.yin, { allowCreditRedemption: false })
    for (const lista of [pagina, pos, kiosco]) expect(await paquetes(lista())).toEqual([])
  })

  it('filtro por clase: pedir Yin lo trae; Yin apagada, no', async () => {
    const { hatha, yin, vinyasa } = estudio.clases
    const pack = await estudio.paquete([{ cubre: [hatha, yin], quantity: 8 }])
    for (const lista of [pagina, pos]) {
      const alPedir = async (productId: string) => (await paquetes(lista({ productId }))).map(p => p.id)
      expect([await alPedir(yin), await alPedir(hatha), await alPedir(vinyasa)]).toEqual([[pack], [pack], []])
      await apagar(yin)
      expect([await alPedir(yin), await alPedir(hatha)]).toEqual([[], [pack]])
      await apagar(yin, { active: true })
      await apagar(hatha) // la primera del renglón: tampoco lo trae
      expect([await alPedir(yin), await alPedir(hatha)]).toEqual([[pack], []])
      await apagar(hatha, { active: true })
    }
  })

  it('con horario y 2 lugares: mira el renglón que cubre esa clase', async () => {
    const { hatha, yin, vinyasa, prenatal } = estudio.clases
    await estudio.paquete([
      { cubre: [hatha, yin], quantity: 1 },
      { cubre: [vinyasa, prenatal], quantity: 8 },
    ])
    const startsAt = new Date(Date.now() + 48 * 3_600_000).toISOString()
    const sirve = async (productId: string) => (await paquetes(pagina({ productId, startsAt, seats: '2' }))).map(p => p.sirveParaLaReserva)
    expect({ yin: await sirve(yin), prenatal: await sirve(prenatal) }).toEqual({ yin: [false], prenatal: [true] })
  })

  it('la version de la lista abre el pago; si la DUEÑA quita una clase, esa version da 409', async () => {
    const pack = await estudio.paquete([{ cubre: seis, quantity: 8 }])
    const enLaLista = async () => (await paquetes(pagina()))[0].version
    const conLas6 = await enLaLista()
    expect(conLas6).toEqual(expect.stringMatching(/^[0-9a-f]{16}$/))
    expect(await pagar(pack, conLas6)).toBe(200)

    // Apagar una no cambia lo que se compra: ni la versión, ni el pago.
    await apagar(estudio.clases.vinyasa)
    expect(await enLaLista()).toBe(conLas6)

    await prisma.creditPackItemProduct.deleteMany({ where: { productId: estudio.clases.yin } })
    expect(await pagar(pack, conLas6)).toBe('KIOSK_PACK_CHANGED')
    expect(await pagar(pack, await enLaLista())).toBe(200)
  })

  it('POS: clasesSinPaquetes [] si queda una, saleProof trae las 6 y el nombre sólo dice las que aceptan paquetes', async () => {
    const { ashtanga, prenatal, restaurativo, vinyasa } = estudio.clases
    await estudio.paquete([{ cubre: seis, quantity: 8 }])
    await apagar(ashtanga, { allowCreditRedemption: false })
    await apagar(prenatal, { allowCreditRedemption: false })
    await apagar(restaurativo, { deletedAt: new Date() })
    await apagar(vinyasa) // oculta del menú: en mostrador se sigue canjeando

    const [enElPanel] = await paquetes(panel())
    expect(enElPanel).toMatchObject({ clasesSinPaquetes: [], items: [{ product: { name: 'Hatha, Vinyasa o Yin' } }] })

    const [hatha, ...otras] = seis
    const [enElPos] = await paquetes(pos())
    for (const { saleProof } of [enElPanel, enElPos]) {
      expect(leerFotoDelPaquete(saleProof)?.items).toEqual([{ productId: hatha, quantity: 8, alsoProductIds: [...otras].sort() }])
    }

    // Sin ninguna, la caja ya no lo vende; la foto se sigue firmando, como hoy: lo que ya traía en su carrito se entrega.
    await prisma.product.updateMany({ where: { id: { in: seis } }, data: { allowCreditRedemption: false } })
    const [sinNinguna] = await paquetes(panel())
    expect(sinNinguna).toMatchObject({ clasesSinPaquetes: ['Ashtanga, Hatha y 4 más'], saleProof: expect.any(String) })
  })

  it('panel: la misma lista trae `covers` con las 6 y sus banderas', async () => {
    await estudio.paquete([{ cubre: seis, quantity: 8 }])
    await apagar(estudio.clases.yin)
    const [{ items }] = await paquetes(panel())
    expect(items[0].covers).toEqual(
      conNombre('Ashtanga', 'Hatha', 'Prenatal', 'Restaurativo', 'Vinyasa', 'Yin').map(c => ({
        ...c,
        allowCreditRedemption: true,
        active: c.name !== 'Yin',
        deletedAt: null,
      })),
    )
    expect(items[0]).not.toHaveProperty('alsoCovers')
  })

  it('un paquete normal: la lista del POS y la pública salen byte por byte como hoy; la pública, más `version`', async () => {
    const { clases, servicios, venue } = estudio
    const normal = await estudio.paquete(
      [
        { cubre: [clases.hatha], quantity: 8 },
        { cubre: [servicios.masaje], quantity: 99_999, unlimited: true },
      ],
      { displayOrder: 1, description: 'Para todo el mes', validityStartsOnFirstClass: true },
    )
    await estudio.paquete([], { displayOrder: 2 }) // sin renglones no se podría entregar: sale como hoy, sin foto y sin `version`

    // Lo que leía cada lista antes de que un renglón pudiera servir para varias.
    const leer = (product: Prisma.ProductSelect, conCompras: Pick<Prisma.CreditPackInclude, '_count'> = {}) =>
      prisma.creditPack.findMany({
        where: { venueId: venue.id },
        include: { items: { include: { product: { select: product } } }, ...conCompras },
        orderBy: { displayOrder: 'asc' },
      })
    const basicos = { id: true, name: true, type: true, price: true, imageUrl: true }
    const hoy = await leer({ ...basicos, duration: true })
    const banderas = { allowCreditRedemption: true, active: true, deletedAt: true }
    const hoyEnElPanel = await leer({ ...basicos, ...banderas }, { _count: { select: { purchases: true } } })
    expect([hoy.length, hoyEnElPanel.length]).toEqual([2, 2])

    expect((await kiosco()).text).toBe(JSON.stringify({ packs: hoy, canSellOnline: true }))
    const enLaPagina = await pagina()
    expect(enLaPagina.text.replace(/,"version":"[0-9a-f]{16}"/, '')).toBe(JSON.stringify(hoy))

    // La firma lleva la hora: aparte de ella, todo igual; y lo que firma, también.
    const sinFirma = (texto: string) => texto.replace(/,"saleProof":("[^"]+"|null)/g, '')
    const enElPos = await pos()
    expect(sinFirma(enElPos.text)).toBe(JSON.stringify({ success: true, packs: hoy }))
    const enElPanel = await panel()
    expect(sinFirma(enElPanel.text)).toBe(JSON.stringify(hoyEnElPanel.map(p => ({ ...p, clasesSinPaquetes: [] }))))
    for (const [conFoto, sinRenglones] of [enElPos.body.packs, enElPanel.body]) {
      expect(leerFotoDelPaquete(conFoto.saleProof)).toStrictEqual({
        v: 1,
        creditPackId: normal,
        name: 'Paquete',
        price: '1000.00',
        currency: 'MXN',
        validityDays: 30,
        items: hoy[0].items.map(({ productId, quantity, unlimited }) => ({ productId, quantity, ...(unlimited ? { unlimited } : {}) })),
        validityStartsOnFirstClass: true,
      })
      expect(sinRenglones.saleProof).toBeNull()
    }
    expect(enLaPagina.body.map((p: any) => 'version' in p)).toEqual([true, false])
    expect(await pagar(normal, enLaPagina.body[0].version)).toBe(200) // con un Ilimitado y «desde la primera clase»
  })

  it('la tienda nombra (`seUsaEnLaTienda`) justo lo que vende: una clase y un producto común, en sus 16 combinaciones', async () => {
    const { hatha } = estudio.clases
    const pack = await estudio.paquete([{ cubre: [hatha], quantity: 8 }])
    for (const type of ['CLASS', 'FOOD_AND_BEV'] as const)
      for (const allowCreditRedemption of [true, false])
        for (const active of [true, false])
          for (const deletedAt of [null, new Date()]) {
            const p = await apagar(hatha, { type, allowCreditRedemption, active, deletedAt })
            const seVende = (await paquetesVendiblesEnTienda(prisma, estudio.venue.id)).has(pack)
            expect({ type, allowCreditRedemption, active, deletedAt, seVende }).toMatchObject({ seVende: seUsaEnLaTienda(p) })
          }
  })
})
