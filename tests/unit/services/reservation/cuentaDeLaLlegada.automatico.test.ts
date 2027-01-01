/**
 * 🔴 DINERO (hz:2eb4740a:D14) · la cuenta de una cita sabe de qué grupo es la clienta: le toca el descuento de su grupo, a los demás el que es
 * para todos, y la rebaja nunca se come lo que ya pagó. Lo que dice el total previsto es lo que nace. El recorrido completo, contra Postgres:
 * `descuento-automatico-en-la-cita.integration.test.ts`.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))

import { Prisma } from '@prisma/client'
import { createOrderFromReservation } from '@/services/reservation/createOrderFromReservation'
import { cuentaPrevista, totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'
import { prismaMock } from '@tests/__helpers__/setup'

const D = (n: number) => new Prisma.Decimal(n)
const CITA = { venueId: 'venue-1', reservationId: 'reserva-1' }
const suGrupo = prismaMock.customer.findFirst as jest.Mock

const descuento = (cambio: object) => ({
  type: 'PERCENTAGE',
  scope: 'ITEM',
  active: true,
  autoApplyInPos: true,
  priority: 0,
  targetItemIds: [],
  targetCategoryIds: [],
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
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
const PARA_TODOS = descuento({ id: 'general', name: 'Martes', value: D(10) })
const DEL_GRUPO = descuento({
  id: 'del-grupo',
  name: 'Clientas frecuentes',
  value: D(30),
  customerGroupId: 'grupo-a',
  customerGroup: { active: true },
})

/** Un corte de $50. */
const reserva = (cambio: object = {}) =>
  prismaMock.reservation.findFirst.mockResolvedValue({
    id: CITA.reservationId,
    status: 'CHECKED_IN',
    startsAt: new Date('2026-12-29T18:00:00.000Z'),
    changedToReservationId: null,
    productId: 'corte',
    productIds: [],
    partySize: 1,
    tableId: null,
    customerId: 'cliente-1',
    guestName: 'Ana',
    guestPhone: null,
    guestEmail: null,
    specialRequests: null,
    assignedStaffId: null,
    modifiers: [],
    depositStatus: null,
    depositAmount: null,
    refundStatus: null,
    depositSettledAt: null,
    aggregatorBooking: null,
    ...cambio,
  } as any)
const esDelGrupo = (id: string | null) => suGrupo.mockResolvedValue({ customerGroup: id && { id }, juntadaCon: null })

beforeEach(() => {
  jest.resetAllMocks()
  prismaMock.order.findFirst.mockResolvedValue(null)
  prismaMock.creditTransaction.findMany.mockResolvedValue([])
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
  prismaMock.product.findMany.mockResolvedValue([
    { id: 'corte', name: 'Corte', sku: 'COR', price: D(50), taxRate: D(0), categoryId: 'cabello', category: { name: 'Cabello' } },
  ] as any)
  prismaMock.discount.findMany.mockResolvedValue([DEL_GRUPO, PARA_TODOS] as any)
  prismaMock.order.create.mockResolvedValue({ id: 'cuenta-1' } as any)
  prismaMock.orderItem.create.mockResolvedValue({ id: 'renglon-1' } as any)
  reserva()
  esDelGrupo('grupo-a')
})

/** Lo que dijo el total previsto, lo que nació, y la fila de su descuento. */
async function llega() {
  const previsto = Number(await totalDeLaLlegada(prismaMock as any, CITA))
  await createOrderFromReservation(prismaMock as any, CITA)
  const { total, discountAmount } = (prismaMock.order.create as jest.Mock).mock.calls[0][0].data
  const filas = (prismaMock.orderDiscount.create as jest.Mock).mock.calls.map(([c]) => [c.data.name, c.data.type, Number(c.data.value)])
  return { previsto, nace: [total, discountAmount].map(Number), filas }
}

it('la clienta es del grupo: su cuenta nace con el 30 % de su grupo, y el total previsto dice lo mismo', async () => {
  expect(await llega()).toEqual({ previsto: 35, nace: [35, 15], filas: [['Clientas frecuentes', 'PERCENTAGE', 30]] })
  expect(suGrupo.mock.calls[0][0].where).toEqual({ id: 'cliente-1', venueId: 'venue-1' })
})

it('hz:2eb4740a:D14 · su producto se agregó a la hora de la cita, tenga o no descuento, llegue cuando llegue', async () => {
  const seAgrego = () => (prismaMock.orderItem.create as jest.Mock).mock.calls.map(([c]) => c.data.agregadoEn)
  await llega()
  prismaMock.discount.findMany.mockResolvedValue([])
  await llega()
  expect(seAgrego()).toEqual([new Date('2026-12-29T18:00:00.000Z'), new Date('2026-12-29T18:00:00.000Z')])
})

it('con un monto: «$12 menos» del grupo contra el 10 % para todos', async () => {
  prismaMock.discount.findMany.mockResolvedValue([PARA_TODOS, { ...DEL_GRUPO, type: 'FIXED_AMOUNT', value: D(12) }] as any)
  expect(await llega()).toEqual({ previsto: 38, nace: [38, 12], filas: [['Clientas frecuentes', 'FIXED_AMOUNT', 12]] })
})

it.each<[string, () => void]>([
  ['no es de ningún grupo', () => esDelGrupo(null)],
  ['es de otro grupo', () => esDelGrupo('grupo-b')],
  ['es una invitada sin ficha', () => reserva({ customerId: null })],
])('la clienta %s: la que es para todos', async (_n, prepara) => {
  prepara()
  expect(await llega()).toEqual({ previsto: 45, nace: [45, 5], filas: [['Martes', 'PERCENTAGE', 10]] })
})

it('🔴 ya pagó $45 de anticipo en línea: de los $15 de su grupo sólo entran $5', async () => {
  reserva({ depositStatus: 'PAID', depositAmount: D(45) })
  const cuenta = await cuentaPrevista(prismaMock as any, CITA)
  expect([cuenta!.descuento, cuenta!.descuentoQueNoCupo, cuenta!.total].map(Number)).toEqual([5, 10, 45])
})

it('si el negocio no tiene ningún descuento que se ponga solo, no pregunta por el grupo', async () => {
  prismaMock.discount.findMany.mockResolvedValue([])
  expect(Number(await totalDeLaLlegada(prismaMock as any, CITA))).toBe(50)
  expect(suGrupo).not.toHaveBeenCalled()
})
