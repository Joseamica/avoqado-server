import { prismaMock } from '../../../__helpers__/setup'
import { ventasDeComandas, anexarMesaYTiempos } from '@/services/mobile/kdsCapacidades'
import { formatKdsOrderConVenta } from '@/services/mobile/kds.mobile.service'

it('kitchen keeps a renamed immediate label and a removed standard course by line identity', async () => {
  prismaMock.order.findMany.mockResolvedValue([{ id: 'order', type: 'DINE_IN', status: 'CONFIRMED', table: { number: '8' } }])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  prismaMock.orderItem.findMany.mockResolvedValue([
    { id: 'a', orderId: 'order', course: null, serviceCourse: { id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' } },
    { id: 'b', orderId: 'order', course: 'Con el postre', serviceCourse: { id: 'historic', label: 'Con el postre', kind: 'STANDARD' } },
  ])
  const ticket = {
    orderId: 'order',
    items: [
      { id: 'ka', orderItemId: 'a' },
      { id: 'kb', orderItemId: 'b' },
    ],
  }
  const sale = (await ventasDeComandas(db as any, 'venue', [ticket])).get('order')!
  const result = anexarMesaYTiempos({ items: [{ id: 'kb' }, { id: 'ka' }] }, ticket as any, sale)
  expect(result.items).toEqual([
    expect.objectContaining({ id: 'kb', course: 'Con el postre' }),
    expect.objectContaining({ id: 'ka', course: 'Al momento' }),
  ])
  expect(prismaMock.orderItem.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ select: expect.objectContaining({ serviceCourse: true }) }),
  )
})

it('kitchen gets the account name for a bar slot (etiqueta) and keeps tableNumber', async () => {
  prismaMock.order.findMany.mockResolvedValue([
    { id: 'o1', type: 'DINE_IN', status: 'CONFIRMED', customerName: 'Juan', table: { number: 'Barra 7', isTabSlot: true } },
    { id: 'o2', type: 'DINE_IN', status: 'CONFIRMED', customerName: null, table: { number: '5', isTabSlot: false } },
  ])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  const ventas = await ventasDeComandas(db as any, 'venue', [{ orderId: 'o1' }, { orderId: 'o2' }] as any)
  expect(ventas.get('o1')).toEqual(expect.objectContaining({ tableNumber: 'Barra 7', etiqueta: 'Juan' }))
  // Ola 9: en una mesa normal, `etiqueta` va null (el POS aplica su regla de nombre propio).
  expect(ventas.get('o2')).toEqual(expect.objectContaining({ tableNumber: '5', etiqueta: null }))
})

// hz:0dc01bdd:D1: el tipo se lee de la cuenta, como la mesa. Con el WiFi lento la ronda llega antes que «Para llevar», y la comanda se
// guardaba «En el local» para siempre mientras el papel ya decía «Para llevar».
it('kitchen reads the order type from the live order, not from the copy taken when the ticket was written', async () => {
  prismaMock.order.findMany.mockResolvedValue([
    { id: 'o1', type: 'TAKEOUT', status: 'CONFIRMED', customerName: null, table: { number: '5', isTabSlot: false } },
  ])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  const comanda = { id: 'k1', orderId: 'o1', orderNumber: '1', orderType: 'DINE_IN', status: 'NEW', items: [], createdAt: new Date() }
  const venta = (await ventasDeComandas(db as any, 'venue', [comanda] as any)).get('o1')
  expect(formatKdsOrderConVenta(comanda, venta).orderType).toBe('TAKEOUT')
  // Sin su venta (una comanda manual), lo que trae.
  expect(formatKdsOrderConVenta({ ...comanda, orderId: null }).orderType).toBe('DINE_IN')
})

// hz:15ec4b14:D25: el mesero escribe «alérgico a la nuez» en «Nombre y notas» y la cocina no lo veía. Se lee de la cuenta viva: también
// aparece en las comandas que ya están en la pantalla si la nota se escribe o se corrige después.
describe('la nota de la cuenta llega a la pantalla de cocina (hz:15ec4b14:D25)', () => {
  const comanda = { id: 'k1', orderId: 'o1', orderNumber: '1', orderType: 'DINE_IN', status: 'NEW', items: [], createdAt: new Date() }
  const enCocina = async (orden: { status: string; specialRequests: string | null }) => {
    prismaMock.order.findMany.mockResolvedValue([
      { id: 'o1', type: 'DINE_IN', customerName: null, table: { number: '5', isTabSlot: false }, ...orden },
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([])
    const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
    return formatKdsOrderConVenta(comanda, (await ventasDeComandas(db as any, 'venue', [comanda] as any)).get('o1')).specialRequests
  }

  it('la que escribió el mesero, sin espacios de más', async () => {
    expect(await enCocina({ status: 'CONFIRMED', specialRequests: '  alérgico a la nuez \n mesa de Ana ' })).toBe(
      'alérgico a la nuez mesa de Ana',
    )
    expect(prismaMock.order.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ specialRequests: true }) }),
    )
  })

  it('sin nota, null: la pantalla no pinta un renglón vacío', async () => {
    expect(await enCocina({ status: 'CONFIRMED', specialRequests: null })).toBeNull()
    expect(await enCocina({ status: 'CONFIRMED', specialRequests: '   ' })).toBeNull()
  })

  // Al cancelar o juntar, el SERVIDOR escribe ahí «Cancelada: …» o «Fusionada en …»: no lo dijo el mesero ni es para la cocina.
  it('en una cuenta cancelada o juntada ese texto no es una nota', async () => {
    expect(await enCocina({ status: 'CANCELLED', specialRequests: 'Cancelada: el cliente se fue' })).toBeNull()
    expect(await enCocina({ status: 'DELETED', specialRequests: 'Fusionada en 102' })).toBeNull()
  })

  // Codex r1 #1: al separar, el pastel se va a la cuenta nueva y la comanda se queda en la original. Lo que se escriba en la nueva también es para él.
  it('tras separar, la comanda lleva la nota de las dos cuentas, sin repetir', async () => {
    const conDos = {
      ...comanda,
      items: [
        { id: 'r1', orderItemId: 'cafe', productName: 'Café', quantity: 1 },
        { id: 'r2', orderItemId: 'pastel', productName: 'Pastel', quantity: 1 },
      ],
    }
    const enCocinaCon = async (deLaNueva: { status: string; specialRequests: string | null }) => {
      const original = { status: 'CONFIRMED', specialRequests: 'sin nuez' }
      prismaMock.order.findMany.mockResolvedValue([
        { id: 'o1', type: 'DINE_IN', customerName: null, table: { number: '5', isTabSlot: false }, ...original },
      ])
      prismaMock.orderItem.findMany.mockResolvedValue([
        { id: 'cafe', orderId: 'o1', course: null, serviceCourse: null, order: original },
        { id: 'pastel', orderId: 'o2', course: null, serviceCourse: null, order: deLaNueva },
      ])
      const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
      return formatKdsOrderConVenta(conDos as any, (await ventasDeComandas(db as any, 'venue', [conDos] as any)).get('o1')).specialRequests
    }
    expect(await enCocinaCon({ status: 'CONFIRMED', specialRequests: 'sin lácteos' })).toBe('sin nuez · sin lácteos')
    expect(await enCocinaCon({ status: 'CONFIRMED', specialRequests: 'sin nuez' })).toBe('sin nuez')
    expect(await enCocinaCon({ status: 'CONFIRMED', specialRequests: null })).toBe('sin nuez')
    expect(await enCocinaCon({ status: 'CANCELLED', specialRequests: 'Cancelada: error' })).toBe('sin nuez')
    // De otra sucursal, nunca.
    expect(prismaMock.orderItem.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ order: { venueId: 'venue' } }) }),
    )
  })

  it('una comanda sin su venta no trae el campo', () => {
    expect(formatKdsOrderConVenta({ ...comanda, orderId: null }).specialRequests).toBeUndefined()
  })
})
