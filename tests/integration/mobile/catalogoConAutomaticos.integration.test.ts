/**
 * hz:3d4be3d8:D3 · contra PostgreSQL y las rutas reales del POS: los descuentos que la caja pone sola bajan con el catálogo, siempre los de
 * ahora aunque los productos salgan de la copia guardada, y sin mover un solo byte de `data`.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { Prisma } from '@prisma/client'
import express from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import tpvRoutes from '@/routes/tpv.routes'
import { leerFirmaDeReglaDeCaja, StaffRole } from '@/security'
import { createDiscount, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { automaticosDeLaCaja } from '@/services/mobile/automaticosDeLaCaja.service'
import { catalogoMovilCacheado, vaciarCacheDelCatalogoMovil, versionDelCatalogoMovil } from '@/services/mobile/catalogoMovil.cache'
import prisma from '@/utils/prismaClient'

jest.setTimeout(120_000)

const suffix = `auto-cat-${Date.now()}`
const DIA = 24 * 60 * 60_000
let orgId: string
let venueId: string
let otroVenueId: string
let cajeraId: string
let productoId: string

const pos = express()
pos.use('/m', mobileRoutes)
pos.use('/t', tpvRoutes)

const MARCADO = { name: 'Martes', type: 'PERCENTAGE' as const, value: 20, scope: 'ITEM' as const, autoApplyInPos: true }
const guardar = (cambio: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
  prisma.discount.create({ data: { ...MARCADO, venueId, ...cambio }, select: { id: true } })

const pedir = (ruta: string, token = generateAccessToken(cajeraId, orgId, venueId, StaffRole.CASHIER), app = 'm') =>
  request(pos).get(`/${app}/venues/${venueId}/${ruta}`).set('Authorization', `Bearer ${token}`)
/** El texto de `data` tal como salió por la red. */
const datos = (r: request.Response) => r.text.match(/^\{"success":true,"data":(\[.*\]),"catalogAt":"/s)![1]
const nombres = async () => (await pedir('products').expect(200)).body.automaticos.map((r: { name: string }) => r.name)

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  const negocio = (n: string) =>
    prisma.venue.create({ data: { organizationId: orgId, name: `Venue ${n}`, slug: `venue-${n}` }, select: { id: true } })
  venueId = (await negocio(suffix)).id
  otroVenueId = (await negocio(`${suffix}-otro`)).id
  // Puede vender, pero no ver la lista de descuentos.
  const soloMenu = await prisma.permissionSet.create({ data: { venueId, name: 'Sólo menú', permissions: ['menu:read'] } })
  cajeraId = (
    await prisma.staff.create({ data: { email: `${suffix}@cajera.test`, firstName: 'Cajera', lastName: 'Prueba', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId: cajeraId, role: 'CASHIER', permissionSetId: soloMenu.id } })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: suffix } })
  productoId = (
    await prisma.product.create({ data: { venueId, categoryId: categoria.id, sku: suffix, name: 'Café "de olla"', price: 45 } })
  ).id
})

beforeEach(() => vaciarCacheDelCatalogoMovil())

afterEach(async () => {
  if (!venueId || !otroVenueId) return
  await prisma.discount.deleteMany({ where: { venueId: { in: [venueId, otroVenueId] } } })
})

afterAll(async () => {
  if (!venueId || !otroVenueId || !orgId) return
  const where = { venueId: { in: [venueId, otroVenueId] } }
  await prisma.activityLog.deleteMany({ where })
  await prisma.product.deleteMany({ where })
  await prisma.menuCategory.deleteMany({ where })
  await prisma.staffVenue.deleteMany({ where })
  await prisma.permissionSet.deleteMany({ where })
  if (cajeraId) await prisma.staff.deleteMany({ where: { id: cajeraId } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroVenueId] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('sin ninguno, lista vacía; al marcar uno baja en la siguiente petición con el catálogo ya guardado, y `data` no cambia un byte', async () => {
  const antes = await pedir('products').expect(200)
  expect(antes.body.automaticos).toEqual([])
  expect(antes.body.data).toHaveLength(1)

  const { id } = await createDiscount(venueId, { ...MARCADO, targetItemIds: [productoId], timeFrom: '17:00', timeUntil: '19:00' })
  const version = await versionDelCatalogoMovil(venueId)
  expect(catalogoMovilCacheado(venueId, version!)).toBe(datos(antes)) // la siguiente sale de la copia guardada

  const despues = await pedir('products').expect(200)
  expect(datos(despues)).toBe(datos(antes))
  expect(despues.body.automaticos).toEqual([
    {
      id,
      name: 'Martes',
      value: 20,
      priority: 0,
      scope: 'ITEM',
      productIds: [productoId],
      categoryIds: [],
      validFrom: null,
      validUntil: null,
      daysOfWeek: [],
      timeFrom: '17:00',
      timeUntil: '19:00',
      firma: expect.any(String),
    },
  ])
  const leida = leerFirmaDeReglaDeCaja(despues.body.automaticos[0].firma, venueId)
  expect(leida).toMatchObject({ id, name: 'Martes', value: 20, timeFrom: '17:00' })
  expect(leida!.emitidaEn.getTime()).toBe(Math.floor(Date.parse(despues.body.catalogAt) / 1000) * 1000)
})

it('🔴 cambiar el % entre dos peticiones se ve en la segunda, aunque la caja diga que ya tiene la anterior (`If-None-Match`)', async () => {
  const { id } = await createDiscount(venueId, { ...MARCADO, targetItemIds: [productoId] })
  const primera = await pedir('products').expect(200)
  expect(primera.headers.etag).toBeTruthy()

  await updateDiscount(venueId, id, { value: 12.5 })
  const segunda = await pedir('products').set('If-None-Match', primera.headers.etag).expect(200)
  expect(segunda.body.automaticos).toMatchObject([{ id, value: 12.5 }])
  expect(leerFirmaDeReglaDeCaja(segunda.body.automaticos[0].firma, venueId)).toMatchObject({ value: 12.5 })
  // La primera sigue probando lo que se enseñó entonces.
  expect(leerFirmaDeReglaDeCaja(primera.body.automaticos[0].firma, venueId)).toMatchObject({ value: 20 })
})

it('baja sólo lo que puede ir solo: ni vencidos, ni apagados, ni de otro negocio, ni con un cupón que se cruzó; los futuros sí', async () => {
  await guardar({ name: 'vigente', validUntil: new Date(Date.now() + DIA) })
  await guardar({ name: 'futuro', validFrom: new Date(Date.now() + DIA) })
  await guardar({ name: 'vencido', validUntil: new Date(Date.now() - 1000) })
  await guardar({ name: 'apagado', active: false })
  await guardar({ name: 'sin marcar', autoApplyInPos: false })
  await guardar({ name: 'de otro negocio', venueId: otroVenueId })
  await guardar({ name: 'de monto', type: 'FIXED_AMOUNT' }) // sembrado: la puerta para prenderlo sigue cerrada (hz:2eb4740a:D14)
  await guardar({ name: 'monto de $0', type: 'FIXED_AMOUNT', value: 0 })
  await guardar({ name: 'cortesía', type: 'COMP', value: 100 })
  await guardar({ name: 'de toda la cuenta', scope: 'ORDER' })
  await guardar({ name: 'monto de toda la cuenta', type: 'FIXED_AMOUNT', scope: 'ORDER' })
  const conCupon = await guardar({ name: 'con cupón' })
  await prisma.couponCode.create({ data: { discountId: conCupon.id, code: suffix.toUpperCase() } })

  expect((await nombres()).sort()).toEqual(['de monto', 'futuro', 'vigente'])
})

it('🔴 hz:2eb4740a:D14 · un monto baja a la caja y a la terminal con `montoCents`, sin la llave `value`, y su firma lo prueba', async () => {
  const { id } = await guardar({ type: 'FIXED_AMOUNT', value: '1.005', targetItemIds: [productoId] })
  for (const app of ['m', 't']) {
    const [regla] = (await pedir('products', undefined, app).expect(200)).body.automaticos
    expect(regla).toMatchObject({ id, montoCents: 101, scope: 'ITEM', productIds: [productoId] })
    expect(regla).not.toHaveProperty('value')
    expect(leerFirmaDeReglaDeCaja(regla.firma, venueId)).toMatchObject({ id, montoCents: 101 })
  }
})

it('en orden: primero la prioridad y, si empatan, el % mayor', async () => {
  await guardar({ name: 'c', value: 10 })
  await guardar({ name: 'b', value: 30, scope: 'CATEGORY' })
  await guardar({ name: 'a', value: 5, priority: 1 })
  expect(await nombres()).toEqual(['a', 'b', 'c'])
})

it('un puesto que no puede ver los descuentos también los recibe: el dueño ya lo decidió', async () => {
  await guardar()
  expect((await pedir('discounts')).status).toBe(403)
  expect(await nombres()).toEqual(['Martes'])
})

it('🔴 la firma no abre sesión: como pase de acceso, 401', async () => {
  await guardar()
  const { firma } = (await pedir('products').expect(200)).body.automaticos[0]
  expect((await pedir('products', firma)).status).toBe(401)
})

it('hz:2eb4740a:D13 · la terminal lee la misma firma que la caja, para la misma regla y a la misma hora; al apagarla deja de bajarle', async () => {
  const { id } = await createDiscount(venueId, { ...MARCADO, targetItemIds: [productoId] })
  const enLaTerminal = () => pedir('products', undefined, 't').expect(200)
  const [caja, terminal] = [await pedir('products').expect(200), await enLaTerminal()]
  expect(terminal.body.automaticos).toMatchObject([{ id, value: 20, productIds: [productoId] }])
  // La firma lleva la hora: cada bajada trae, idéntico, lo que se firma a SU `catalogAt`.
  for (const { body } of [caja, terminal]) expect(body.automaticos).toEqual(await automaticosDeLaCaja(venueId, new Date(body.catalogAt)))

  await updateDiscount(venueId, id, { active: false })
  expect((await enLaTerminal()).body.automaticos).toEqual([]) // con el catálogo ya guardado
})
