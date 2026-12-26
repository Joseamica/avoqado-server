/**
 * hz:39ee10e9:D2 (founder, 25-dic, «A»), contra Postgres real y con las rutas reales: un negocio que perdió la lealtad respeta lo que sus
 * clientas ya ganaron. El candado de plan NO se simula: este negocio no tiene ningún plan ni función.
 */
import '../../__helpers__/integration-setup'
import 'express-async-errors' // como app.ts: un rechazo del controlador llega al manejador de errores
import type { NextFunction, Request, Response } from 'express'
import { randomUUID } from 'crypto'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const userId = req.get('x-test-actor')
    if (!userId) return res.status(401).json({ message: 'Autenticación requerida' })
    Object.assign(req, { authContext: { userId, venueId: req.params.venueId, orgId: req.params.venueId, role: 'OWNER' } })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_q: Request, _s: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_q: Request, _s: Response, next: NextFunction) => next(),
}))

import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'
import mobileRoutes from '@/routes/mobile.routes'
import dashboardRoutes from '@/routes/dashboard.routes'
import { earnPoints } from '@/services/dashboard/loyalty.dashboard.service'
import { premiosParaLaTienda, tieneLealtadGanada } from '@/services/loyalty/loGanado.service'
import { adjustStamps } from '@/services/wallet/stampLedger.service'
import { cuentaConBeneficios } from '@/services/online-ordering/cuentaConBeneficios'

jest.setTimeout(60_000)

const app = express()
app.use(express.json())
app.use('/m', mobileRoutes)
app.use('/d', dashboardRoutes)
app.use((e: any, _q: Request, res: Response, _n: NextFunction) => {
  res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code })
})

const sello = randomUUID().slice(0, 8)
let venueId: string
let otroVenueId: string
let duenoId: string
let productId: string

const como = (r: request.Test) => r.set('x-test-actor', duenoId)
const caja = (ruta: string) => como(request(app).get(`/m/venues/${venueId}${ruta}`))
const clienta = (data: Record<string, unknown> = {}) => prisma.customer.create({ data: { venueId, firstName: 'Clienta', ...data } })
const canjear = (orderId: string, customerId: string, extra: Record<string, unknown> = {}) =>
  como(request(app).post(`/m/venues/${venueId}/orders/${orderId}/loyalty/redeem`)).send({ customerId, points: 1000, ...extra })

async function cuentaDe(customerId: string) {
  return prisma.order.create({
    data: {
      venueId,
      customerId,
      orderNumber: randomUUID(),
      servedById: duenoId,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      remainingBalance: 100,
      contratoDePrecio: 'IVA_INCLUIDO',
      items: { create: { productId, productName: 'Café', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 } },
    },
  })
}

async function premioPara(customerId: string) {
  const cartilla = await prisma.stampCard.create({
    data: { venueId, customerId, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  return prisma.stampReward.create({
    data: { venueId, customerId, stampCardId: cartilla.id, rewardType: 'FIXED_AMOUNT', rewardValue: 20, rewardLabel: '$20 de regalo' },
  })
}

async function negocio(orgId: string, nombre: string) {
  const id = `lo-ganado-${nombre}-${sello}`
  await prisma.venue.create({ data: { id, organizationId: orgId, name: nombre, slug: id } })
  return id
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `ITEST LoGanado ${sello}`, email: `lo-ganado-${sello}@example.test`, phone: '5500000000' },
  })
  venueId = await negocio(org.id, 'a')
  otroVenueId = await negocio(org.id, 'b')
  duenoId = (await prisma.staff.create({ data: { email: `dueno-${sello}@example.test`, firstName: 'D', lastName: 'D', active: true } })).id
  for (const v of [venueId, otroVenueId]) {
    await prisma.staffVenue.create({ data: { venueId: v, staffId: duenoId, role: 'OWNER', active: true } })
  }
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${sello}` } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Café', sku: `cafe-${sello}`, price: 100 } })).id
})

beforeEach(async () => {
  const datos = {
    active: true,
    stampsEnabled: true,
    earnedRewardsOff: false,
    stampsRequired: 5,
    minPointsRedeem: 100,
    redemptionRate: 0.01,
    stampRewardType: 'FIXED_AMOUNT' as const,
  }
  await prisma.loyaltyConfig.upsert({
    where: { venueId },
    create: { venueId, ...datos, stampRewardValue: 20 },
    update: { ...datos, stampRewardValue: 20 },
  })
})

afterAll(() => prisma.$disconnect())

describe('la CAJA de un negocio sin lealtad', () => {
  it('la clienta que ganó puntos ve su saldo y los usa en su cuenta', async () => {
    const c = await clienta({ loyaltyPoints: 5000 })
    const o = await cuentaDe(c.id)

    const saldo = await caja(`/customers/${c.id}/loyalty?orderId=${o.id}`)
    expect(saldo.status).toBe(200)
    expect(saldo.body.data).toMatchObject({ active: true, balance: 5000, canRedeem: true })

    const r = await canjear(o.id, c.id, { expectedDiscountAmount: 10 })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ pointsRedeemed: 1000, discountAmount: 10, newBalance: 4000 })
  })

  it('usó TODOS sus puntos y la respuesta se perdió: repetir contesta lo mismo y no quema otra vez', async () => {
    const c = await clienta({ loyaltyPoints: 1000 })
    const o = await cuentaDe(c.id)
    const httpOperation = { version: 1, id: randomUUID(), deviceId: randomUUID() }

    const primera = await canjear(o.id, c.id, { httpOperation })
    const repetida = await canjear(o.id, c.id, { httpOperation })

    expect(primera.status).toBe(200)
    expect(repetida.status).toBe(200)
    expect(repetida.body.data).toEqual(primera.body.data)
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: o.id, type: 'REDEEM' } })).toBe(1)
    // Con saldo 0 la caja sigue leyendo «0 puntos», no «tu plan no lo incluye».
    const saldo = await caja(`/customers/${c.id}/loyalty`)
    expect(saldo.status).toBe(200)
    expect(saldo.body.data.balance).toBe(0)
  })

  it('quien nunca ganó nada recibe el aviso de plan de siempre, al leer y al canjear', async () => {
    const c = await clienta()
    const o = await cuentaDe(c.id)

    for (const r of [
      await caja(`/customers/${c.id}/loyalty`),
      await caja(`/customers/${c.id}/stamp-card`),
      await caja(`/customers/${c.id}/stamp-card/checkout`),
      await canjear(o.id, c.id),
    ]) {
      expect(r.status).toBe(403)
      expect(r.body).toMatchObject({ featureCode: 'LOYALTY_PROGRAM', subscriptionRequired: true })
    }
  })

  it('lo ganado en OTRO negocio no abre la caja de éste', async () => {
    const ajena = await prisma.customer.create({ data: { venueId: otroVenueId, firstName: 'Ajena', loyaltyPoints: 9000 } })

    expect(await tieneLealtadGanada(venueId, ajena.id)).toBe(false)
    expect((await caja(`/customers/${ajena.id}/loyalty`)).status).toBe(403)
    await prisma.customer.delete({ where: { id: ajena.id } })
  })

  it('una ficha juntada cuenta por la que quedó', async () => {
    const queda = await clienta({ loyaltyPoints: 1000 })
    const vieja = await clienta({ active: false, juntadaConId: queda.id })

    expect(await tieneLealtadGanada(venueId, vieja.id)).toBe(true)
  })

  it('el premio de sellos se ofrece; si el dueño lo apaga, la caja deja de ofrecerlo y nadie promete un sello', async () => {
    const c = await clienta()
    const premio = await premioPara(c.id)
    const leer = () => caja(`/customers/${c.id}/stamp-card/checkout?acceptsComboRewards=true`)

    const antes = await leer()
    expect(antes.status).toBe(200)
    expect(antes.body.rewardsToClaim.map((p: { id: string }) => p.id)).toEqual([premio.id])
    expect(antes.body.stampThisSale.willStamp).toBe(false)
    // Lo primero que pregunta la tablet al elegir a la clienta: con esto pinta «Premio por usar» (lo encontró la SAMSUNG).
    const cartilla = () => caja(`/customers/${c.id}/stamp-card`)
    expect((await cartilla()).body).toMatchObject({ stampsEnabled: false, pendingRewards: 1, rewardsToClaim: [{ id: premio.id }] })

    const apagar = await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ stampsActive: false })
    expect(apagar.status).toBe(200)
    expect(apagar.body).toMatchObject({ pointsActive: true, stampsActive: false })

    const despues = await leer()
    expect(despues.body).toMatchObject({ rewardsToClaim: [], pendingRewardsTotal: 0 })
    expect((await cartilla()).body).toMatchObject({ stampsEnabled: false, pendingRewards: 0, rewardsToClaim: [] })
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premio.id } })).status).toBe('PENDING')
  })

  // Auditoría r1 #1: «no dar sellos nuevos» (con plan) no es «no aceptar premios» (sin plan).
  it('el dueño había apagado los sellos cuando tenía plan: al perderlo, los premios ya ganados se siguen usando', async () => {
    await prisma.loyaltyConfig.update({ where: { venueId }, data: { stampsEnabled: false } })
    const c = await clienta()
    const premio = await premioPara(c.id)

    expect((await caja(`/customers/${c.id}/stamp-card`)).body).toMatchObject({ pendingRewards: 1, rewardsToClaim: [{ id: premio.id }] })
    const cobro = await caja(`/customers/${c.id}/stamp-card/checkout?acceptsComboRewards=true`)
    expect(cobro.body.rewardsToClaim.map((p: { id: string }) => p.id)).toEqual([premio.id])
    expect(await premiosParaLaTienda(venueId, await prisma.loyaltyConfig.findUnique({ where: { venueId } }))).toBe(true)
    expect(await cuentaConBeneficios(venueId)).toBe(true)
    expect((await como(request(app).get(`/d/venues/${venueId}/loyalty/earned`))).body.stampsActive).toBe(true)
  })

  it('apagar los premios sin plan no toca el programa: también la tienda deja de ofrecerlos y, al volver el plan, todo queda como estaba', async () => {
    const c = await clienta()
    await premioPara(c.id)
    await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ stampsActive: false })

    const config = await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId } })
    expect(config).toMatchObject({ stampsEnabled: true, earnedRewardsOff: true })
    expect(await premiosParaLaTienda(venueId, config)).toBe(false)
  })

  // Auditoría r2 #3: apagó los de antes, volvió a contratar, una clienta ganó otro y el plan se fue otra vez.
  it('un premio ganado después quita el «ya no los acepto» de antes: no se esconde al volver a perder el plan', async () => {
    await premioPara((await clienta()).id)
    await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ stampsActive: false })
    await prisma.loyaltyConfig.update({ where: { venueId }, data: { stampsRequired: 1 } })

    const c = await clienta()
    const visto = { expectedStampCardId: null, expectedStampsEarned: 0, expectedVersion: 0, expectedStampsRequired: 1 }
    await adjustStamps(venueId, c.id, { ...visto, stampsEarned: 1, reason: 'llenar la tarjeta', actorStaffId: duenoId })

    expect((await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId } })).earnedRewardsOff).toBe(false)
    expect((await caja(`/customers/${c.id}/stamp-card`)).body.pendingRewards).toBe(1)
  })

  it('ganar y ajustar siguen cerrados', async () => {
    const c = await clienta({ loyaltyPoints: 500 })
    const o = await cuentaDe(c.id)

    expect(await earnPoints(venueId, c.id, 100, o.id)).toEqual({ pointsEarned: 0, newBalance: 0 })
    const ajuste = await como(request(app).post(`/m/venues/${venueId}/customers/${c.id}/stamps/adjust`)).send({ stampsEarned: 3 })
    expect(ajuste.status).toBe(403)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).loyaltyPoints).toBe(500)
  })
})

describe('el PANEL de un negocio sin lealtad', () => {
  it('el dueño ve lo que falta por usar y apaga los puntos: la caja ya no los canjea', async () => {
    const c = await clienta({ loyaltyPoints: 5000 })
    const o = await cuentaDe(c.id)

    const ver = await como(request(app).get(`/d/venues/${venueId}/loyalty/earned`))
    expect(ver.status).toBe(200)
    expect(ver.body).toMatchObject({ pointsActive: true, stampsActive: true })
    expect(ver.body.customersWithPoints).toBe(await prisma.customer.count({ where: { venueId, active: true, loyaltyPoints: { gt: 0 } } }))

    expect((await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ pointsActive: false })).body.pointsActive).toBe(
      false,
    )
    expect((await caja(`/customers/${c.id}/loyalty?orderId=${o.id}`)).body.data).toMatchObject({ active: false, canRedeem: false })
    expect((await canjear(o.id, c.id)).status).toBe(400)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).loyaltyPoints).toBe(5000)
  })

  it('con esa puerta no se configura el programa, y lo demás de Lealtad sigue pidiendo el plan', async () => {
    const colado = await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ pointsActive: true, redemptionRate: 5 })
    expect(colado.status).toBe(400)
    expect((await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({})).status).toBe(400)
    expect(Number((await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId } })).redemptionRate)).toBe(0.01)

    expect((await como(request(app).get(`/d/venues/${venueId}/loyalty/config`))).status).toBe(403)
    expect((await como(request(app).put(`/d/venues/${venueId}/loyalty/config`)).send({ active: true })).status).toBe(403)
  })

  // Auditoría r4 #1: un negocio de sólo sellos; aceptar «todo lo ganado» no puede prenderle los puntos para cuando vuelva el plan.
  it('cada interruptor pide que haya de eso por usar: un premio pendiente no deja prender los puntos', async () => {
    const guardados = await prisma.customer.findMany({
      where: { venueId, loyaltyPoints: { gt: 0 } },
      select: { id: true, loyaltyPoints: true },
    })
    await prisma.customer.updateMany({ where: { venueId }, data: { loyaltyPoints: 0 } })
    await prisma.loyaltyConfig.update({ where: { venueId }, data: { active: false } })
    await premioPara((await clienta()).id)
    try {
      for (const cambio of [{ pointsActive: true }, { pointsActive: true, stampsActive: true }]) {
        const r = await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send(cambio)
        expect(r.status).toBe(400)
        expect(r.body.message).toMatch(/puntos por usar/)
      }
      expect((await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send({ stampsActive: true })).status).toBe(200)
      expect((await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId } })).active).toBe(false)
    } finally {
      for (const g of guardados) await prisma.customer.update({ where: { id: g.id }, data: { loyaltyPoints: g.loyaltyPoints } })
      await prisma.loyaltyConfig.update({ where: { venueId }, data: { active: true } })
    }
  })

  // Auditoría r2 #4: la pestaña que quedó abierta desde antes de contratar.
  it('con el plan de vuelta, esa puerta no cambia nada y lo dice', async () => {
    const c = await clienta({ loyaltyPoints: 100 })
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    try {
      for (const cambio of [{ stampsActive: false }, { pointsActive: false }]) {
        const r = await como(request(app).put(`/d/venues/${venueId}/loyalty/earned`)).send(cambio)
        expect(r.status).toBe(409)
        expect(r.body.message).toMatch(/ya incluye la lealtad/)
      }
      const config = await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId } })
      expect(config).toMatchObject({ active: true, earnedRewardsOff: false })
      // Con esto el panel quita su tarjeta en vez de decir «Apagado» mientras la caja sí los acepta (auditoría r4 #2).
      expect((await como(request(app).get(`/d/venues/${venueId}/loyalty/earned`))).body.planIncludesLoyalty).toBe(true)
    } finally {
      await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: false } })
      await prisma.customer.delete({ where: { id: c.id } })
    }
  })

  it('un negocio que nunca tuvo lealtad: todo en cero y no se le crea la configuración', async () => {
    const r = await como(request(app).get(`/d/venues/${otroVenueId}/loyalty/earned`))

    expect(r.body).toMatchObject({ pointsActive: false, stampsActive: false, pendingRewards: 0 })
    // Sin nada por usar no hay qué prender: si no, quedaría un programa «activo» que nunca da puntos.
    expect((await como(request(app).put(`/d/venues/${otroVenueId}/loyalty/earned`)).send({ pointsActive: true })).status).toBe(400)
    expect(await prisma.loyaltyConfig.findUnique({ where: { venueId: otroVenueId } })).toBeNull()
  })
})
