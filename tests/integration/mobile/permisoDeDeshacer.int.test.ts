/**
 * «Deshacer separación» lo hace quien puede separar (founder, 22-dic-2026, «A»: hz:14c40593:D4); juntar cuentas sigue pidiendo
 * `orders:merge`. Por las cuatro puertas (el POS, la terminal, la cola sin red y el MCP), con la persona y su puesto REALES en la base.
 *
 * La mesa es la Mesa 4 de `mesaSeparada`: $247.50 sin separar; separada, «Mesa 4» $118.80 y «Mesa 4 - 2» $128.70.
 */
import { randomUUID } from 'crypto'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { StaffRole } from '@prisma/client'
import request from 'supertest'
import { resolveScope } from '@/mcp/scope'
import { registerTableTools } from '@/mcp/tools/tables'
import mobileRouter from '@/routes/mobile.routes'
import tpvRouter from '@/routes/tpv.routes'
import prisma from '@/utils/prismaClient'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import { borrarLasMesas, mesa4, renglon, separarRefrescoYPozole } from '@tests/__helpers__/mesaSeparada'

// Sólo la sesión (el JWT) la dan las cabeceras: el puesto, el permiso, la sucursal y la mesa se resuelven de verdad.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'WAITER' }
    next()
  },
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.setTimeout(120_000)
afterAll(borrarLasMesas)

const app = express()
app.use(express.json())
app.use('/pos', mobileRouter)
app.use('/tpv', tpvRouter)
app.use((err: any, _req: Request, res: Response, _next: NextFunction) =>
  res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }),
)

type Pedido = { venueId: string; staffId: string; destino: string; origen: string; deshacerSeparacion?: unknown }
const sesion = (p: Pedido) => ({ 'x-test-staff': p.staffId, 'x-test-venue': p.venueId })

const porLaRuta = (base: string) => async (p: Pedido) => {
  const r = await request(app)
    .post(`${base}/venues/${p.venueId}/orders/${p.destino}/merge`)
    .set(sesion(p))
    .send({ sourceOrderId: p.origen, porCuenta: true, deshacerSeparacion: p.deshacerSeparacion })
  return r.status === 200 ? 'HECHO' : `${r.status} ${r.body.required ?? r.body.code}`
}

const porLaCola = async (p: Pedido) => {
  const { orderId, sourceOrderId } = { orderId: p.destino, sourceOrderId: p.origen }
  const payload = { orderId, sourceOrderId, porCuenta: true, deshacerSeparacion: p.deshacerSeparacion }
  const r = await request(app)
    .post(`/pos/venues/${p.venueId}/sync/intents`)
    .set(sesion(p))
    .send({ deviceId: 'tableta-1', intents: [{ id: randomUUID(), type: 'MERGE_ORDERS', payload }] })
  const [ack] = r.body.data
  return ack.status === 'ACKED' ? 'HECHO' : ack.errorCode
}

const herramienta = async (p: Pedido, nombre: string, args: Record<string, unknown>) => {
  const tools = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
  const alcance = { ...(await resolveScope(p.staffId, p.venueId)), scopes: ['mcp:read', 'mcp:write'] }
  registerTableTools({ tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never, alcance)
  try {
    const r = JSON.parse((await tools.get(nombre)!({ venueId: p.venueId, ...args })).content[0].text)
    return r.ok ? 'HECHO' : r.code
  } catch (err) {
    return (err as Error).message.replace(` for venue ${p.venueId}`, '')
  }
}
// El MCP no trae `deshacerSeparacion`: deshace siempre, salvo `keepCurrentAmounts: true`, que es juntar.
const porElMcp = (p: Pedido) =>
  herramienta(p, 'undo_table_check_split', {
    originalOrderId: p.destino,
    splitOrderId: p.origen,
    ...(p.deshacerSeparacion === true ? {} : { keepCurrentAmounts: true }),
  })

const PUERTAS: Array<[puerta: string, pedir: (p: Pedido) => Promise<string>, sin: (permiso: string) => string]> = [
  ['el POS', porLaRuta('/pos'), permiso => `403 ${permiso}`],
  ['la terminal', porLaRuta('/tpv'), permiso => `403 ${permiso}`],
  ['la cola sin red', porLaCola, () => 'PERMISSION_DENIED'],
  ['el MCP', porElMcp, permiso => `Missing permission ${permiso}`],
]

/** La Mesa 4 ya separada (TRIAL: sin candados de plan), de una persona con ese puesto de fábrica y su panel, que el asistente pide (hz:e255fb63:D1). */
async function separadaPor(role: StaffRole) {
  const m = await mesa4()
  await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
  await prisma.staffVenue.updateMany({ where: { venueId: m.venueId, staffId: m.staffId }, data: { role } })
  await prisma.venueRolePermission.create({
    data: { venueId: m.venueId, role, modifiedBy: m.staffId, ...listaExacta(role, ['panel:access']) },
  })
  return { ...m, destino: m.orderId, origen: await separarRefrescoYPozole(m) }
}
const cuentas = async (...ids: string[]) => {
  const filas = await prisma.order.findMany({
    where: { id: { in: ids } },
    select: { id: true, total: true, mergedIntoOrderId: true },
    take: ids.length,
  })
  return ids.map(id => {
    const { total, mergedIntoOrderId } = filas.find(f => f.id === id)!
    return [Number(total), mergedIntoOrderId]
  })
}

it.each(PUERTAS)('por %s, un MESERO de fábrica deshace la separación que hizo', async (_puerta, pedir) => {
  const m = await separadaPor('WAITER')

  expect(await pedir({ ...m, deshacerSeparacion: true })).toBe('HECHO')

  expect(await cuentas(m.destino, m.origen)).toEqual([
    [247.5, null],
    [0, m.destino],
  ])
})

it('juntar sigue siendo de quien trae orders:merge: el mismo MESERO no junta esa pareja ni dos mesas, por ninguna puerta', async () => {
  const m = await separadaPor('WAITER')
  const otra = await prisma.table.create({
    data: { venueId: m.venueId, number: '9', capacity: 4, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  const { id: deLaOtra } = await prisma.order.create({
    data: { venueId: m.venueId, tableId: otra.id, orderNumber: randomUUID(), servedById: m.staffId, subtotal: 50, taxAmount: 0, total: 50 },
  })
  await renglon(deLaOtra, 'Agua', 50, 0, 1)
  await prisma.table.update({ where: { id: otra.id }, data: { currentOrderId: deLaOtra } })

  for (const [puerta, pedir, sin] of PUERTAS) {
    expect([puerta, await pedir(m)]).toEqual([puerta, sin('orders:merge')])
    expect([puerta, await pedir({ ...m, origen: deLaOtra })]).toEqual([puerta, sin('orders:merge')])
  }
  const { number } = await prisma.table.findUniqueOrThrow({ where: { id: m.tableId }, select: { number: true } })
  const porMesa = { targetNumber: number, sourceNumber: '9' }
  expect(await herramienta(m, 'merge_table_check', porMesa)).toBe('Missing permission orders:merge')
  expect(await cuentas(m.destino, m.origen, deLaOtra)).toEqual([
    [118.8, null],
    [128.7, null],
    [50, null],
  ])
})

it('sólo el `true` exacto baja el permiso: con "true" el MESERO recibe el de juntar y nada se deshace', async () => {
  const m = await separadaPor('WAITER')
  for (const [puerta, pedir, sin] of PUERTAS.slice(0, 3)) {
    for (const deshacerSeparacion of ['true', 1, { a: 1 }, null, false]) {
      expect([puerta, await pedir({ ...m, deshacerSeparacion })]).toEqual([puerta, sin('orders:merge')])
    }
  }
  expect(await cuentas(m.destino, m.origen)).toEqual([
    [118.8, null],
    [128.7, null],
  ])
})

it('quien no puede separar (HOST, sin orders:update) tampoco deshace, por ninguna puerta', async () => {
  const m = await separadaPor('HOST')
  for (const [puerta, pedir, sin] of PUERTAS) {
    expect([puerta, await pedir({ ...m, deshacerSeparacion: true })]).toEqual([puerta, sin('orders:update')])
  }
  expect(await cuentas(m.destino, m.origen)).toEqual([
    [118.8, null],
    [128.7, null],
  ])
})
