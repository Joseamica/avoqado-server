import { Prisma, PurchaseOrderStatus } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    purchaseOrderItem: { findMany: jest.fn() },
  },
}))
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn().mockResolvedValue(undefined),
}))
// supplier.service is imported by the SUT module at load — stub it so import doesn't pull real deps.
jest.mock('../../../../src/services/dashboard/supplier.service', () => ({
  getSupplierRecommendations: jest.fn(),
}))
// basePlan + purchaseOrder are imported at module load; stub to keep import graph light (real impls
// are overridden per-call via injected deps anyway).
jest.mock('../../../../src/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn(), getVenueBaseTier: jest.fn() }))
jest.mock('../../../../src/services/dashboard/purchaseOrder.service', () => ({ sendPurchaseOrderEmailAsync: jest.fn() }))

import prisma from '../../../../src/utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import * as autoReorder from '../../../../src/services/dashboard/autoReorder.service'

const VENUE = 'venue_1'

function suggestion(id: string, urgency: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW', estimatedCost: number, hasSupplier = true) {
  return {
    rawMaterial: { id, name: `rm-${id}`, sku: id, category: 'OTHER', unit: 'KILOGRAM', currentStock: 1, reorderPoint: 5, stockLevel: 0.2 },
    suggestion: {
      urgency,
      suggestedQuantity: 10,
      estimatedCost,
      daysUntilStockout: 2,
      recommendedSupplier: hasSupplier
        ? {
            id: 'sup_1',
            name: 'Sup',
            leadTimeDays: 2,
            pricePerUnit: 1,
            effectivePrice: estimatedCost / 10, // suggestedQuantity es 10
            unit: 'KILOGRAM',
            pricingId: `sp_${id}`,
            totalCost: estimatedCost,
            estimatedDeliveryDate: new Date(0),
            meetsMinimumOrder: true,
          }
        : null,
      alternativeSuppliers: [],
    },
    analysis: {
      hasSuppliers: hasSupplier,
      supplierCount: hasSupplier ? 1 : 0,
      avgDailyUsage: 1,
      forecastPeriodDays: 30,
      includesSafetyStock: true,
      safetyStockPercentage: 25,
    },
  }
}

// Build an injected-deps object with sensible defaults; override per test.
function makeDeps(overrides: Partial<autoReorder.AutoReorderDeps> = {}): Partial<autoReorder.AutoReorderDeps> {
  return {
    venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
    getVenueBaseTier: jest.fn().mockResolvedValue('PREMIUM'),
    hasCapabilityGrant: jest.fn().mockResolvedValue(false),
    getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [] }),
    createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 0, orders: [] }),
    gastoAutomaticoDeHoy: jest.fn().mockResolvedValue(new Decimal(0)),
    // El candado corre el trabajo con «la transacción»; aquí es el mismo doble de prisma.
    conCandadoDelReorden: jest.fn((_venueId: string, trabajo: (tx: any) => Promise<unknown>) => trabajo(prisma)),
    // Todas las tarifas siguen vigentes bajo el candado, salvo que la prueba diga otra cosa.
    tarifasVigentes: jest.fn(async (_tx: unknown, _venueId: string, ids: string[]) => new Set(ids)),
    // Bajo el candado, cada insumo sigue bajo su punto de reorden (1 de 5: urgencia alta), salvo que la prueba diga otra cosa.
    existenciasParaReorden: jest.fn(
      async (_tx: unknown, _venueId: string, ids: string[]) =>
        new Map(ids.map(id => [id, { currentStock: new Decimal(1), reorderPoint: new Decimal(5) }])),
    ),
    apartarFolio: jest.fn().mockResolvedValue(undefined),
    comprobarFoto: jest.fn().mockResolvedValue({ coincide: true, cambioTarifa: false }),
    ...overrides,
  } as Partial<autoReorder.AutoReorderDeps>
}

const ENABLED: autoReorder.AutoReorderConfig = { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }

/** Corre el reorden con esa configuración guardada en la sucursal (D42: la que manda se relee bajo el candado). */
function correr(config: autoReorder.AutoReorderConfig, deps: Partial<autoReorder.AutoReorderDeps>) {
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ autoReorderConfig: config, timezone: 'America/Mexico_City' })
  return autoReorder.runAutoReorderForVenue(VENUE, config, deps)
}

describe('runAutoReorderForVenue', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.purchaseOrderItem.findMany as jest.Mock).mockResolvedValue([])
  })

  it('creates a draft for review without emailing the supplier', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 100)] }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr(ENABLED, deps)
    expect(res.ran).toBe(true)
    expect(res.ordersCreated).toBe(1)
    expect(res.emailsSent).toBe(0)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(
      VENUE,
      ['a'],
      expect.objectContaining({ autoApprove: false, autoGenerated: true }),
    )
    expect(jest.requireMock('../../../../src/services/dashboard/purchaseOrder.service').sendPurchaseOrderEmailAsync).not.toHaveBeenCalled()
  })

  it('skips an item that already has an open PO (dedupe)', async () => {
    // La consulta ahora trae también el estado de la orden padre, para distinguir un
    // insumo frenado por una orden EN CURSO de uno frenado porque alguien la rechazó.
    ;(prisma.purchaseOrderItem.findMany as jest.Mock).mockResolvedValue([
      { rawMaterialId: 'a', purchaseOrder: { status: PurchaseOrderStatus.SENT } },
    ])
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 100), suggestion('b', 'HIGH', 50)] }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr(ENABLED, deps)
    expect(res.skippedOpenPo).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(
      VENUE,
      ['b'],
      expect.objectContaining({ autoApprove: false, autoGenerated: true }),
    )
  })

  it('🔴 no vuelve a pedir un insumo cuya orden alguien RECHAZÓ, y lo cuenta aparte', async () => {
    // Antes REJECTED no contaba como "orden abierta", así que el cron volvía a pedir
    // esa misma noche lo que el gerente acababa de frenar. A la mañana siguiente había
    // otra orden idéntica esperando: el gerente rechaza, el sistema insiste.
    ;(prisma.purchaseOrderItem.findMany as jest.Mock).mockResolvedValue([
      { rawMaterialId: 'a', purchaseOrder: { status: PurchaseOrderStatus.REJECTED } },
    ])
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 100), suggestion('b', 'HIGH', 50)] }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr(ENABLED, deps)

    // El insumo rechazado no se vuelve a pedir; el otro sí.
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(
      VENUE,
      ['b'],
      expect.objectContaining({ autoApprove: false, autoGenerated: true }),
    )
    // Y se distingue de "ya lo pedí": son dos situaciones que se atienden distinto.
    expect(res.skippedRejectedPo).toBe(1)
  })

  it('la consulta acota el rechazo en el tiempo, para no causar desabasto', async () => {
    // Una orden rechazada y olvidada no puede frenar la reposición para siempre: el
    // desabasto silencioso duele más que una orden duplicada.
    const deps = makeDeps({ getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10)] }) as any })
    await correr(ENABLED, deps)

    const where = (prisma.purchaseOrderItem.findMany as jest.Mock).mock.calls[0][0].where
    const ramaRechazo = where.purchaseOrder.OR.find((r: any) => r.status === PurchaseOrderStatus.REJECTED)
    expect(ramaRechazo.rejectedAt.gte).toBeInstanceOf(Date)
    const diasAtras = (Date.now() - ramaRechazo.rejectedAt.gte.getTime()) / (1000 * 60 * 60 * 24)
    expect(Math.round(diasAtras)).toBe(14)
  })

  it('respects the daily cap (CRITICAL first, drops what exceeds)', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 80), suggestion('b', 'HIGH', 50)] }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr({ enabled: true, dailyCapMxn: 100, minUrgency: 'LOW' }, deps)
    expect(res.skippedCap).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(
      VENUE,
      ['a'],
      expect.objectContaining({ autoApprove: false, autoGenerated: true }),
    )
  })

  // D42 (hz:77bc0e80:D42): el tope compara lo que dice la orden (con IVA) y cuenta lo que el reorden ya ordenó hoy.
  it('🔴 D42 · el tope compara el total con IVA: $90 + IVA = $104.40 no cabe en un tope de $100', async () => {
    const deps = makeDeps({ getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 90)] }) as any })
    const res = await correr({ enabled: true, dailyCapMxn: 100, minUrgency: 'LOW' }, deps)
    expect(res.skippedCap).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).not.toHaveBeenCalled()
  })

  it('🔴 D42 · el tope es del DÍA: lo ya ordenado hoy cuenta («Ejecutar ahora» después de la corrida de la noche)', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 50)] }) as any,
      gastoAutomaticoDeHoy: jest.fn().mockResolvedValue(new Decimal('45')) as any,
    })
    // 45 ya ordenados + 50 × 1.16 = 103 > 100
    const res = await correr({ enabled: true, dailyCapMxn: 100, minUrgency: 'LOW' }, deps)
    expect(res.skippedCap).toBe(1)
    expect(deps.gastoAutomaticoDeHoy).toHaveBeenCalledWith(prisma, VENUE, expect.any(Date))
  })

  it('D42 · justo en el tope sí sale, y la orden recibe las MISMAS sugerencias con que se aprobó el tope', async () => {
    const sugerencias = [suggestion('a', 'HIGH', 50)]
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: sugerencias }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr({ enabled: true, dailyCapMxn: 58, minUrgency: 'LOW' }, deps)
    expect(res.skippedCap).toBe(0)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['a'], expect.objectContaining({ sugerencias }))
  })

  it('D42 · sin tope no se consulta lo ordenado hoy', async () => {
    const deps = makeDeps({ getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 50)] }) as any })
    await correr(ENABLED, deps)
    expect(deps.gastoAutomaticoDeHoy).not.toHaveBeenCalled()
  })

  it('🔴 D42 · Codex r1 #1: todo (configuración, órdenes abiertas, gasto y alta) pasa DENTRO del candado,', async () => {
    const pasos: string[] = []
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 50)] }) as any,
      conCandadoDelReorden: jest.fn(async (_v: string, trabajo: (tx: any) => Promise<unknown>) => {
        pasos.push('candado')
        const r = await trabajo(prisma)
        pasos.push('suelta')
        return r
      }) as any,
      gastoAutomaticoDeHoy: jest.fn(async () => (pasos.push('gasto'), new Decimal(0))) as any,
      createPurchaseOrdersFromSuggestions: jest.fn(
        async () => (pasos.push('alta'), { success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
      ) as any,
    })
    await correr({ enabled: true, dailyCapMxn: 100, minUrgency: 'LOW' }, deps)
    expect(pasos).toEqual(['candado', 'gasto', 'alta', 'suelta'])
    expect(deps.gastoAutomaticoDeHoy).toHaveBeenCalledWith(prisma, VENUE, expect.any(Date))
    // La orden queda con la fecha del mismo reloj que calculó el día del tope, y se crea con la transacción del candado (r1 #4).
    const opciones = (deps.createPurchaseOrdersFromSuggestions as jest.Mock).mock.calls[0][2]
    expect(opciones.tx).toBe(prisma)
    expect(opciones.orderDate).toBeInstanceOf(Date)
  })

  it('🔴 D42 · Codex r1 #2: manda la configuración que está guardada AL CREAR, no la copia que traía la corrida', async () => {
    const deps = makeDeps({ getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 50)] }) as any })
    // La noche leyó «sin tope»; el DUEÑO acaba de guardar un tope de $50: $50 + IVA = $58 ya no cabe.
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ autoReorderConfig: { enabled: true, dailyCapMxn: 50, minUrgency: 'LOW' } })
    const res = await autoReorder.runAutoReorderForVenue(VENUE, ENABLED, deps)
    expect(res.skippedCap).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).not.toHaveBeenCalled()
  })

  it('D42 · si el reorden se apagó mientras la corrida calculaba, no crea nada', async () => {
    const deps = makeDeps({ getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 50)] }) as any })
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ autoReorderConfig: { enabled: false } })
    const res = await autoReorder.runAutoReorderForVenue(VENUE, ENABLED, deps)
    expect(res.reason).toBe('disabled')
    expect(deps.createPurchaseOrdersFromSuggestions).not.toHaveBeenCalled()
    expect(jest.requireMock('../../../../src/services/dashboard/purchaseOrder.service').sendPurchaseOrderEmailAsync).not.toHaveBeenCalled()
  })

  it('🔴 D42 · Codex r1 #7 y #9: una tarifa en otra unidad que el insumo, o en $0, no se manda sola', async () => {
    const enGramos = suggestion('a', 'CRITICAL', 50)
    ;(enGramos.suggestion.recommendedSupplier as any).unit = 'GRAM'
    const gratis = suggestion('b', 'CRITICAL', 0)
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [enGramos, gratis, suggestion('c', 'HIGH', 10)] }) as any,
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr(ENABLED, deps)
    expect(res.skippedTarifaNoUsable).toBe(2)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['c'], expect.anything())
  })

  it('totalConIva es la suma de lo que se ve: subtotal al centavo + su IVA al centavo (D51)', () => {
    expect(autoReorder.totalConIva(new Decimal('202.02')).toString()).toBe('234.34') // 202.02 + 32.32
    expect(autoReorder.totalConIva(new Decimal('0.0125')).toString()).toBe('0.01') // 0.01 + 0.00
    expect(autoReorder.totalConIva(new Decimal('0.03125')).toString()).toBe('0.03') // 0.03 + 0.00, no 0.04 (0.03125 × 1.16 redondeado)
    expect(autoReorder.totalConIva(new Decimal('10.013')).toString()).toBe('11.61') // 10.01 + 1.60, como el alta del panel
    expect(autoReorder.totalConIva(new Decimal(0)).toString()).toBe('0')
  })

  it('🔴 D42 · Codex r1 #6: el tope cuenta la ORDEN de cada proveedor, no cada renglón redondeado', () => {
    // Dos renglones de $101.01 del mismo proveedor: la orden es $202.02 + IVA = $234.34 y cabe en $234.35.
    // Redondeando por renglón eran $117.18 × 2 = $234.36 y el segundo se quedaba fuera.
    const r = autoReorder.renglonesQueCabenEnElTope(
      [suggestion('a', 'CRITICAL', 101.01), suggestion('b', 'CRITICAL', 101.01)] as any,
      new Decimal('234.35'),
      new Decimal(0),
    )
    expect(r).toEqual({ caben: ['a', 'b'], fuera: 0 })
  })

  it('🔴 D42 · Codex r2 #6: dos de $100.04 del mismo proveedor caben en $232.09 (por renglón al centavo serían $232.10)', () => {
    // La orden: $200.08 + IVA = $232.0928 → $232.09. Redondeando cada renglón: $116.05 × 2 = $232.10, y el segundo quedaría fuera.
    const r = autoReorder.renglonesQueCabenEnElTope(
      [suggestion('a', 'CRITICAL', 100.04), suggestion('b', 'CRITICAL', 100.04)] as any,
      new Decimal('232.09'),
      new Decimal(0),
    )
    expect(r).toEqual({ caben: ['a', 'b'], fuera: 0 })
  })

  it('🔴 D42 · Codex r2 #3: una tarifa que dejó de estar vigente mientras se calculaba no se compra', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10), suggestion('b', 'HIGH', 10)] }) as any,
      tarifasVigentes: jest.fn(async () => new Set(['sp_b'])),
      createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
    })
    const res = await correr(ENABLED, deps)
    expect(deps.tarifasVigentes).toHaveBeenCalledWith(prisma, VENUE, ['sp_a', 'sp_b'])
    expect(res.skippedTarifaNoUsable).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['b'], expect.anything())
  })

  it('🔴 D42 · Codex r2 #5: corridas de la misma sucursal de a una; la tercera llamada se junta con la que ya espera', async () => {
    let enCurso = 0
    let maximo = 0
    let soltar!: () => void
    const puerta = new Promise<void>(r => (soltar = r))
    const deps = makeDeps({
      getReorderSuggestions: jest.fn(async () => {
        enCurso++
        maximo = Math.max(maximo, enCurso)
        await puerta
        enCurso--
        return { suggestions: [] }
      }) as any,
    })
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ autoReorderConfig: ENABLED, timezone: 'America/Mexico_City' })
    const primera = autoReorder.runAutoReorderForVenue('venue_fila', ENABLED, deps)
    await new Promise(r => setImmediate(r))
    const segunda = autoReorder.runAutoReorderForVenue('venue_fila', ENABLED, deps)
    const tercera = autoReorder.runAutoReorderForVenue('venue_fila', ENABLED, deps)
    expect(tercera).toBe(segunda) // la que ya espera empieza después de esta llamada: la cubre
    soltar()
    await Promise.all([primera, segunda, tercera])
    expect(deps.getReorderSuggestions).toHaveBeenCalledTimes(2)
    expect(maximo).toBe(1)
    // Al terminar no queda nada esperando: la siguiente llamada corre de nuevo.
    await autoReorder.runAutoReorderForVenue('venue_fila', ENABLED, deps)
    expect(deps.getReorderSuggestions).toHaveBeenCalledTimes(3)
  })

  it('una corrida que truena no frena a la que espera', async () => {
    let soltar!: () => void
    const puerta = new Promise<void>(r => (soltar = r))
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockImplementationOnce(async () => {
          await puerta
          throw new Error('se cayó la base')
        })
        .mockResolvedValue({ suggestions: [] }) as any,
    })
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ autoReorderConfig: ENABLED, timezone: 'America/Mexico_City' })
    const primera = autoReorder.runAutoReorderForVenue('venue_truena', ENABLED, deps)
    primera.catch(() => undefined)
    await new Promise(r => setImmediate(r)) // la primera ya corre (detenida en la puerta); la segunda espera detrás de ella
    const segunda = autoReorder.runAutoReorderForVenue('venue_truena', ENABLED, deps)
    expect(segunda).not.toBe(primera)
    soltar()
    await expect(primera).rejects.toThrow('se cayó la base')
    await expect(segunda).resolves.toMatchObject({ reason: 'nothing_low' })
  })

  it('🔴 Codex r3 #2: un insumo que ya no está bajo su punto de reorden al revisarlo bajo el candado no se pide', async () => {
    const deps = makeDeps({
      existenciasParaReorden: jest.fn(
        async () =>
          new Map([
            ['a', { currentStock: new Decimal(40), reorderPoint: new Decimal(10) }],
            ['b', { currentStock: new Decimal(10), reorderPoint: new Decimal(10) }],
          ]),
      ),
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10), suggestion('b', 'HIGH', 10)] }) as any,
      createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
    })
    const res = await correr(ENABLED, deps)
    expect(res.skippedYaRepuesto).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['b'], expect.anything())
  })

  it('D42 · con proveedores distintos cada orden redondea su IVA, y lo ya gastado hoy cuenta', () => {
    const otro = suggestion('b', 'HIGH', 50)
    ;(otro.suggestion.recommendedSupplier as any).id = 'sup_2'
    // ya gastado 40 + a (50 → 58) = 98; b es otra orden (58) → 156 > 100: fuera
    const r = autoReorder.renglonesQueCabenEnElTope([suggestion('a', 'CRITICAL', 50), otro] as any, new Decimal(100), new Decimal(40))
    expect(r).toEqual({ caben: ['a'], fuera: 1 })
    // Un renglón que no cabe no aparta su lugar: el siguiente, más chico, sí entra.
    const chico = suggestion('c', 'LOW', 1)
    const r2 = autoReorder.renglonesQueCabenEnElTope([suggestion('a', 'CRITICAL', 90), chico] as any, new Decimal(10), new Decimal(0))
    expect(r2).toEqual({ caben: ['c'], fuera: 1 })
  })

  it('respects minUrgency', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'LOW', 10), suggestion('b', 'CRITICAL', 10)] }) as any,
      existenciasParaReorden: jest.fn(
        async () =>
          new Map([
            ['a', { currentStock: new Decimal(4.5), reorderPoint: new Decimal(5) }],
            ['b', { currentStock: new Decimal(0), reorderPoint: new Decimal(5) }],
          ]),
      ),
      createPurchaseOrdersFromSuggestions: jest
        .fn()
        .mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }) as any,
    })
    const res = await correr({ enabled: true, dailyCapMxn: null, minUrgency: 'HIGH' }, deps)
    expect(res.skippedLowUrgency).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(
      VENUE,
      ['b'],
      expect.objectContaining({ autoApprove: false, autoGenerated: true }),
    )
  })

  it('🔴 Codex r4 #2: la «Urgencia mínima» se mide con la existencia de ahora, en los dos sentidos', async () => {
    // «a» se calculó crítica (0 de 10) y alguien repuso 9: ahora es baja. «b» se calculó baja y se vendió todo: ahora es crítica.
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'CRITICAL', 10), suggestion('b', 'LOW', 10)] }) as any,
      existenciasParaReorden: jest.fn(
        async () =>
          new Map([
            ['a', { currentStock: new Decimal(9), reorderPoint: new Decimal(10) }],
            ['b', { currentStock: new Decimal(0), reorderPoint: new Decimal(10) }],
          ]),
      ),
      createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
    })
    const res = await correr({ enabled: true, dailyCapMxn: null, minUrgency: 'CRITICAL' }, deps)
    expect(res.skippedLowUrgency).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['b'], expect.anything())
  })

  it('🔴 Codex r4 #1: un insumo que otra operación está moviendo en ese instante (no vuelve en la lectura) no se pide', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest
        .fn()
        .mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10), suggestion('b', 'HIGH', 10)] }) as any,
      existenciasParaReorden: jest.fn(async () => new Map([['b', { currentStock: new Decimal(1), reorderPoint: new Decimal(5) }]])),
      createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
    })
    const res = await correr(ENABLED, deps)
    expect(res.skippedYaRepuesto).toBe(1)
    expect(deps.createPurchaseOrdersFromSuggestions).toHaveBeenCalledWith(VENUE, ['b'], expect.anything())
  })

  it('🔴 Codex r4 #3: el folio se aparta ANTES de revisar qué insumos ya tienen orden abierta', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10)] }) as any,
      createPurchaseOrdersFromSuggestions: jest.fn().mockResolvedValue({ success: true, ordersCreated: 1, orders: [{ id: 'po_1' }] }),
    })
    await correr(ENABLED, deps)
    const folio = (deps.apartarFolio as jest.Mock).mock.invocationCallOrder[0]
    const abiertas = (prisma.purchaseOrderItem.findMany as jest.Mock).mock.invocationCallOrder[0]
    expect(folio).toBeLessThan(abiertas)
    expect(deps.apartarFolio).toHaveBeenCalledWith(prisma, VENUE)
  })

  it('skips items with no recommended supplier', async () => {
    const deps = makeDeps({
      getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [suggestion('a', 'HIGH', 10, false)] }) as any,
    })
    const res = await correr(ENABLED, deps)
    expect(res.skippedNoSupplier).toBe(1)
    expect(res.ordersCreated).toBe(0)
    expect(deps.createPurchaseOrdersFromSuggestions).not.toHaveBeenCalled()
  })

  it('does nothing when disabled', async () => {
    const deps = makeDeps()
    const res = await correr({ enabled: false, dailyCapMxn: null, minUrgency: 'LOW' }, deps)
    expect(res.ran).toBe(false)
    expect(res.reason).toBe('disabled')
    expect(deps.getReorderSuggestions).not.toHaveBeenCalled()
  })

  it('does nothing when the venue lacks the AUTO_REORDER feature', async () => {
    const deps = makeDeps({ venueHasFeatureAccess: jest.fn().mockResolvedValue(false) as any })
    const res = await correr(ENABLED, deps)
    expect(res.ran).toBe(false)
    expect(res.reason).toBe('no_feature')
  })

  it('runs a purchased AUTO_REORDER grant without requiring a PREMIUM label', async () => {
    const deps = makeDeps({
      getVenueBaseTier: jest.fn().mockResolvedValue(null) as any,
      hasCapabilityGrant: jest.fn().mockResolvedValue(true) as any,
    })
    const res = await correr(ENABLED, deps)
    expect(res.ran).toBe(true)
    expect(deps.getReorderSuggestions).toHaveBeenCalled()
  })

  it('does nothing for a non-PREMIUM (demo/exempt) venue even if feature access is true', async () => {
    const deps = makeDeps({ getVenueBaseTier: jest.fn().mockResolvedValue(null) as any })
    const res = await correr(ENABLED, deps)
    expect(res.ran).toBe(false)
    expect(res.reason).toBe('not_premium')
    expect(deps.getReorderSuggestions).not.toHaveBeenCalled()
  })
})

describe('parseAutoReorderConfig', () => {
  it('defaults to disabled on null', () => {
    expect(autoReorder.parseAutoReorderConfig(null)).toEqual({ enabled: false, dailyCapMxn: null, minUrgency: 'LOW' })
  })
  it('parses a full config', () => {
    expect(autoReorder.parseAutoReorderConfig({ enabled: true, dailyCapMxn: 5000, minUrgency: 'HIGH' } as Prisma.JsonValue)).toEqual({
      enabled: true,
      dailyCapMxn: 5000,
      minUrgency: 'HIGH',
    })
  })
  it('ignores invalid minUrgency / non-positive cap', () => {
    expect(autoReorder.parseAutoReorderConfig({ enabled: true, dailyCapMxn: -3, minUrgency: 'NOPE' } as any)).toEqual({
      enabled: true,
      dailyCapMxn: null,
      minUrgency: 'LOW',
    })
  })
})
