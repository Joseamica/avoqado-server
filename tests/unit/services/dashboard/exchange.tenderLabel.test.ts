/** hz:7f369ac9:D4: la diferencia cobrada con un tipo de pago del negocio (TENDER) trae su nombre en `settlement.tenderLabel` (opcional). */
import { prismaMock } from '@tests/__helpers__/setup'
import { getExchangeForDashboard } from '@/services/dashboard/exchange.dashboard.service'

const fila = (settlementMethod: string, result: unknown) => ({
  id: 'ex1',
  status: 'COMPLETED',
  reviewReason: null,
  createdAt: new Date('2026-10-26T18:00:00Z'),
  originalOrderId: 'o1',
  originalPaymentId: null,
  newOrderId: 'o2',
  differenceAmount: { mul: () => ({ toNumber: () => 5000 }) },
  chargePaymentId: null,
  staffId: 's1',
  reviewedAt: null,
  reviewedById: null,
  reviewNote: null,
  returnedAmount: { mul: () => ({ toNumber: () => 10000 }) },
  takenAmount: { mul: () => ({ toNumber: () => 15000 }) },
  settlementKind: 'COLLECT',
  settlementMethod,
  lines: null,
  result,
})

beforeEach(() => {
  ;(prismaMock.order.findMany as jest.Mock).mockResolvedValue([])
  ;(prismaMock.staff.findMany as jest.Mock).mockResolvedValue([])
  ;(prismaMock.payment.findFirst as jest.Mock).mockReset()
})

it('TENDER: el nombre congelado del cobro de la diferencia (no el del crédito de cambio), buscado sólo entre sus cobros y su negocio', async () => {
  ;(prismaMock.exchange.findFirst as jest.Mock).mockResolvedValue(fila('TENDER', { paymentIds: ['pCredito', 'pDiferencia'] }))
  ;(prismaMock.payment.findFirst as jest.Mock).mockResolvedValue({ tenderLabel: 'Transferencia' })
  const r = await getExchangeForDashboard({ venueId: 'v1', exchangeId: 'ex1' })
  expect(r.settlement).toMatchObject({ kind: 'COLLECT', method: 'TENDER', amountCents: 5000, tenderLabel: 'Transferencia' })
  expect(prismaMock.payment.findFirst).toHaveBeenCalledWith({
    where: { venueId: 'v1', id: { in: ['pCredito', 'pDiferencia'] }, tenderTypeId: { not: null }, tenderType: { systemKind: null } },
    select: { tenderLabel: true },
  })
})

it('TENDER sin nombre guardado (dato viejo): el campo no existe y el panel pone su texto genérico', async () => {
  ;(prismaMock.exchange.findFirst as jest.Mock).mockResolvedValue(fila('TENDER', { paymentIds: ['p2'] }))
  ;(prismaMock.payment.findFirst as jest.Mock).mockResolvedValue({ tenderLabel: null })
  const r = await getExchangeForDashboard({ venueId: 'v1', exchangeId: 'ex1' })
  expect('tenderLabel' in r.settlement).toBe(false)
})

it('otro medio (efectivo): ni campo ni consulta de más', async () => {
  ;(prismaMock.exchange.findFirst as jest.Mock).mockResolvedValue(fila('CASH', { paymentIds: ['p2'] }))
  const r = await getExchangeForDashboard({ venueId: 'v1', exchangeId: 'ex1' })
  expect('tenderLabel' in r.settlement).toBe(false)
  expect(prismaMock.payment.findFirst).not.toHaveBeenCalled()
})
