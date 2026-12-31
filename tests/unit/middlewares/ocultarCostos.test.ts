import express from 'express'
import request from 'supertest'
import { getCorsConfig } from '@/config/corsOptions'
import { ocultarContacto } from '@/middlewares/ocultarContacto.middleware'
import { exigirVerCostos, ocultarCostos, veLosCostos } from '@/middlewares/ocultarCostos.middleware'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
const permiso = tienePermisoEnVenue as jest.Mock

/** La salida única de «Ver costos y márgenes» (hz:e255fb63:D1), montada junto a la del contacto como en `routes/index.ts`. */
const cuerpo = { product: { name: 'Café', price: 45, cost: 13.5791 }, customer: { firstName: 'Ana', phone: '5512345678' } }
const app = express()
app.use([ocultarContacto, ocultarCostos])
app.get('/venues/v/solo-dinero', exigirVerCostos, (_req, res) => void res.json({ profit: 1 }))
app.use((req, res) => void res.status(req.path.endsWith('/nuevo') ? 201 : 200).json(cuerpo))
app.use((e: any, _req: any, res: any, _next: any) => void res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message }))

const antes = { ...process.env }
beforeEach(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  permiso.mockReset().mockResolvedValue(false)
})
afterAll(() => {
  process.env = antes
})
const pedir = async (ruta: string) => JSON.stringify((await request(app).get(ruta)).body)

it('sin la casilla el costo sale en null y el precio de venta igual; con ella, todo como hoy', async () => {
  expect(await pedir('/venues/v/products')).toContain('"price":45,"cost":null')
  expect(permiso).toHaveBeenCalledWith(expect.anything(), 'inventory:view-costs')
  permiso.mockResolvedValue(true)
  expect(await pedir('/venues/v/products')).toContain('"cost":13.5791')
})

it('🔴 a quien se le tapó algo se le dice, para que el panel no lo pinte como $0.00 (Codex panel r1 #2)', async () => {
  const marca = async () => (await request(app).get('/venues/v/products')).headers['x-costos-ocultos']
  expect(await marca()).toBe('1')
  permiso.mockResolvedValue(true)
  expect(await marca()).toBeUndefined()
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '0'
  permiso.mockResolvedValue(false)
  expect(await marca()).toBeUndefined()
  // Sin exponerla, el navegador no se la enseña al panel.
  expect(getCorsConfig('development').exposedHeaders).toContain('X-Costos-Ocultos')
})

it('las dos casillas a la vez: cada una tapa lo suyo según SU permiso', async () => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  expect(await pedir('/venues/v/orders/o1')).not.toMatch(/13\.5791|5512345678/)
  permiso.mockImplementation(async (_req, p) => p === 'customers:view-contact')
  const texto = await pedir('/venues/v/orders/o1')
  expect(texto).toContain('5512345678')
  expect(texto).not.toContain('13.5791')
})

it('si el permiso no se puede leer, se tapa; y conserva el código de la respuesta', async () => {
  permiso.mockRejectedValue(new Error('base caída'))
  const r = await request(app).get('/venues/v/products/nuevo')
  expect(r.status).toBe(201)
  expect(r.body.product.cost).toBeNull()
})

it.each(['/venues/v/accounting/income-statement', '/venues/v/work-orders/w1', '/organizations/o/master-catalog/items'])(
  '%s se ve con su propio permiso: ni se pregunta',
  async ruta => {
    expect(await pedir(ruta)).toContain('13.5791')
    expect(permiso).not.toHaveBeenCalledWith(expect.anything(), 'inventory:view-costs')
  },
)

it('un nombre parecido, o en la búsqueda, no la exenta', async () => {
  for (const ruta of [
    '/venues/v/products?x=/accounting/',
    '/venues/v/accounting-old',
    '/venues/v/work-orders-old',
    '/venues/v/master-catalog/changes',
  ])
    expect(await pedir(ruta)).not.toContain('13.5791')
})

it('lo que es sólo dinero contesta 403 con su clave, y con la casilla pasa', async () => {
  const r = await request(app).get('/venues/v/solo-dinero')
  expect([r.status, r.body]).toEqual([403, { code: 'COSTOS_OCULTOS', message: 'Para esto necesitas ver costos. Pídeselo a un gerente.' }])
  permiso.mockResolvedValue(true)
  expect(await pedir('/venues/v/solo-dinero')).toBe('{"profit":1}')
})

it('una petición lo lee una vez por negocio', async () => {
  const req = { params: { venueId: 'v' } } as any
  await Promise.all([veLosCostos(req), veLosCostos(req)])
  expect(permiso).toHaveBeenCalledTimes(1)
})

it('apagado (etapa A), y siempre en producción, no cambia nada ni pregunta', async () => {
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  expect(await pedir('/venues/v/products')).toContain('13.5791')
  expect(await pedir('/venues/v/solo-dinero')).toBe('{"profit":1}')
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  const entorno = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    expect(await pedir('/venues/v/products')).toContain('13.5791')
  } finally {
    process.env.NODE_ENV = entorno
  }
  expect(permiso).not.toHaveBeenCalledWith(expect.anything(), 'inventory:view-costs')
})
