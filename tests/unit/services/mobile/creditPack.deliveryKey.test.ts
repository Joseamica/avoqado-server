import { prismaMock } from '@tests/__helpers__/setup'

// El candado de ventas por sucursal (hz:ddfcd1d0:D5) no es el objeto de esta suite: se prueba en cedisSinVentas.guardias.test.ts.
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))
const mockLogAction = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: (...a: unknown[]) => mockLogAction(...a) }))

/**
 * D4 — un paquete vendido en el POS se entrega UNA vez. La app manda una llave por entrega: si se pierde la respuesta y la
 * cola reintenta, el servidor contesta la misma compra en vez de crear otra con sus clases.
 */
describe('Venta en persona con llave de entrega', () => {
  const pack = {
    id: 'pack-1',
    venueId: 'venue-1',
    price: 1500,
    active: true,
    validityDays: null,
    maxPerCustomer: null as number | null,
    items: [{ id: 'item-1', productId: 'prod-1', quantity: 10 }],
  }
  const compra = {
    id: 'purchase-1',
    venueId: 'venue-1',
    creditPackId: 'pack-1',
    customerId: 'cust-1',
    deliveryKey: 'llave-1',
    itemBalances: [],
  }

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
      product: { findMany: jest.fn().mockResolvedValue([{ id: 'prod-1' }]) },
      staffVenue: { findFirst: jest.fn().mockResolvedValue({ staffId: 'persona-1' }) },
      activityLog: { create: jest.fn().mockResolvedValue({}) },
    }
  }

  let tx: ReturnType<typeof makeTx>

  beforeEach(() => {
    jest.clearAllMocks()
    tx = makeTx()
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(tx))
    prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack } as any)
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'cust-1', venueId: 'venue-1' } as any)
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null as any)
    prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-1' }] as any)
  })

  /** La primera transacción sólo lee el paquete; la que se rechaza es la de la entrega. */
  const rechazarLaEntrega = (error: Error) =>
    (prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx)).mockRejectedValue(error)

  const vender = async (opts?: Record<string, unknown>) => {
    const { sellPackInPerson } = await import('@/services/mobile/creditPack.mobile.service')
    return sellPackInPerson('venue-1', 'pack-1', 'cust-1', 'staff-1', opts as any)
  }

  // 🔴 D17 (hz:433063d4:D17): vendido desde el CARRITO, el cobro de la orden ya sumó al «Total gastado» del cliente; la entrega
  // no lo vuelve a sumar ($1,700 cobrados marcaban $3,400). Desde la ficha la cajera cobra a mano, sin orden: ahí sí suma.
  it('🔴 D17: con cobradoEnOrden la entrega no vuelve a sumar al total gastado', async () => {
    await vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })

    expect(tx.creditPackPurchase.create).toHaveBeenCalled()
    expect(tx.customer.update).not.toHaveBeenCalled()
  })

  it('D17: sin cobradoEnOrden (ficha del cliente, apps viejas, MCP) suma como siempre', async () => {
    await vender({ deliveryKey: 'llave-1' })

    expect(tx.customer.update.mock.calls[0][0].data).toEqual({ totalSpent: { increment: expect.anything() } })
  })

  it('🔴 guarda la llave en la compra', async () => {
    await vender({ deliveryKey: 'llave-1' })

    expect(tx.creditPackPurchase.create.mock.calls[0][0].data.deliveryKey).toBe('llave-1')
  })

  it('🔴 la misma llave contesta la misma compra y no crea otra', async () => {
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue(compra as any)

    const r = await vender({ deliveryKey: 'llave-1' })

    expect(r).toMatchObject({ id: 'purchase-1' })
    expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
    expect(prismaMock.creditPackPurchase.findUnique.mock.calls[0][0].where).toEqual({
      venueId_deliveryKey: { venueId: 'venue-1', deliveryKey: 'llave-1' },
    })
  })

  it('🔴 el reintento gana aunque el paquete ya esté apagado o el cliente ya no se encuentre', async () => {
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue(compra as any)
    prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)
    prismaMock.customer.findFirst.mockResolvedValue(null as any)

    await expect(vender({ deliveryKey: 'llave-1' })).resolves.toMatchObject({ id: 'purchase-1' })
  })

  it('🔴 la llave de OTRO paquete o de OTRO cliente es un conflicto, no una compra ajena', async () => {
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue({ ...compra, customerId: 'otra' } as any)

    await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 409 })
    expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
  })

  it('🔴 dos a la vez: la perdedora contesta la compra de la ganadora (P2002)', async () => {
    const { Prisma } = await import('@prisma/client')
    rechazarLaEntrega(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }))
    prismaMock.creditPackPurchase.findUnique.mockResolvedValueOnce(null as any).mockResolvedValueOnce(compra as any)

    await expect(vender({ deliveryKey: 'llave-1' })).resolves.toMatchObject({ id: 'purchase-1' })
  })

  it('🔴 dos a la vez: también si la perdedora tropieza con el tope que ya cuenta a la ganadora', async () => {
    const { BadRequestError } = await import('@/errors/AppError')
    rechazarLaEntrega(new BadRequestError('tope'))
    prismaMock.creditPackPurchase.findUnique.mockResolvedValueOnce(null as any).mockResolvedValueOnce(compra as any)

    await expect(vender({ deliveryKey: 'llave-1' })).resolves.toMatchObject({ id: 'purchase-1' })
  })

  it('🔴 rechazada mientras la ganadora termina de guardar: se repite y contesta esa compra (hz:nube0000:na7ffe52)', async () => {
    const { Prisma } = await import('@prisma/client')
    const error = (code: string) => new Prisma.PrismaClientKnownRequestError(code, { code, clientVersion: 'x' })
    ;(prismaMock.$transaction as jest.Mock)
      .mockImplementationOnce(async (fn: any) => fn(tx))
      .mockRejectedValueOnce(error('P2034'))
      .mockImplementationOnce(async () => {
        prismaMock.creditPackPurchase.findUnique.mockResolvedValue(compra as any) // ya terminó de guardar
        throw error('P2002')
      })

    await expect(vender({ deliveryKey: 'llave-1' })).resolves.toMatchObject({ id: 'purchase-1' })
  })

  it('🔴 si el choque no cede, sale el error de la base y no un 409: la tablet dejaría el paquete cobrado en «rechazado»', async () => {
    const { Prisma } = await import('@prisma/client')
    const choque = new Prisma.PrismaClientKnownRequestError('choque', { code: 'P2034', clientVersion: 'x' })
    rechazarLaEntrega(choque)

    await expect(vender({ deliveryKey: 'llave-1' })).rejects.toBe(choque)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1 + 5) // la lectura del paquete y los cinco intentos
  })

  it('un error real sin compra de la llave sube tal cual: la app lo enseña a una persona', async () => {
    const { BadRequestError } = await import('@/errors/AppError')
    rechazarLaEntrega(new BadRequestError('tope'))

    await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('paquete apagado sin foto: rechazo de siempre', async () => {
    prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)

    await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('cliente inexistente: rechazo de siempre', async () => {
    prismaMock.customer.findFirst.mockResolvedValue(null as any)

    await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 404 })
  })

  // hz:cf6cbc51:D5: el renglón y sus otras clases salen de tablas distintas; si la DUEÑA edita a la mitad, se mezclarían.
  it('la venta lee el paquete en una sola foto de la base (REPEATABLE READ)', async () => {
    tx.creditPack.findUnique = jest.fn().mockResolvedValue({ ...pack }) as any
    await vender()

    expect(prismaMock.$transaction).toHaveBeenNthCalledWith(1, expect.any(Function), { isolationLevel: 'RepeatableRead' })
    expect(tx.creditPack.findUnique).toHaveBeenCalledTimes(1)
    expect(prismaMock.creditPack.findUnique).not.toHaveBeenCalled()
  })

  describe('apps viejas (sin llave): como hoy', () => {
    it('no busca llave y cada llamada crea una compra', async () => {
      await vender()
      await vender()

      const porLlave = prismaMock.creditPackPurchase.findUnique.mock.calls.filter((c: any[]) => 'venueId_deliveryKey' in c[0].where)
      expect(porLlave).toHaveLength(0)
      expect(tx.creditPackPurchase.create).toHaveBeenCalledTimes(2)
      expect(tx.creditPackPurchase.create.mock.calls[0][0].data).not.toHaveProperty('deliveryKey')
    })

    it('sigue cobrando el precio de lista', async () => {
      await vender()

      expect(Number(tx.creditPackPurchase.create.mock.calls[0][0].data.amountPaid)).toBe(1500)
    })
  })

  describe('entrega desde la foto de lo vendido', () => {
    const foto = {
      v: 1 as const,
      creditPackId: 'pack-1',
      name: '10 clases',
      price: '1200.00',
      currency: 'MXN',
      validityDays: 30,
      items: [{ productId: 'prod-1', quantity: 8 }],
    }

    it('🔴 entrega y registra lo vendido, no lo vigente', async () => {
      await vender({ deliveryKey: 'llave-1', foto })

      const creada = tx.creditPackPurchase.create.mock.calls[0][0].data
      expect(Number(creada.amountPaid)).toBe(1200)
      expect(creada.expiresAt).toBeInstanceOf(Date)
      const saldo = tx.creditItemBalance.create.mock.calls[0][0].data
      expect(saldo).toMatchObject({ productId: 'prod-1', originalQuantity: 8, creditPackItemId: null })
    })

    it('🔴 entrega aunque el paquete ya esté apagado: ya se cobró', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)

      await expect(vender({ deliveryKey: 'llave-1', foto })).resolves.toBeTruthy()
      expect(tx.creditPackPurchase.create).toHaveBeenCalled()
    })

    it('🔴 el tope por cliente se sigue respetando', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)

      await expect(vender({ deliveryKey: 'llave-1', foto })).rejects.toMatchObject({ statusCode: 400 })
    })

    it('🔴 un producto de la foto que ya no es del negocio se rechaza con su motivo, no con un 500', async () => {
      prismaMock.product.findMany.mockResolvedValue([] as any)

      await expect(vender({ deliveryKey: 'llave-1', foto })).rejects.toMatchObject({ statusCode: 400 })
      expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
    })

    it('🔴 la foto de OTRO paquete se ignora: se usa el vigente', async () => {
      await vender({ deliveryKey: 'llave-1', foto: { ...foto, creditPackId: 'otro' } })

      expect(Number(tx.creditPackPurchase.create.mock.calls[0][0].data.amountPaid)).toBe(1500)
    })
  })

  // hz:e681e423:D2: lo que YA se cobró en una venta del carrito (con su llave) se entrega aunque pase el máximo por clienta o el
  // paquete se haya apagado; queda escrito en el movimiento y en la bitácora. Lo que no trae ese respaldo sigue con la regla.
  describe('lo ya cobrado en la venta se entrega (hz:e681e423:D2)', () => {
    const fotoVigente = {
      v: 1 as const,
      creditPackId: 'pack-1',
      name: 'Paquete 10',
      price: '1500.00',
      currency: 'MXN',
      validityDays: null,
      items: [{ productId: 'prod-1', quantity: 10 }],
    }
    const bitacora = () => tx.activityLog.create.mock.calls.map(c => c[0].data)

    it('🔴 pasa el máximo por clienta: se entrega y el movimiento y la bitácora lo dicen, en la MISMA transacción', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)

      await expect(vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })).resolves.toBeTruthy()

      expect(tx.creditPackPurchase.count).toHaveBeenCalled() // la decisión se toma DENTRO de la transacción
      expect(tx.creditPackPurchase.create).toHaveBeenCalled()
      expect(tx.creditTransaction.create.mock.calls[0][0].data.reason).toMatch(/máximo de 1/)
      // Codex r2 #5: si el proceso muere después de guardar, el reintento sale por la llave; la bitácora no puede quedar afuera.
      expect(bitacora()).toEqual([
        expect.objectContaining({
          action: 'CREDIT_PACK_PAID_DELIVERED_OVER_RULE',
          entity: 'CreditPackPurchase',
          entityId: 'purchase-1',
          venueId: 'venue-1',
          staffId: 'persona-1', // la persona, no su asignación al negocio
          data: expect.objectContaining({ maximo: 1, deliveryKey: 'llave-1' }),
        }),
      ])
      expect(mockLogAction).not.toHaveBeenCalled()
    })

    it('🔴 si la bitácora no se puede escribir, no se entrega (la cola reintenta)', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)
      tx.activityLog.create.mockRejectedValue(new Error('se cayó la base'))

      await expect(vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })).rejects.toThrow('se cayó la base')
    })

    it('🔴 paquete apagado y sin foto: se entrega el vigente y queda escrito', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)

      await expect(vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })).resolves.toBeTruthy()

      expect(tx.creditItemBalance.create.mock.calls[0][0].data).toMatchObject({ productId: 'prod-1', originalQuantity: 10 })
      expect(tx.creditTransaction.create.mock.calls[0][0].data.reason).toMatch(/apagado/)
      expect(bitacora()).toEqual([expect.objectContaining({ data: expect.objectContaining({ apagado: true }) })])
    })

    it('🔴 Codex r2 #3: apagado CON foto vigente también queda escrito', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)

      await expect(vender({ deliveryKey: 'llave-1', cobradoEnOrden: true, foto: fotoVigente })).resolves.toBeTruthy()

      expect(tx.creditTransaction.create.mock.calls[0][0].data.reason).toMatch(/apagado/)
      expect(bitacora()).toEqual([expect.objectContaining({ data: expect.objectContaining({ apagado: true }) })])
    })

    it('🔴 Codex r2 #3: máximo Y apagado a la vez: los dos quedan escritos', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)

      await vender({ deliveryKey: 'llave-1', cobradoEnOrden: true, foto: fotoVigente })

      const reason = tx.creditTransaction.create.mock.calls[0][0].data.reason
      expect(reason).toMatch(/apagado/)
      expect(reason).toMatch(/máximo de 1/)
      expect(bitacora()).toEqual([expect.objectContaining({ data: expect.objectContaining({ apagado: true, maximo: 1 }) })])
    })

    it('dentro de la regla no deja marca ni bitácora', async () => {
      await vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })

      expect(tx.creditTransaction.create.mock.calls[0][0].data.reason).toBeUndefined()
      expect(tx.activityLog.create).not.toHaveBeenCalled()
      expect(mockLogAction).not.toHaveBeenCalled()
    })

    it('apagado y sin productos: no hay qué entregar, rechazo de siempre', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false, items: [] } as any)

      await expect(vender({ deliveryKey: 'llave-1', cobradoEnOrden: true })).rejects.toMatchObject({ statusCode: 400 })
    })

    it('🔴 sin llave (apps viejas, iOS, MCP) el máximo sigue siendo la regla: un reintento no entrega dos veces', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)

      await expect(vender({ cobradoEnOrden: true })).rejects.toMatchObject({ statusCode: 400 })
      expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
    })

    it('🔴 desde la ficha (sin venta del carrito) el máximo sigue siendo la regla', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, maxPerCustomer: 1 } as any)
      tx.creditPackPurchase.count.mockResolvedValue(1)

      await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 400 })
    })

    it('desde la ficha, sin foto y apagado, el rechazo de siempre', async () => {
      prismaMock.creditPack.findUnique.mockResolvedValue({ ...pack, active: false } as any)

      await expect(vender({ deliveryKey: 'llave-1' })).rejects.toMatchObject({ statusCode: 400 })
    })
  })

  // hz:e681e423:D2: la ficha pinta en gris lo que esta clienta ya no puede comprar, ANTES de que la cajera cobre.
  describe('paquetes que la clienta ya compró el máximo (hz:e681e423:D2)', () => {
    it('packsAtLimit: los paquetes con máximo que ya alcanzó, sin contar los devueltos', async () => {
      const { getCustomerCreditsById } = await import('@/services/mobile/creditPack.mobile.service')
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([] as any)
      prismaMock.creditPack.findMany.mockResolvedValue([
        { id: 'pack-tope-1', maxPerCustomer: 1 },
        { id: 'pack-tope-3', maxPerCustomer: 3 },
      ] as any)
      prismaMock.creditPackPurchase.groupBy.mockResolvedValue([
        { creditPackId: 'pack-tope-1', _count: { _all: 1 } },
        { creditPackId: 'pack-tope-3', _count: { _all: 2 } },
      ] as any)

      const r = await getCustomerCreditsById('venue-1', 'cust-1')

      expect(r.packsAtLimit).toEqual(['pack-tope-1'])
      // Codex r2 #7: primero los paquetes CON máximo del negocio (pocos, con tope); sólo de ésos se cuentan sus compras.
      // Codex r4 #4: también los apagados: una caja con la lista vieja todavía los ofrece, y la clienta igual ya llegó a su máximo.
      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { venueId: 'venue-1', maxPerCustomer: { not: null } }, take: 201 }),
      )
      expect(r.packsAtLimitUnknown).toBeUndefined()
      expect(prismaMock.creditPackPurchase.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            venueId: 'venue-1',
            customerId: 'cust-1',
            creditPackId: { in: ['pack-tope-1', 'pack-tope-3'] },
            status: { not: 'REFUNDED' },
          },
        }),
      )
    })

    // hz:05efe1a4:D3: la app dice «empieza en la primera clase» o «… cita» con esto; con fecha o sin días no viaja.
    it('una compra sin estrenar manda los tipos de todo lo que trae, y las demás no', async () => {
      const { getCustomerCreditsById } = await import('@/services/mobile/creditPack.mobile.service')
      const saldo = (type: string, otros: string[] = []) => ({
        id: 'b',
        productId: 'p',
        product: { id: 'p', name: 'P', type },
        alsoCovers: otros.map((t, i) => ({ productId: `o${i}`, product: { name: 'O', type: t } })),
      })
      const masaje = [saldo('APPOINTMENTS_SERVICE')]
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([
        { id: 'citas', expiresAt: null, daysFromFirstClass: 30, itemBalances: masaje },
        { id: 'mixta', expiresAt: null, daysFromFirstClass: 30, itemBalances: [saldo('CLASS', ['APPOINTMENTS_SERVICE'])] },
        { id: 'estrenada', expiresAt: new Date('2030-01-01'), daysFromFirstClass: 30, itemBalances: masaje },
        { id: 'normal', expiresAt: null, daysFromFirstClass: null, itemBalances: masaje },
      ] as any)
      prismaMock.creditPack.findMany.mockResolvedValue([] as any)

      const { purchases } = await getCustomerCreditsById('venue-1', 'cust-1')

      expect(purchases.map(p => (p as { productTypes?: unknown }).productTypes)).toEqual([
        ['APPOINTMENTS_SERVICE'],
        ['CLASS', 'APPOINTMENTS_SERVICE'],
        undefined,
        undefined,
      ])
    })

    it('sin paquetes con máximo no cuenta compras', async () => {
      const { getCustomerCreditsById } = await import('@/services/mobile/creditPack.mobile.service')
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([] as any)
      prismaMock.creditPack.findMany.mockResolvedValue([] as any)

      expect((await getCustomerCreditsById('venue-1', 'cust-1')).packsAtLimit).toEqual([])
      expect(prismaMock.creditPackPurchase.groupBy).not.toHaveBeenCalled()
    })

    it('🔴 Codex r2 #7 y r4 #5: si no se puede calcular, el saldo llega igual y dice que el máximo quedó sin revisar', async () => {
      const { getCustomerCreditsById } = await import('@/services/mobile/creditPack.mobile.service')
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([{ id: 'compra-1', itemBalances: [{ id: 'b' }] }] as any)
      prismaMock.creditPack.findMany.mockRejectedValue(new Error('tiempo agotado'))

      const r = await getCustomerCreditsById('venue-1', 'cust-1')

      expect(r.purchases).toHaveLength(1)
      expect(r.packsAtLimit).toBeUndefined()
      expect(r.packsAtLimitUnknown).toBe(true)
    })

    it('🔴 Codex r4 #5: más paquetes con máximo de los que se revisan: no se finge que ninguno llegó', async () => {
      const { getCustomerCreditsById } = await import('@/services/mobile/creditPack.mobile.service')
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([] as any)
      prismaMock.creditPack.findMany.mockResolvedValue(
        Array.from({ length: 201 }, (_, i) => ({ id: `pack-${String(i).padStart(3, '0')}`, maxPerCustomer: 1 })) as any,
      )

      const r = await getCustomerCreditsById('venue-1', 'cust-1')

      expect(r.packsAtLimit).toBeUndefined()
      expect(r.packsAtLimitUnknown).toBe(true)
      expect(prismaMock.creditPackPurchase.groupBy).not.toHaveBeenCalled()
    })
  })
})
