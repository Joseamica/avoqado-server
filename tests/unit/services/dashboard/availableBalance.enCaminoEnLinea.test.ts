/**
 * hz:52f90cc6:D11 — Un cobro en línea (liga, tienda, Checkout) no tiene `VenueTransaction`: se quedaba «En camino» para siempre.
 * Cuenta «En camino» 7 días desde que se cobró y luego como acreditado. Su devolución va del mismo lado que el cobro.
 */
import { getAvailableBalance } from '@/services/dashboard/availableBalance.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/dashboard/cashCloseout.dashboard.service', () => ({
  getLastCloseoutDate: jest.fn().mockResolvedValue(new Date('2000-01-01T00:00:00.000Z')),
}))

const AHORA = new Date('2026-12-30T18:00:00.000Z')
const haceDias = (dias: number, ms = 0) => new Date(AHORA.getTime() - dias * 86_400_000 + ms)

const enLinea = (extra: Record<string, unknown> = {}) => ({
  id: 'p1',
  type: 'REGULAR',
  amount: 500,
  tipAmount: 0,
  feeAmount: 5,
  method: 'CREDIT_CARD',
  fundsFlow: 'AVOQADO_PROCESSED',
  ecommerceMerchantId: 'ecm1',
  merchantAccountId: null,
  createdAt: haceDias(8),
  transaction: null,
  transactionCost: null,
  ...extra,
})
const devolucion = (extra: Record<string, unknown> = {}) =>
  enLinea({ id: 'r1', type: 'REFUND', amount: -500, feeAmount: -5, ecommerceMerchantId: null, createdAt: haceDias(0), ...extra })

/** La 1.ª consulta cruda es la de los cobros devueltos (si hay devoluciones); la última, la del efectivo. */
const con = (pagos: unknown[], ...crudas: unknown[][]) => {
  ;(prismaMock.payment.findMany as jest.Mock).mockResolvedValueOnce(pagos)
  for (const filas of crudas) (prismaMock.$queryRaw as jest.Mock).mockResolvedValueOnce(filas)
}

describe('getAvailableBalance — un cobro en línea deja de estar «En camino»', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: AHORA, doNotFake: ['setImmediate', 'nextTick'] })
    ;(prismaMock.payment.findMany as jest.Mock).mockReset()
    ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockResolvedValue([])
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
  })
  afterEach(() => jest.useRealTimers())

  it('de hoy: sigue «En camino», neto de su comisión', async () => {
    con([enLinea({ createdAt: AHORA })])
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 0, pendingSettlement: 495, uncostedAmount: 495 })
  })

  it('justo antes de los 7 días sigue; al cumplirlos ya cuenta como acreditado y no promete fecha', async () => {
    con([enLinea({ createdAt: haceDias(7, 1) })])
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 0, pendingSettlement: 495 })
    con([enLinea({ createdAt: haceDias(7) })])
    expect(await getAvailableBalance('v')).toMatchObject({
      availableNow: 495,
      pendingSettlement: 0,
      totalSales: 500,
      uncostedAmount: 495,
      estimatedNextSettlement: { date: null, amount: 0 },
    })
  })

  it('de antes de `fundsFlow`: lo reconoce por su comercio en línea', async () => {
    con([enLinea({ fundsFlow: null })])
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 495, pendingSettlement: 0 })
  })

  it('importado o sin marca (ni `fundsFlow` ni comercio en línea): no se mueve', async () => {
    con([enLinea({ fundsFlow: null, ecommerceMerchantId: null, createdAt: haceDias(200) })])
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 0, pendingSettlement: 500 })
  })

  it('devuelto hoy, cobrado hace 8 días: los dos del lado de lo acreditado, y se anulan', async () => {
    con(
      [enLinea(), devolucion()],
      [{ refundId: 'r1', createdAt: haceDias(8), fundsFlow: 'AVOQADO_PROCESSED', ecommerceMerchantId: 'ecm1' }],
    )
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 0, pendingSettlement: 0 })
  })

  it('devolución de un cobro que sigue en camino: resta de «En camino»', async () => {
    con(
      [enLinea({ createdAt: haceDias(2) }), devolucion({ amount: -200, feeAmount: 0 })],
      [{ refundId: 'r1', createdAt: haceDias(2), fundsFlow: 'AVOQADO_PROCESSED', ecommerceMerchantId: 'ecm1' }],
    )
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: 0, pendingSettlement: 295 })
  })

  it('devolución sin marca de un cobro viejo en línea: la reconoce por su cobro', async () => {
    con([devolucion({ fundsFlow: null })], [{ refundId: 'r1', createdAt: haceDias(60), fundsFlow: null, ecommerceMerchantId: 'ecm1' }])
    expect(await getAvailableBalance('v')).toMatchObject({ availableNow: -500, pendingSettlement: 0 })
  })

  it('sin devoluciones no hace ninguna consulta de más', async () => {
    con([enLinea()])
    await getAvailableBalance('v')
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1) // la del efectivo
  })
})
