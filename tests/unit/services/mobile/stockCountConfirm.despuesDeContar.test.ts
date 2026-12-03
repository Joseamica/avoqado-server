import { prismaMock } from '../../../__helpers__/setup'
import { confirmStockCount } from '@/services/mobile/inventory.mobile.service'

/**
 * D10 (`hz:ddfcd1d0:D10`): al confirmar, lo que se movió DESPUÉS de contar se queda encima de lo contado.
 * La prueba con base real vive en `tests/integration/inventory/stockCountRespetaVentas.integration.test.ts`; aquí se
 * fija la decisión de cada rama (sin Shopify: contado + lo de después; con pareja de Shopify: lo contado manda).
 */
describe('confirmStockCount — lo de después de contar (D10)', () => {
  const countId = 'count-1'
  const venueId = 'venue-1'
  const userId = 'staff-1'
  let consultasDelKardex = 0
  let hayReciente = false // lo que la tanda no vio: un movimiento que llegó después de leerla
  let saldoBajoCandado = 9 // lo que lee el FOR UPDATE de Inventory

  const textoDe = (strings: unknown): string => {
    if (Array.isArray(strings)) return strings.join('?')
    const s = strings as { strings?: string[]; sql?: string }
    return s?.strings?.join('?') ?? s?.sql ?? String(strings)
  }

  beforeEach(() => {
    jest.clearAllMocks()
    consultasDelKardex = 0
    hayReciente = false
    saldoBajoCandado = 9
    // clearAllMocks no borra lo que una prueba le puso a Shopify: sin esto, la pareja de una prueba se queda en las demás.
    prismaMock.shopifyLocationLink.findUnique.mockReset()
    prismaMock.shopifyVariantLink.findUnique.mockReset()
    prismaMock.shopifyVariantLink.findMany.mockReset()
    prismaMock.stockCount.update.mockResolvedValue({ id: countId } as any)
    prismaMock.stockCount.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.stockCountItem.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.$transaction.mockImplementation(async (ops: any) => (Array.isArray(ops) ? ops : ops(prismaMock)))
    prismaMock.stockCount.findFirst.mockResolvedValue({
      id: countId,
      venueId,
      status: 'IN_PROGRESS',
      items: [
        {
          id: 'item-1',
          productId: 'prod-concha',
          rawMaterialId: null,
          rawMaterial: null,
          expected: 12,
          counted: 10,
          countedAt: new Date('2026-12-02T16:00:00.000Z'),
          appliedAt: null,
          product: { id: 'prod-concha', name: 'Concha', inventory: { id: 'inv-1', currentStock: 9 } },
        },
      ],
    } as any)
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown) => {
      const sql = textoDe(strings)
      if (sql.includes('FROM "StockCount"')) return [{ id: countId, status: 'IN_PROGRESS', revision: 0, applyingAt: null }]
      if (sql.includes('unnest(')) return [{ id: 'inv-1' }] // la tanda: este inventario se movió después de contar
      if (sql.includes('EXISTS (SELECT 1 FROM "InventoryMovement"')) return [{ hay: hayReciente }]
      if (sql.includes('"InventoryMovement"')) {
        consultasDelKardex++
        return [{ despues: '-3', movimientos: 1 }] // la cajera vendió 3 después de contar
      }
      if (sql.includes('FROM "Inventory"')) return [{ currentStock: saldoBajoCandado }]
      return []
    }) as any)
  })

  it('sin Shopify: contado 10 + lo vendido después (−3) ⇒ 7, y el movimiento corrige sólo lo que faltaba al contar', async () => {
    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(1)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 7 }),
    })
    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'COUNT', quantity: -2, previousStock: 9, newStock: 7 }),
    })
  })

  // Prueba en la SAMSUNG (2-dic): el cíclico de ANDROID se crea al confirmar, DESPUÉS de la venta, y su foto dice 9. El
  // conteo guardado decía «Esperado 9 · Contado 10 · +1» mientras el kardex decía −2: el DUEÑO leía «sobró 1».
  it('la línea guarda el esperado de la HORA DE CONTAR (12), no la foto tomada después de la venta (9)', async () => {
    const conteo = (await prismaMock.stockCount.findFirst.getMockImplementation()?.({} as any)) as any
    prismaMock.stockCount.findFirst.mockResolvedValue({ ...conteo, items: [{ ...conteo.items[0], expected: 9 }] } as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { expected: 12 } })
  })

  it('sin nada después de contar, la línea guarda el stock de hoy aunque la foto sea vieja (lo que dice = lo aplicado)', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { expected: 9 } })
  })

  // Codex (esperado r1 #1): otro conteo confirmado entre contar y confirmar no cuenta para el ajuste («gana el último que
  // confirma»), pero sí para lo que había a la hora de contar: el historial no debe invertir el signo.
  it('el esperado cuenta también los ajustes de otros conteos; el ajuste no', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('"InventoryMovement"') && !textoDe(strings).includes('unnest(')
        ? (consultasDelKardex++, [{ despues: '0', movimientos: 0, todo: '-4' }]) // otro conteo bajó de 13 a 9
        : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { expected: 13 } })
  })

  // Codex (esperado r1 #2): una venta que entra entre la lectura de la tanda y el candado de la línea no se pierde.
  it('lo que llegó después de leer la tanda también consulta el kardex (aunque el saldo vuelva a ser el mismo)', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)
    hayReciente = true

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(1)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({ where: { id: 'inv-1' }, data: expect.objectContaining({ currentStock: 7 }) })
  })

  // Codex (esperado r3 #1): una transacción que empezó antes de la ventana y confirmó después no deja movimiento «reciente»,
  // pero sí cambia el saldo que se leyó al cargar el conteo: también consulta el kardex.
  it('si el saldo bajo candado no es el que se leyó al cargar, consulta el kardex aunque no haya movimiento reciente', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)
    saldoBajoCandado = 12

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(1)
  })

  // Codex (esperado r2 #3): un intento vencido que revive sólo aplica la cantidad que leyó.
  // Codex (esperado r3 #3): también la HORA; un recuento con el mismo número y otra hora no lo toma un intento viejo.
  it('el reclamo de la línea exige la cantidad y la hora que este intento leyó', async () => {
    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'item-1', appliedAt: null, counted: 10, countedAt: new Date('2026-12-02T16:00:00.000Z') },
      }),
    )
  })

  // Codex (esperado r2 #2 y r3 #2): una pareja de Shopify que se ligó después de leer la lista llegó con apartadas que esta
  // línea no leyó: no se aplica un número que podría estar mal. La línea se retiene y se vuelve a contar (§12.1).
  it('una pareja de Shopify que aparece después de leer las apartadas retiene la línea y no mueve el stock', async () => {
    prismaMock.shopifyLocationLink.findUnique.mockResolvedValue({ id: 'suc-1', status: 'ACTIVE' } as any)
    prismaMock.shopifyVariantLink.findMany.mockResolvedValue([] as any) // la lista no la vio
    // La pareja nace cuando la existencia ya está bloqueada: ni la lista ni la lectura de apartadas la vieron.
    let inventarioBloqueado = false
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) => {
      if (textoDe(strings).includes('FROM "Inventory"')) inventarioBloqueado = true
      return (base as any)(strings, ...rest)
    }) as any)
    prismaMock.shopifyVariantLink.findUnique.mockImplementation((async () =>
      inventarioBloqueado ? { id: 'par-1', locationLinkId: 'suc-1' } : null) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.inventory.update).not.toHaveBeenCalled()
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { shopifyHeldAt: expect.any(Date), shopifyHeldReason: 'ENVIO_EN_CAMINO' },
    })
  })

  // Codex (esperado r5 #1): una pareja que la lista no vio, aunque ya exista al confirmar, trae apartadas que el conteo no
  // refrescó. Una sola lectura decide: se retiene la línea y se vuelve a contar; nunca se aplica un número que podría estar mal.
  it('una pareja que la lista no vio pero que ya existe al confirmar retiene la línea (una sola lectura decide)', async () => {
    prismaMock.shopifyLocationLink.findUnique.mockResolvedValue({ id: 'suc-1', status: 'ACTIVE' } as any)
    prismaMock.shopifyVariantLink.findMany.mockResolvedValue([] as any) // la lista no la vio
    prismaMock.shopifyVariantLink.findUnique.mockResolvedValue({ id: 'par-1', locationLinkId: 'suc-1' } as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.inventory.update).not.toHaveBeenCalled()
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { shopifyHeldAt: expect.any(Date), shopifyHeldReason: 'ENVIO_EN_CAMINO' },
    })
  })

  // Codex (esperado r5 #2): la lista vio la pareja, pero al confirmar ya no existe (el DUEÑO religó la sucursal a otra
  // ubicación). Ya no es de Shopify: lo vendido después de contar se queda encima (10 − 3 = 7), con la consulta exacta,
  // porque la tanda se saltó este producto al creerlo de Shopify.
  it('una pareja que la lista vio y ya no existe al confirmar: lo vendido después se queda encima (7), no 10', async () => {
    prismaMock.shopifyLocationLink.findUnique.mockResolvedValue({ id: 'suc-1', status: 'ACTIVE' } as any)
    prismaMock.shopifyVariantLink.findMany.mockResolvedValue([{ productId: 'prod-concha' }] as any) // la lista sí la vio
    prismaMock.shopifyVariantLink.findUnique.mockResolvedValue(null as any) // al confirmar ya no está

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(1)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({ where: { id: 'inv-1' }, data: expect.objectContaining({ currentStock: 7 }) })
    expect(prismaMock.stockCountItem.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ shopifyHeldReason: expect.anything() }) }),
    )
  })

  // Codex (esperado r1 #3): un kardex que no cuadra no tumba el ajuste por un esperado fuera de la columna.
  it('un esperado imposible (fuera de la columna) deja la foto y el ajuste sigue', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('"InventoryMovement"') && !textoDe(strings).includes('unnest(')
        ? [{ despues: '-3', movimientos: 1, todo: '-2000000000' }]
        : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.update).not.toHaveBeenCalled()
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({ where: { id: 'inv-1' }, data: expect.objectContaining({ currentStock: 7 }) })
  })

  it('set_stock_by_code del MCP (loContadoManda): lo contado manda, sin consultar el kardex', async () => {
    await confirmStockCount(countId, venueId, userId, undefined, {}, { loContadoManda: true })

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })

  it('un inventario que la tanda no vio moverse no paga la consulta exacta', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })

  it('con pareja de Shopify (aunque esté desconectada) lo contado manda, como antes de D10', async () => {
    // Sucursal desconectada: el negocio sí tuvo Shopify, así que se pregunta por parejas.
    prismaMock.shopifyLocationLink.findUnique.mockResolvedValue({ id: 'suc-1', status: 'DISCONNECTED' } as any)
    prismaMock.shopifyVariantLink.findMany.mockResolvedValue([{ productId: 'prod-concha' }] as any)
    prismaMock.shopifyVariantLink.findUnique.mockResolvedValue({ id: 'par-1', locationLinkId: 'suc-1' } as any) // sigue ahí

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })
})
