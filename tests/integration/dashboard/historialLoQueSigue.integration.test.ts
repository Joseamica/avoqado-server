/**
 * hz:15ec4b14:D2, contra Postgres REAL: el Historial de ventas del panel baja de 100 en 100 mientras el negocio sigue vendiendo. Por
 * número de página, una venta nueva (o una tocada, cuando la lista iba por última modificación) recorría a las demás: se repetían o
 * no salían nunca. Ahora se pide «lo que sigue después de la última que ya tengo», por la fecha que enseña la lista, que no cambia.
 */
import { Prisma } from '@prisma/client'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { getOrdersData } from '@/controllers/dashboard/order.dashboard.controller'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('historial-lo-que-sigue')
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

const D = (x: number) => new Prisma.Decimal(x)
const MEDIODIA = new Date('2026-12-01T18:00:00.000Z')

const venta = (createdAt: Date, venueId = m.venueId, status: 'COMPLETED' | 'PENDING' = 'COMPLETED') => {
  const id = cuid()
  return prisma.order.create({
    data: {
      id,
      venueId,
      orderNumber: `${m.key}-${id}`,
      subtotal: D(100),
      discountAmount: D(0),
      taxAmount: D(0),
      total: D(100),
      paidAmount: D(100),
      remainingBalance: D(0),
      status,
      paymentStatus: 'PAID',
      createdAt,
    },
  })
}
/** Siete ventas: una por hora y, en medio, tres al mismo instante. De la más nueva a la más vieja, como la lista. */
const sembrar = async () => {
  const horas = [0, 1, 2, 2, 2, 3, 4]
  const ventas = []
  for (const h of horas) ventas.push(await venta(new Date(MEDIODIA.getTime() - h * 3_600_000)))
  return ventas.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1)).map(v => v.id)
}

type Pagina = { data: Array<{ id: string }>; meta: { total: number; nextCursor: string | null } }
async function pedir(query: Record<string, string>): Promise<Pagina> {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await getOrdersData(
    { params: { venueId: m.venueId }, query: { responseMode: 'paginated-v1', pageSize: '3', orden: 'creacion', ...query } } as any,
    res,
    next,
  )
  expect(next).not.toHaveBeenCalled()
  return res.json.mock.calls[0][0]
}
const ids = (p: Pagina) => p.data.map(f => f.id)

describe('Historial de ventas · lo que sigue después de la última', () => {
  it('🔴 mientras se baja entra una venta, se toca una que falta y se cancela una ya vista: cada una de las demás sale una sola vez', async () => {
    const [a, b, c, d, e, f, g] = await sembrar()
    const una = await pedir({ page: '1' })
    expect(ids(una)).toEqual([a, b, c])

    await venta(new Date(MEDIODIA.getTime() + 60_000))
    await prisma.order.update({ where: { id: f }, data: { customerName: 'Mesa de atrás' } })
    await prisma.order.update({ where: { id: a }, data: { status: 'CANCELLED' } })

    const dos = await pedir({ page: '2', despuesDe: una.meta.nextCursor! })
    expect(ids(dos)).toEqual([d, e, f])
    const tres = await pedir({ page: '3', despuesDe: dos.meta.nextCursor! })
    expect(ids(tres)).toEqual([g])
    expect(tres.meta.nextCursor).toBeNull()
    // El total es el de la lista entera, no lo que falta: es el que enseña la pestaña.
    expect(tres.meta.total).toBe(7)
  })

  it('una lista que acaba justo al llenar la página dice que ya no hay más', async () => {
    const [a, b, c, d, e, f, g] = await sembrar()
    await prisma.order.delete({ where: { id: g } })
    const una = await pedir({ page: '1' })
    const dos = await pedir({ page: '2', despuesDe: una.meta.nextCursor! })
    expect([...ids(una), ...ids(dos)]).toEqual([a, b, c, d, e, f])
    expect(dos.meta.nextCursor).toBeNull()
  })

  it('respeta los filtros y la sucursal: «lo que sigue» nunca trae lo que la lista no pidió', async () => {
    const [, , , d] = await sembrar()
    await venta(new Date(MEDIODIA.getTime() - 5 * 3_600_000), m.venueId, 'PENDING')
    const una = await pedir({ page: '1' })
    const resto = await pedir({ page: '2', pageSize: '50', despuesDe: una.meta.nextCursor!, statuses: 'COMPLETED' })
    expect(ids(resto)).toHaveLength(4)
    expect(ids(resto)[0]).toBe(d)
    const delFuturo = await pedir({ page: '2', despuesDe: una.meta.nextCursor!, startDate: MEDIODIA.toISOString() })
    expect(ids(delFuturo)).toEqual([])
  })

  it('sin `despuesDe` sigue por número de página', async () => {
    const [, , , d, e, f] = await sembrar()
    expect(ids(await pedir({ page: '2' }))).toEqual([d, e, f])
  })

  it('un panel ya abierto, que no pide el orden, recibe lo mismo que antes: por última modificación y sin `nextCursor` (Codex r8 #7)', async () => {
    const [a, b, , , , , g] = await sembrar()
    await prisma.order.update({ where: { id: g }, data: { customerName: 'Editada hoy' } })
    const una = await pedir({ page: '1', orden: '' })
    expect(ids(una)[0]).toBe(g)
    expect(una.meta).not.toHaveProperty('nextCursor')
    const todas = [una, await pedir({ page: '2', orden: '' }), await pedir({ page: '3', orden: '' })].flatMap(ids)
    expect(new Set(todas).size).toBe(7)
    expect(todas).toEqual(expect.arrayContaining([a, b]))
  })
})
