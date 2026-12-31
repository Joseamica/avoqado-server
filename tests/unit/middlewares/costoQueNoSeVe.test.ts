/** Lo que guarda quien no ve costos (hz:e255fb63:D1): ni los cambia, ni los borra sin querer; y lo demás se guarda igual. */
import express, { type RequestHandler } from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as c from '@/middlewares/costoQueNoSeVe.middleware'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
const permiso = tienePermisoEnVenue as jest.Mock
const prismaMock = prisma as any
const D = (n: string) => new Prisma.Decimal(n)

async function mandar(mw: RequestHandler, body: unknown) {
  const app = express()
  app.use(express.json())
  app.put(
    '/venues/:venueId/products/:productId',
    mw,
    (req, res) => void res.json({ body: req.body, avisa: res.locals.costosSinUsar === true }),
  )
  app.use((e: any, _req: any, res: any, _next: any) => void res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message }))
  const r = await request(app)
    .put('/venues/v1/products/p1')
    .send(body as object)
  return r.status === 200 ? r.body.body : `${r.status} ${r.body.code}`
}

const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
beforeEach(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  permiso.mockReset().mockResolvedValue(false)
  prismaMock.product.findFirst.mockReset().mockResolvedValue({
    ...{ cost: D('13.50'), soldByWeight: false, inventoryMethod: 'QUANTITY', recipe: null },
  })
  prismaMock.rawMaterial.findFirst.mockReset().mockResolvedValue({ costPerUnit: D('10'), avgCostPerUnit: D('11') })
})
afterAll(() => {
  if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
})
const AJENO = '403 COSTOS_OCULTOS'
const GUARDADO = '409 COSTO_GUARDADO'

describe('editar un producto', () => {
  it.each([null, '', 13.5, '13.50'])('un costo %p no dice nada nuevo: se quita y lo demás se guarda', async cost => {
    expect(await mandar(c.edicionSinCosto(), { name: 'Moka', price: 50, cost })).toEqual({ name: 'Moka', price: 50 })
  })
  it('uno distinto no se guarda, ni cuando el producto no tenía costo', async () => {
    expect(await mandar(c.edicionSinCosto(), { cost: 1 })).toBe(AJENO)
    prismaMock.product.findFirst.mockResolvedValue({ cost: null, soldByWeight: false })
    expect(await mandar(c.edicionSinCosto(), { cost: 1 })).toBe(AJENO)
  })
  it('pieza ↔ kilo borraría el costo: lo hace quien lo ve; sin costo, o sin cambiar la casilla, pasa', async () => {
    expect(await mandar(c.edicionSinCosto(), { soldByWeight: true })).toBe(GUARDADO)
    expect(await mandar(c.edicionSinCosto(), { soldByWeight: false })).toEqual({ soldByWeight: false })
    prismaMock.product.findFirst.mockResolvedValue({ cost: null, soldByWeight: false })
    expect(await mandar(c.edicionSinCosto(), { soldByWeight: true })).toEqual({ soldByWeight: true })
  })
  it('dejar una receta con costo por piezas, igual, también por la ventana del asistente', async () => {
    prismaMock.product.findFirst.mockResolvedValue({
      cost: null,
      soldByWeight: false,
      inventoryMethod: 'RECIPE',
      recipe: { totalCost: D('8') },
    })
    expect(await mandar(c.edicionSinCosto(), { inventoryMethod: 'QUANTITY' })).toBe(GUARDADO)
    const ventana = c.edicionSinCosto(b => ({ campos: b?.product, metodo: b?.inventory?.method }))
    expect(await mandar(ventana, { product: { name: 'x' }, inventory: { method: 'QUANTITY' } })).toBe(GUARDADO)
    expect(await mandar(ventana, { product: { name: 'x', cost: null }, inventory: { method: 'RECIPE' } })).toEqual({
      product: { name: 'x' },
      inventory: { method: 'RECIPE' },
    })
  })
  it('un producto de otro negocio: no opina, el 404 lo da la ruta', async () => {
    prismaMock.product.findFirst.mockResolvedValue(null)
    expect(await mandar(c.edicionSinCosto(), { cost: 5 })).toEqual({ cost: 5 })
    expect(prismaMock.product.findFirst.mock.calls[0][0].where).toEqual({ id: 'p1', venueId: 'v1' })
  })
})

it('un alta nace «sin costo», también cada variante; uno escrito es 403', async () => {
  expect(await mandar(c.altaSinCosto(), { name: 'Té', cost: null })).toEqual({ name: 'Té' })
  expect(await mandar(c.altaSinCosto(), { name: 'Té', cost: 4 })).toBe(AJENO)
  const variantes = c.altaSinCosto(b => b.variants)
  expect(await mandar(variantes, { variants: [{ price: 1, cost: null }, { price: 2 }] })).toEqual({
    variants: [{ price: 1 }, { price: 2 }],
  })
  expect(await mandar(variantes, { variants: [{ price: 1 }, { price: 2, cost: 1 }] })).toBe(AJENO)
})

it('el asistente: sin existencias pasa; con existencias pide lo que costaron', async () => {
  expect(await mandar(c.altaConPiezasSinCosto, { product: { name: 'Té', cost: null } })).toEqual({ product: { name: 'Té' } })
  expect(await mandar(c.altaConPiezasSinCosto, { product: { name: 'Té' }, simpleStock: { initialStock: 1 } })).toBe(AJENO)
})

it('un insumo: sus dos costos se quedan como están', async () => {
  expect(await mandar(c.insumoSinCosto, { name: 'Leche', costPerUnit: null, avgCostPerUnit: 11 })).toEqual({ name: 'Leche' })
  expect(await mandar(c.insumoSinCosto, { costPerUnit: 9 })).toBe(AJENO)
})

it('importar el menú: la columna de costos no se usa y se dice; lo demás entra', async () => {
  const cuerpo = {
    categories: [
      {
        name: 'A',
        products: [
          { name: 'Té', price: 5, cost: 2 },
          { name: 'Pan', price: 3 },
        ],
      },
      { name: 'vacía' },
    ],
  }
  expect(await mandar(c.importarSinCosto, cuerpo)).toEqual({
    categories: [
      {
        name: 'A',
        products: [
          { name: 'Té', price: 5 },
          { name: 'Pan', price: 3 },
        ],
      },
      { name: 'vacía' },
    ],
  })
})

it('existencias: contar, ajustar y merma sí; recibir sin orden no', async () => {
  for (const type of ['COUNT', 'ADJUSTMENT', 'LOSS'])
    expect(await mandar(c.entradaConCosto, { type, quantity: 1 })).toEqual({ type, quantity: 1 })
  expect(await mandar(c.entradaConCosto, { type: 'PURCHASE', quantity: 1 })).toBe(AJENO)
  expect(await mandar(c.entradaConCosto, { type: 'ADJUSTMENT', quantity: 1, unitCost: 0 })).toBe(AJENO)
})

it('en la caja: enviar o aprobar la orden no; cancelarla o marcarla recibida sí', async () => {
  for (const status of ['SENT', 'APPROVED', 'CONFIRMED']) expect(await mandar(c.ordenEnviadaConCostos, { status })).toBe(AJENO)
  for (const status of ['CANCELLED', 'REJECTED', 'RECEIVED', 'PENDING_APPROVAL'])
    expect(await mandar(c.ordenEnviadaConCostos, { status })).toEqual({ status })
})

it('con la casilla, o apagado, no toca nada ni lee el producto', async () => {
  const cuerpo = { cost: 99, soldByWeight: true }
  permiso.mockResolvedValue(true)
  expect(await mandar(c.edicionSinCosto(), cuerpo)).toEqual(cuerpo)
  permiso.mockResolvedValue(false)
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  expect(await mandar(c.edicionSinCosto(), cuerpo)).toEqual(cuerpo)
  expect(prismaMock.product.findFirst).not.toHaveBeenCalled()
})
