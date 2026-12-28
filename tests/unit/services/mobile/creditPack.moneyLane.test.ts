import { prismaMock } from '@tests/__helpers__/setup'

// El candado de ventas por sucursal (hz:ddfcd1d0:D5) no es el objeto de esta suite: se prueba en cedisSinVentas.guardias.test.ts.
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

/**
 * Fase 4 del kiosco — el carril de dinero.
 *
 * Dos defectos que el spec nombra, y que sólo se ven cuando dos manos tocan el mismo
 * paquete a la vez:
 *
 *  1. `amountPaid` venía del BODY. Quien llama decide cuánto "pagó" el cliente.
 *  2. El tope `maxPerCustomer` se contaba FUERA de la transacción: dos compras
 *     simultáneas leen el mismo conteo y las dos pasan.
 *
 * (El tercero, atar la compra al cobro real, lo resuelve la entrega al cobrar la cuenta:
 * `creditPacksOnPaidOrder`, con su propia suite. La función que acreditaba desde un `Payment`
 * suelto se borró sin llamadores, hz:bdaccc8f:D1.)
 *
 * Estas pruebas son la línea que separa "se acreditó lo que se cobró" de "regalamos
 * un paquete". No se difieren.
 */
describe('Fase 4 · carril de dinero de los paquetes', () => {
  const pack = {
    id: 'pack-1',
    venueId: 'venue-1',
    price: 1500,
    active: true,
    validityDays: null,
    maxPerCustomer: null as number | null,
    items: [{ id: 'item-1', productId: 'prod-1', quantity: 10 }],
  }

  /** Cliente de transacción SEPARADO del global: así se ve quién hizo cada consulta. */
  function makeTx() {
    return {
      // hz:95925cb6:D13: la entrega lee la ficha que quedó (aquí la clienta no está juntada con nadie).
      $queryRaw: jest.fn().mockResolvedValue([{ active: true, juntadaConId: null }]),
      // hz:cf6cbc51:D5: el paquete se lee dentro de su propia transacción (una sola foto de la base).
      creditPack: { findUnique: prismaMock.creditPack.findUnique },
      creditPackPurchase: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'purchase-1' }) },
      creditItemBalance: { create: jest.fn().mockResolvedValue({ id: 'bal-1' }) },
      // `renglonesVivos`: qué renglones del paquete siguen existiendo al entregar (aquí no importa el enlace).
      creditPackItem: { findMany: jest.fn().mockResolvedValue([]) },
      creditTransaction: { create: jest.fn().mockResolvedValue({}) },
      customer: { update: jest.fn().mockResolvedValue({}) },
    }
  }

  let tx: ReturnType<typeof makeTx>

  beforeEach(() => {
    jest.clearAllMocks()
    tx = makeTx()
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(tx))
    prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack } as any)
    prismaMock.creditPack.findFirst.mockResolvedValue({ ...pack } as any)
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'cust-1', venueId: 'venue-1' } as any)
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null as any)
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null as any)
  })

  describe('venta en persona', () => {
    it('🔴 cobra el precio de lista, NO el monto que venga en el body', async () => {
      const { sellPackInPerson } = await import('@/services/mobile/creditPack.mobile.service')

      // Quien llama intenta acreditar un paquete de $1,500 diciendo que se pagó $1.
      // El tipo de `opts` YA no admite `amountPaid` — ése fue justamente el arreglo, y por eso
      // esto necesita un cast. El cast NO debilita la prueba: verifica la SEGUNDA capa, que el
      // servidor siga poniendo el precio de lista aunque el campo llegue de todos modos (un
      // cliente viejo, un body sin validar, una llamada en JS sin tipos).
      await sellPackInPerson('venue-1', 'pack-1', 'cust-1', 'staff-1', { amountPaid: 1 } as unknown as { note?: string })

      const created = tx.creditPackPurchase.create.mock.calls[0][0].data
      expect(Number(created.amountPaid)).toBe(1500)
    })

    it('🔴 cuenta el tope por cliente DENTRO de la transacción', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      const { sellPackInPerson } = await import('@/services/mobile/creditPack.mobile.service')

      await sellPackInPerson('venue-1', 'pack-1', 'cust-1', 'staff-1')

      // Contarlo fuera es la carrera: dos ventas leen 0 y las dos pasan.
      expect(tx.creditPackPurchase.count).toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.count).not.toHaveBeenCalled()
    })

    it('🔴 rechaza al cliente que ya llegó a su tope', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)
      const { sellPackInPerson } = await import('@/services/mobile/creditPack.mobile.service')

      await expect(sellPackInPerson('venue-1', 'pack-1', 'cust-1', 'staff-1')).rejects.toThrow(/máximo/i)
      expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
    })
  })
})
