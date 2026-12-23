/**
 * «Pagos» de la TPV con el historial recortado (`orders:read-all` apagado): sólo los cobros que procesó la persona o los de
 * una cuenta suya. El `staffId` que manda la terminal sólo puede acotar más, nunca ampliar. El conteo usa el mismo `where`.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { getPayments } from '@/services/tpv/payment.tpv.service'
import { NO_RETENIDA_HASTA_LLEGADA } from '@/services/online-ordering/alLlegar/visibilidad'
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

it('con el permiso, la lista es la de hoy; a la terminal que no conoce las pagadas al llegar (hz:be9ff982:D1) sólo se le esconden ésas', async () => {
  await getPayments('venue-1', 10, 1, { alcance: { todo: true }, pagadosAlLlegar: true })
  expect(whereDeLaLista()).toEqual({ venueId: 'venue-1' })
  ;(prismaMock.payment.findMany as jest.Mock).mockClear()
  await getPayments('venue-1', 10, 1, { alcance: { todo: true } })
  expect(whereDeLaLista()).toEqual({ venueId: 'venue-1', order: NO_RETENIDA_HASTA_LLEGADA })
  // Sin cobros a la vista, el diagnóstico tampoco cuenta ni fecha los escondidos.
  expect((prismaMock.payment.count as jest.Mock).mock.calls.at(-1)[0].where).toEqual(whereDeLaLista())
  expect((prismaMock.payment.findFirst as jest.Mock).mock.calls.at(-1)[0].where).toEqual(whereDeLaLista())
})

it('🔴 sin el permiso y sin cobros propios, la respuesta no trae el total ni la fecha de los cobros de la sucursal', async () => {
  const r = await getPayments('venue-1', 10, 1, { alcance: PROPIO })
  expect(r.meta.diagnostics).toBeUndefined()
  expect(prismaMock.payment.findFirst).not.toHaveBeenCalled()
  expect((prismaMock.payment.count as jest.Mock).mock.calls.every(c => c[0]?.where?.AND)).toBe(true)
})

// El «Origen» que la TPV pinta en «Detalle del pago» sale de la orden: `source` + `type` distinguen una venta de «Cobrar».
it('cada cobro trae el origen y el tipo de su orden', async () => {
  await getPayments('venue-1', 10, 1)
  const { include } = (prismaMock.payment.findMany as jest.Mock).mock.calls[0][0]
  expect(include.order.select).toMatchObject({ source: true, type: true, table: true })
})
