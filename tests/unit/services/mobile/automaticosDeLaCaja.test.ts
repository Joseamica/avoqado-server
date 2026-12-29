/**
 * hz:3d4be3d8:D3 · la lista de descuentos que la caja pone sola. Qué descuento puede ir solo lo decide `motivoNoEntraSolo`; aquí, que la lista
 * se lo pregunte a cada uno en CADA lectura y que lo que baja se pueda leer de regreso. La base de verdad: `catalogoConAutomaticos`.
 */
import { Prisma } from '@prisma/client'

import { leerFirmaDeReglaDeCaja } from '@/security'
import { automaticosDeLaCaja } from '@/services/mobile/automaticosDeLaCaja.service'
import prisma from '@/utils/prismaClient'

const findMany = (prisma as any).discount.findMany as jest.Mock
const EMITIDA = new Date('2026-12-28T18:00:00.000Z')

/** Como lo regresa Prisma: marcado, activo y sin nada que le impida ir solo. */
const fila = (cambio: object = {}) => ({
  id: 'd1',
  name: 'Tardes de café',
  priority: 2,
  active: true,
  type: 'PERCENTAGE',
  value: new Prisma.Decimal('20.0000'),
  scope: 'ITEM',
  targetItemIds: ['p1', 'p2'],
  targetCategoryIds: [],
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  ...cambio,
})

const lista = (...filas: object[]) => {
  findMany.mockResolvedValue(filas)
  return automaticosDeLaCaja('venue-1', EMITIDA)
}

it('cada regla baja con lo que la caja necesita, y su firma dice lo mismo', async () => {
  const [regla] = await lista(
    fila({
      value: new Prisma.Decimal('12.3456'),
      validFrom: new Date('2026-12-01T06:00:00.000Z'),
      validUntil: new Date('2027-01-31T06:00:00.000Z'),
      daysOfWeek: [1, 5],
      timeFrom: '17:00',
      timeUntil: '19:00',
    }),
  )
  const { firma, ...resto } = regla
  expect(resto).toEqual({
    id: 'd1',
    name: 'Tardes de café',
    value: 12.35,
    priority: 2,
    scope: 'ITEM',
    productIds: ['p1', 'p2'],
    categoryIds: [],
    validFrom: '2026-12-01T06:00:00.000Z',
    validUntil: '2027-01-31T06:00:00.000Z',
    daysOfWeek: [1, 5],
    timeFrom: '17:00',
    timeUntil: '19:00',
  })
  const { emitidaEn, ...firmado } = leerFirmaDeReglaDeCaja(firma, 'venue-1')!
  expect(emitidaEn).toEqual(EMITIDA)
  expect(Object.keys(firmado)).toHaveLength(8)
  expect(resto).toMatchObject(firmado)
})

it('de productos o de categorías: sólo viaja la lista de su alcance (la otra puede traer restos de antes)', async () => {
  const restos = { targetItemIds: ['p1'], targetCategoryIds: ['c1'] }
  const reglas = await lista(fila({ ...restos, id: 'a' }), fila({ ...restos, id: 'b', scope: 'CATEGORY' }))
  expect(reglas.map(r => [r.scope, r.productIds, r.categoryIds])).toEqual([
    ['ITEM', ['p1'], []],
    ['CATEGORY', [], ['c1']],
  ])
})

it('🔴 vuelve a preguntar si puede ir solo: un cupón o un cliente que se guardó al mismo tiempo lo deja fuera, y los demás siguen', async () => {
  const reglas = await lista(
    fila({ id: 'con-cupon', couponCodes: [{ id: 'c' }] }),
    fila({ id: 'de-un-cliente', customerDiscounts: [{ id: 'x' }] }),
    fila({ id: 'con-aprobacion', requiresApproval: true }),
    fila({ id: 'de-referidos', source: 'REFERRAL_TIER' }),
    fila({ id: 'bueno' }),
  )
  expect(reglas.map(r => r.id)).toEqual(['bueno'])
})

it.each([
  ['un % que redondeado es 100', { value: new Prisma.Decimal('99.9960') }],
  ['un % que redondeado es 0', { value: new Prisma.Decimal('0.0040') }],
  ['un día que no existe', { daysOfWeek: [7] }],
  ['una hora mal escrita', { timeFrom: '5 pm', timeUntil: '7 pm' }],
])('lo que después no se podría leer no baja, y no tira a los demás: %s', async (_n, raro) => {
  expect((await lista(fila({ id: 'raro', ...raro }), fila({ id: 'bueno' }))).map(r => r.id)).toEqual(['bueno'])
})

it('una hora vacía es sin hora, como en el motor', async () => {
  expect(await lista(fila({ timeFrom: '', timeUntil: '' }))).toMatchObject([{ timeFrom: null, timeUntil: null }])
})

it('🔴 si no se puede leer, falla: una lista vacía borraría las reglas que la caja ya tiene', async () => {
  findMany.mockRejectedValue(new Error('sin base'))
  await expect(automaticosDeLaCaja('venue-1', EMITIDA)).rejects.toThrow('sin base')
})
