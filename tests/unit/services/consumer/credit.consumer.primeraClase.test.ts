/**
 * hz:79185340:D6 · la lista de créditos de la app de clientes (legacy) usa un `select` explícito: si no pide `daysFromFirstClass`,
 * una compra sin estrenar (sin fecha) se ve como «sin vencimiento». El campo es nuevo y opcional: no se quita ni se renombra nada.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getConsumerCredits } from '@/services/consumer/credit.consumer.service'

describe('getConsumerCredits · vigencia desde la primera clase (hz:79185340:D6)', () => {
  it('🔴 pide y devuelve daysFromFirstClass: la compra sin estrenar trae sus días y expiresAt null', async () => {
    prismaMock.creditPackPurchase.findMany.mockResolvedValue([
      {
        id: 'compra-1',
        expiresAt: null,
        daysFromFirstClass: 30,
        amountPaid: 1000,
        itemBalances: [{ remainingQuantity: 10 }],
      },
    ] as any)

    const out = await getConsumerCredits('consumer-1')

    expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ expiresAt: true, daysFromFirstClass: true }) }),
    )
    expect(out.purchases[0]).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
  })
})
