/**
 * «Pagos» de la TPV con el historial recortado (`orders:read-all` apagado): sólo los cobros que procesó la persona o los de
 * una cuenta suya. El `staffId` que manda la terminal sólo puede acotar más, nunca ampliar. El conteo usa el mismo `where`.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { getPayments } from '@/services/tpv/payment.tpv.service'
import { wherePagosVisibles } from '@/services/shared/alcanceDeHistorial'

const PROPIO = { todo: false as const, staffId: 'cstaffaaaaaaaaaaaaaaaaaaa' }

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prismaMock)))
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.payment.count.mockResolvedValue(0)
  prismaMock.staff.findFirst.mockResolvedValue({ id: 'cotraaaaaaaaaaaaaaaaaaaaa' } as any)
})

const whereDeLaLista = () => (prismaMock.payment.findMany as jest.Mock).mock.calls[0][0].where

it('sin el permiso, la lista y su conteo traen sólo lo visible', async () => {
  await getPayments('venue-1', 10, 1, { alcance: PROPIO })
  const where = whereDeLaLista()
  expect(where.AND).toEqual([wherePagosVisibles(PROPIO)])
  const conteo = (prismaMock.payment.count as jest.Mock).mock.calls.map(c => c[0].where).find(w => w !== undefined && w.AND)
  expect(conteo).toBe(where)
})

it('🔴 sin el permiso, pedir los cobros de otra persona no amplía nada: se suman las dos condiciones', async () => {
  await getPayments('venue-1', 10, 1, { staffId: 'cotraaaaaaaaaaaaaaaaaaaaa', alcance: PROPIO })
  const where = whereDeLaLista()
  expect(where.processedById).toBe('cotraaaaaaaaaaaaaaaaaaaaa')
  expect(where.AND).toEqual([wherePagosVisibles(PROPIO)])
})

it('con el permiso, la lista es la de hoy', async () => {
  await getPayments('venue-1', 10, 1, { alcance: { todo: true } })
  expect(whereDeLaLista()).toEqual({ venueId: 'venue-1' })
})

it('🔴 sin el permiso y sin cobros propios, la respuesta no trae el total ni la fecha de los cobros de la sucursal', async () => {
  const r = await getPayments('venue-1', 10, 1, { alcance: PROPIO })
  expect(r.meta.diagnostics).toBeUndefined()
  expect(prismaMock.payment.findFirst).not.toHaveBeenCalled()
  expect((prismaMock.payment.count as jest.Mock).mock.calls.every(c => c[0]?.where?.AND)).toBe(true)
})

// El «Origen» que la TPV pinta en «Detalle del pago» sale de la orden: `source`, `type` y su llave distinguen una venta de «Cobrar».
it('cada cobro trae el origen y el tipo de su orden', async () => {
  await getPayments('venue-1', 10, 1)
  const { include } = (prismaMock.payment.findMany as jest.Mock).mock.calls[0][0]
  expect(include.order.select).toMatchObject({ source: true, type: true, externalId: true, table: true })
})

// hz:15ec4b14:D7: la terminal busca el cobro que le pidió abrir una caja aunque no esté entre los últimos.
it('🔴 un cobro por su id: sólo el de esa sucursal, y sin el permiso sólo si es visible', async () => {
  await getPayments('venue-1', 1, 1, { paymentId: 'pay-1', alcance: PROPIO })
  const where = whereDeLaLista()
  expect(where).toMatchObject({ id: 'pay-1', venueId: 'venue-1' })
  expect(where.AND).toEqual([wherePagosVisibles(PROPIO)])
})
