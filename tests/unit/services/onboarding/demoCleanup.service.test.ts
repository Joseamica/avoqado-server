// Guards the trial→real conversion against destroying user-captured data.
//
// Real prod bug (audit 2026-08-12, verified): cleanDemoData zeroed NON-demo
// Inventory and RawMaterial stock (`updateMany({ where: { isDemo: false },
// data: { currentStock: 0 } })`) and deleted ALL RawMaterialMovements and
// StockBatches of the venue — wiping the real inventory the user captured
// during the trial. The cleanup must only ever touch isDemo:true data.

import { prismaMock } from '@tests/__helpers__/setup'
import { cleanDemoData } from '@/services/onboarding/demoCleanup.service'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'

const VENUE_ID = 'venue-1'

/**
 * Planes editables B2, Task 8 (b2-r1 #10): la limpieza revisa el estado del negocio en la MISMA fila que toma `FOR UPDATE`. Las
 * pruebas de abajo leen esa fila con este estado (por default `TRIAL`: un demo que todavía se puede limpiar).
 */
let estadoDelNegocio: string | null = 'TRIAL'
const esLaFilaDelNegocio = (sql: string) => /FROM "Venue" WHERE/.test(sql) && /FOR UPDATE/.test(sql)
const filaDelNegocio = () => (estadoDelNegocio === null ? [] : [{ status: estadoDelNegocio }])

// Every model cleanDemoData mutates or reads. jest.clearAllMocks() in the
// global beforeEach wipes return values, so re-prime before each test.
const TOUCHED_MODELS = [
  'payment',
  'order',
  'orderItem',
  'review',
  'rawMaterialMovement',
  'stockBatch',
  'venuePaymentConfig',
  'venuePricingStructure',
  'providerCostStructure',
  'merchantAccount',
  'organizationPaymentConfig',
  'customer',
  'recipeLine',
  'recipe',
  'inventory',
  'product',
  'productModifierGroup',
  'modifier',
  'modifierGroup',
  'menuCategory',
  'menuCategoryAssignment',
  'menu',
  'table',
  'area',
  'customerGroup',
  'loyaltyConfig',
  'rawMaterial',
  'stockCount',
] as const

describe('cleanDemoData (trial→real conversion)', () => {
  beforeEach(() => {
    for (const model of TOUCHED_MODELS) {
      const mock = (prismaMock as any)[model]
      mock.deleteMany?.mockResolvedValue({ count: 0 })
      mock.updateMany?.mockResolvedValue({ count: 0 })
      mock.findMany?.mockResolvedValue([])
      mock.findUnique?.mockResolvedValue(null)
    }
    // El candado de posiciones (fe2b91) lee la organización del negocio antes de formarse.
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org-1' })
    // Los candados en SQL (posiciones, y los de tarifas/costos y canales de na4b2c82): sin filas por default. La fila del negocio
    // trae su estado (Task 8).
    estadoDelNegocio = 'TRIAL'
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray) =>
      esLaFilaDelNegocio(strings.join('?')) ? filaDelNegocio() : [],
    )
  })

  // ==========================================
  // THE BUG: user-captured (non-demo) inventory must survive conversion
  // ==========================================

  it('never zeroes non-demo Inventory stock', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.inventory.updateMany).not.toHaveBeenCalled()
  })

  it('never zeroes non-demo RawMaterial stock or cost', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.rawMaterial.updateMany).not.toHaveBeenCalled()
  })

  it('only deletes RawMaterialMovements belonging to demo raw materials', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.rawMaterialMovement.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.rawMaterialMovement.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, rawMaterial: { isDemo: true } },
    })
  })

  it('only deletes StockBatches belonging to demo raw materials (preserves the FIFO chain of real stock)', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.stockBatch.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.stockBatch.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, rawMaterial: { isDemo: true } },
    })
  })

  // ==========================================
  // REGRESSION: demo data is still cleaned as before
  // ==========================================

  it('still deletes only isDemo Inventory records', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.inventory.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.inventory.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, isDemo: true },
    })
  })

  it('still deletes only isDemo RawMaterials', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.rawMaterial.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.rawMaterial.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, isDemo: true },
    })
  })

  it('still deletes all orders and payments of the venue (transactional demo data)', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.payment.deleteMany).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
    expect(prismaMock.order.deleteMany).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
  })

  it('still deletes only isDemo Products', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.product.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.product.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, isDemo: true },
    })
  })

  it('reports the demo-scoped movement/batch deletions in the result', async () => {
    prismaMock.rawMaterialMovement.deleteMany.mockResolvedValue({ count: 3 })
    prismaMock.stockBatch.deleteMany.mockResolvedValue({ count: 2 })

    const result = await cleanDemoData(VENUE_ID)

    expect(result.deletedMovements).toBe(3)
    expect(result.deletedBatches).toBe(2)
  })

  it('plan 5 · borra renglones y órdenes ANTES que los productos demo (el trigger de Product lo exige)', async () => {
    prismaMock.order.findMany.mockResolvedValue([{ id: 'o1' }] as never)

    await cleanDemoData(VENUE_ID)

    const productos = prismaMock.product.deleteMany.mock.invocationCallOrder[0]
    expect(prismaMock.orderItem.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(productos)
    expect(prismaMock.order.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(productos)
  })

  // hz:fadcb147:D35 (Codex código r1 #1): borrar artículos demo quita por cascada sus líneas de los conteos abiertos. El conteo
  // cambió: sube su revisión y corta la cadena del último envío, así nadie sigue escribiendo encima ni da esa línea por guardada.
  it('D35 · antes de borrar productos e insumos demo, sube la revisión de los conteos abiertos que los cuentan y corta su cadena', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.stockCount.updateMany).toHaveBeenCalledWith({
      where: {
        venueId: VENUE_ID,
        status: 'IN_PROGRESS',
        items: { some: { OR: [{ product: { isDemo: true } }, { rawMaterial: { isDemo: true } }] } },
      },
      data: {
        revision: { increment: 1 },
        lastWriteId: null,
        lastWriteBase: null,
        lastWriteRevision: null,
        lastWriteSeq: null,
      },
    })
    const conteos = prismaMock.stockCount.updateMany.mock.invocationCallOrder[0]
    expect(conteos).toBeLessThan(prismaMock.product.deleteMany.mock.invocationCallOrder[0])
    expect(conteos).toBeLessThan(prismaMock.rawMaterial.deleteMany.mock.invocationCallOrder[0])
  })

  // ==========================================
  // Cross-tenant bug (found 2026-09-29, reproduced with data): demo RecipeLines,
  // Recipes and Modifiers were deleted with `{ isDemo: true }` alone, so converting
  // ONE demo venue wiped the demo recipes and extras of EVERY other demo venue.
  // ==========================================

  it('only deletes demo RecipeLines of this venue', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.recipeLine.deleteMany).toHaveBeenCalledWith({
      where: { isDemo: true, recipe: { product: { venueId: VENUE_ID } } },
    })
  })

  it('only deletes demo Recipes of this venue', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.recipe.deleteMany).toHaveBeenCalledWith({
      where: { isDemo: true, product: { venueId: VENUE_ID } },
    })
  })

  it('only deletes demo Modifiers of this venue', async () => {
    await cleanDemoData(VENUE_ID)

    expect(prismaMock.modifier.deleteMany).toHaveBeenCalledWith({
      where: { isDemo: true, group: { venueId: VENUE_ID } },
    })
  })

  it('scopes EVERY delete to this venue (no cleanup can reach another tenant)', async () => {
    await cleanDemoData(VENUE_ID)

    const sinAcotar = TOUCHED_MODELS.flatMap(model =>
      ((prismaMock as any)[model].deleteMany?.mock.calls ?? [])
        .filter(([args]: [unknown]) => !JSON.stringify(args).includes(VENUE_ID))
        .map(([args]: [unknown]) => `${model}: ${JSON.stringify(args)}`),
    )
    expect(sinAcotar).toEqual([])
  })
  // Planes editables B2, Task 8 (b2-r1 #10): dos pestañas convierten el mismo demo; la segunda leyó TRIAL antes de que la primera
  // convirtiera. Si su limpieza corre DESPUÉS, el negocio ya es real y tiene ventas suyas: la revisión del estado va dentro del candado
  // de la fila del negocio, así que la segunda espera a la primera y luego ve el estado nuevo.
  describe('b2-r1 #10: la limpieza sólo borra un negocio que sigue siendo demo al tomar su fila', () => {
    it('🔴 con el negocio ya en PENDING_ACTIVATION al tomar la fila → { skippedReason: "NOT_DEMO" } y cero deleteMany', async () => {
      estadoDelNegocio = 'PENDING_ACTIVATION'

      const r = await cleanDemoData(VENUE_ID, 'staff-1')

      expect(r.skippedReason).toBe('NOT_DEMO')
      expect(r.deletedOrders).toBe(0)
      expect(r.deletedPayments).toBe(0)
      const escrituras = TOUCHED_MODELS.flatMap(model => {
        const mock = (prismaMock as any)[model]
        return ['deleteMany', 'updateMany', 'delete', 'update']
          .filter(op => (mock[op]?.mock.calls.length ?? 0) > 0)
          .map(op => `${model}.${op}`)
      })
      expect(escrituras).toEqual([])
      expect(prismaMock.exchange.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.exchangeCreditLink.deleteMany).not.toHaveBeenCalled()
      // Ni siquiera llega a la revisión de tarjetas: el estado se lee en la misma consulta que toma la fila.
      expect(prismaMock.giftCard.findFirst).not.toHaveBeenCalled()
      // La fila se tomó (y se leyó su estado) dentro del candado.
      const consultas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([strings]: [TemplateStringsArray]) => strings.join('?'))
      expect(consultas.filter(esLaFilaDelNegocio)).toEqual([
        expect.stringMatching(/SELECT .*status.* FROM "Venue" WHERE id = \? FOR UPDATE/),
      ])
      expect(jest.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('ya no es demo'),
        expect.objectContaining({ venueId: VENUE_ID, skippedReason: 'NOT_DEMO' }),
      )
    })

    it.each([['ACTIVE'], ['ONBOARDING'], [null]])('con el negocio en %s (null = ya no existe) tampoco borra nada', async estado => {
      estadoDelNegocio = estado

      const r = await cleanDemoData(VENUE_ID)

      expect(r.skippedReason).toBe('NOT_DEMO')
      expect(prismaMock.payment.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.order.deleteMany).not.toHaveBeenCalled()
    })

    // D8 (parada 5 «A»): la conversión con prueba revisa Stripe ANTES y escribe la prueba AL FINAL de la misma transacción.
    it('🔴 los ganchos de la conversión con prueba: antes (primera sentencia) y al terminar; con NOT_DEMO, sólo el de antes', async () => {
      const llamadas: string[] = []
      const ganchos = {
        antesDeLimpiar: jest.fn(async () => void llamadas.push('antes')),
        alTerminar: jest.fn(async () => void llamadas.push('al terminar')),
      }
      prismaMock.payment.deleteMany.mockImplementation((async () => (llamadas.push('borra'), { count: 0 })) as never)
      await cleanDemoData(VENUE_ID, 'staff-1', ganchos)
      expect(llamadas[0]).toBe('antes')
      expect(llamadas.at(-1)).toBe('al terminar')
      expect(llamadas).toContain('borra')

      llamadas.length = 0
      estadoDelNegocio = 'PENDING_ACTIVATION'
      await cleanDemoData(VENUE_ID, 'staff-1', ganchos)
      expect(llamadas).toEqual(['antes'])
    })

    it('con tarjetas de regalo vendidas no borra nada, pero la prueba sí se escribe (la conversión sigue)', async () => {
      prismaMock.giftCard.findFirst.mockResolvedValue({ id: 'cgift' } as never)
      const alTerminar = jest.fn(async () => undefined)
      const r = await cleanDemoData(VENUE_ID, 'staff-1', { alTerminar })
      expect(r.skippedReason).toBe('GIFT_CARDS')
      expect(alTerminar).toHaveBeenCalledTimes(1)
      prismaMock.giftCard.findFirst.mockResolvedValue(null)
    })

    it('regresión · en TRIAL limpia como hoy, sin skippedReason', async () => {
      const r = await cleanDemoData(VENUE_ID)

      expect(r.skippedReason).toBeUndefined()
      expect(prismaMock.payment.deleteMany).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
      expect(prismaMock.order.deleteMany).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
    })
  })

  // Encargo fe2b91 (hz:87f4b879:D7): una cuenta demo en UNA posición ya no borra la configuración entera ni las tarifas de las
  // posiciones con cuenta real. La prueba contra base real está en tests/integration/demo/limpiezaDemoCuentasReales.
  describe('cuentas de cobro: sólo se limpia la posición con cuenta demo', () => {
    const conConfig = (config: { primaryAccountId: string; secondaryAccountId?: string | null; tertiaryAccountId?: string | null }) => {
      ;(prismaMock.venuePaymentConfig.findUnique as jest.Mock).mockResolvedValue({
        secondaryAccountId: null,
        tertiaryAccountId: null,
        ...config,
      })
    }
    // `enUso`: cuentas demo que alguna configuración (negocio u organización) sigue usando después de la limpieza.
    const sonDemo = (ids: string[], enUso: string[] = []) =>
      (prismaMock.merchantAccount.findMany as jest.Mock).mockImplementation(async ({ where }: any) =>
        (where.id.in as string[])
          .filter(id => ids.includes(id))
          .filter(id => (where.venueConfigsPrimary ? !enUso.includes(id) : true))
          .map(id => ({ id })),
      )

    it('🔴 principal real + secundaria demo: NO borra la configuración; vacía sólo la secundaria y borra sólo su tarifa', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'demo-1' })
      sonDemo(['demo-1'])

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.venuePaymentConfig.delete).not.toHaveBeenCalled()
      expect(prismaMock.venuePaymentConfig.update).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID },
        data: { secondaryAccountId: null },
      })
      expect(prismaMock.venuePricingStructure.deleteMany).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID, accountType: { in: ['SECONDARY'] } },
      })
    })

    it('principal demo + secundaria real (Codex r3): como antes borra la configuración, pero NUNCA la cuenta real', async () => {
      conConfig({ primaryAccountId: 'demo-1', secondaryAccountId: 'real-1' })
      sonDemo(['demo-1'])

      const r = await cleanDemoData(VENUE_ID)

      expect(prismaMock.venuePaymentConfig.delete).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
      expect(prismaMock.venuePaymentConfig.update).not.toHaveBeenCalled()
      expect(prismaMock.merchantAccount.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['demo-1'] } } })
      expect(r.pagosDemo?.cuentasRealesDesligadas).toEqual([{ posicion: 'SECONDARY', id: 'real-1' }])
    })

    it('regresión · todas demo: borra la configuración y todas sus tarifas, como siempre', async () => {
      conConfig({ primaryAccountId: 'demo-1', secondaryAccountId: 'demo-2' })
      sonDemo(['demo-1', 'demo-2'])

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.venuePaymentConfig.delete).toHaveBeenCalledWith({ where: { venueId: VENUE_ID } })
      expect(prismaMock.venuePricingStructure.deleteMany).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID },
      })
    })

    it('[real, demo, demo]: vacía las dos demo en una sola escritura y borra sólo sus tarifas', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'demo-1', tertiaryAccountId: 'demo-2' })
      sonDemo(['demo-1', 'demo-2'])

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.venuePaymentConfig.delete).not.toHaveBeenCalled()
      expect(prismaMock.venuePaymentConfig.update).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID },
        data: { secondaryAccountId: null, tertiaryAccountId: null },
      })
      expect(prismaMock.venuePricingStructure.deleteMany).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID, accountType: { in: ['SECONDARY', 'TERTIARY'] } },
      })
    })

    it('Codex r1 #1: toma el candado de posiciones ANTES de leer la configuración de pagos', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'demo-1' })
      sonDemo(['demo-1'])
      const orden: string[] = []
      ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray) => {
        if (strings.join('?').includes('posiciones-de-cobro') || strings.join('?').includes('pg_advisory_xact_lock')) orden.push('candado')
        return esLaFilaDelNegocio(strings.join('?')) ? filaDelNegocio() : []
      })
      ;(prismaMock.venuePaymentConfig.findUnique as jest.Mock).mockImplementation(async () => {
        orden.push('leer')
        return { primaryAccountId: 'real-1', secondaryAccountId: 'demo-1', tertiaryAccountId: null }
      })

      await cleanDemoData(VENUE_ID)

      expect(orden[0]).toBe('candado')
      expect(orden).toContain('leer')
    })

    it('Codex r1/r2 #2: una cuenta demo que usa una organización no se borra (su llave tumbaría toda la limpieza)', async () => {
      conConfig({ primaryAccountId: 'demo-1', secondaryAccountId: 'demo-2' })
      sonDemo(['demo-1', 'demo-2'], ['demo-2'])

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.merchantAccount.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['demo-1'] } } })
      // Se pregunta por cada cuenta, también por las organizaciones, sin tope.
      expect(prismaMock.merchantAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            orgConfigsPrimary: { none: {} },
            orgConfigsSecondary: { none: {} },
            orgConfigsTertiary: { none: {} },
          }),
        }),
      )
    })

    // hz:nube0000:na4b2c82: al borrar la tarifa o el costo demo, la llave pone en null el enlace de un canal en línea real
    // (FK SET NULL). Se sigue borrando (Codex r2 #1 de fe2b91), pero ANTES se bloquean las estructuras que se van y los canales
    // ligados (Codex r1 #11), y cada canal queda en la bitácora DENTRO de la transacción (Codex r1 #12) y en el resultado.
    const conSql = (responder: (sql: string, valores: unknown[]) => unknown[]) =>
      (prismaMock.$queryRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = Prisma.sql(strings, ...(values as any[]))
        if (esLaFilaDelNegocio(q.text)) return filaDelNegocio()
        return responder(q.text, q.values) // `text`: con $1, $2 como los ve Postgres
      })
    const filasDeBitacora = () =>
      (prismaMock.activityLog.create as jest.Mock).mock.calls
        .map(([a]: any) => a.data)
        .filter((d: any) => d.action === 'DEMO_CLEANUP_ECOMMERCE_CHANNEL_UNLINKED')

    it('🔴 canal en línea ligado a la tarifa de una posición demo: se bloquea y se detecta ANTES de borrar, sale en el resultado y en la bitácora', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'demo-1' })
      sonDemo(['demo-1'])
      const orden: string[] = []
      const consultas: Array<{ sql: string; valores: unknown[] }> = []
      conSql((sql, valores) => {
        consultas.push({ sql, valores })
        if (sql.includes('FROM "VenuePricingStructure"')) return orden.push('candado-tarifas'), [{ id: 'tarifa-sec' }]
        if (sql.includes('FROM "EcommerceMerchant"') && sql.includes('"pricingStructureId"')) {
          orden.push('canales')
          return [{ id: 'canal-1', venueId: VENUE_ID, channelName: 'Web Principal', estructura: 'tarifa-sec' }]
        }
        return []
      })
      ;(prismaMock.venuePricingStructure.deleteMany as jest.Mock).mockImplementation(async () => (orden.push('borrar'), { count: 1 }))

      const r = await cleanDemoData(VENUE_ID, 'staff-1')

      expect(orden).toEqual(['candado-tarifas', 'canales', 'borrar'])
      const candado = consultas.find(c => c.sql.includes('FROM "VenuePricingStructure"'))!
      expect(candado.sql).toMatch(/"venueId" = \$1 AND "accountType"::text = ANY\(\$2\) FOR UPDATE/)
      expect(candado.valores).toEqual([VENUE_ID, ['SECONDARY']])
      expect(consultas.find(c => c.sql.includes('FROM "EcommerceMerchant"'))!.sql).toMatch(/FOR UPDATE/)
      expect(r.canalesEnLineaSinTarifa).toEqual([
        { id: 'canal-1', venueId: VENUE_ID, channelName: 'Web Principal', perdio: ['tarifa'], pricingStructureId: 'tarifa-sec' },
      ])
      expect(filasDeBitacora()).toEqual([
        expect.objectContaining({
          staffId: null, // Codex r2 #9 y #10: sin actor (la llave no tumba la limpieza; el otro negocio no ve quién)
          venueId: VENUE_ID,
          entity: 'EcommerceMerchant',
          entityId: 'canal-1',
          data: expect.objectContaining({ channelName: 'Web Principal', perdio: ['tarifa'], pricingStructureId: 'tarifa-sec' }),
        }),
      ])
    })

    it('🔴 principal demo: todas las tarifas del negocio y el costo de la cuenta demo; un canal de OTRO negocio va a SU bitácora', async () => {
      conConfig({ primaryAccountId: 'demo-1' })
      sonDemo(['demo-1'])
      const consultasHechas: string[] = []
      conSql(sql => {
        consultasHechas.push(sql)
        if (sql.includes('FROM "VenuePricingStructure"')) return [{ id: 't1' }]
        if (sql.includes('FROM "ProviderCostStructure"')) return [{ id: 'c1' }]
        if (sql.includes('FROM "EcommerceMerchant"') && sql.includes('"pricingStructureId"'))
          return [{ id: 'canal-1', venueId: VENUE_ID, channelName: 'Web Principal', estructura: 't1' }]
        if (sql.includes('FROM "EcommerceMerchant"') && sql.includes('"costStructureId"'))
          return [
            { id: 'canal-1', venueId: VENUE_ID, channelName: 'Web Principal', estructura: 'c1' },
            { id: 'canal-2', venueId: 'otro-negocio', channelName: 'App', estructura: 'c1' },
          ]
        return []
      })

      const r = await cleanDemoData(VENUE_ID, 'staff-1')

      // Codex r2 #7: la cuenta demo se toma `FOR UPDATE` antes de listar sus costos (un costo nuevo no se cuela).
      expect(consultasHechas.some(q => /FROM "MerchantAccount" WHERE id = ANY\(\$1\) FOR UPDATE/.test(q))).toBe(true)
      expect(r.canalesEnLineaSinTarifa).toEqual([
        {
          id: 'canal-1',
          venueId: VENUE_ID,
          channelName: 'Web Principal',
          perdio: ['tarifa', 'costo'],
          pricingStructureId: 't1',
          costStructureId: 'c1',
        },
        { id: 'canal-2', venueId: 'otro-negocio', channelName: 'App', perdio: ['costo'], costStructureId: 'c1' },
      ])
      expect(filasDeBitacora()).toEqual([
        expect.objectContaining({ entityId: 'canal-1', venueId: VENUE_ID }),
        expect.objectContaining({
          entityId: 'canal-2',
          venueId: 'otro-negocio',
          data: expect.not.objectContaining({ negocioConvertido: expect.anything() }),
        }),
      ])
    })

    it('sin canales ligados: resultado vacío y ninguna fila de canal en la bitácora', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'demo-1' })
      sonDemo(['demo-1'])

      const r = await cleanDemoData(VENUE_ID)

      expect(r.canalesEnLineaSinTarifa).toEqual([])
      expect(filasDeBitacora()).toEqual([])
    })

    it('regresión · todas reales: no toca la configuración ni las tarifas', async () => {
      conConfig({ primaryAccountId: 'real-1', secondaryAccountId: 'real-2' })
      sonDemo([])

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.venuePaymentConfig.delete).not.toHaveBeenCalled()
      expect(prismaMock.venuePaymentConfig.update).not.toHaveBeenCalled()
      expect(prismaMock.venuePricingStructure.deleteMany).not.toHaveBeenCalled()
    })
  })

  // S5b (red por traba, R65 b): el resultado nace dentro de cada intento y sale en el retorno.
  describe('tras un 40P01 sólo cuenta el intento ganador', () => {
    const abortarElPrimerIntento = () => {
      let llamada = 0
      prismaMock.$transaction.mockImplementation((async (cb: any) => {
        const r = await cb(prismaMock)
        if (++llamada === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        return r
      }) as any)
    }
    afterEach(() => {
      prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
    })

    it('[repetirNoDuplica:cleanDemoData] los conteos del intento ABORTADO no se cuelan: si el ganador se salta (GIFT_CARDS), nada de lo que borró el primero queda en el resultado', async () => {
      // Intento 1: sin tarjetas ⇒ borra (cuenta 5 pagos) y se aborta. Intento 2: ya hay una tarjeta vendida ⇒ salta sin borrar nada.
      ;(prismaMock.payment.deleteMany as jest.Mock).mockResolvedValue({ count: 5 })
      ;(prismaMock.giftCard.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValue({ id: 'gc1' })
      abortarElPrimerIntento()

      const r = await cleanDemoData(VENUE_ID)

      expect(r.skippedReason).toBe('GIFT_CARDS')
      expect(r.deletedPayments).toBe(0)
      expect(r.deletedOrders).toBe(0)
    })

    it('[repetirNoDuplica:cleanDemoData] un «salto» (GIFT_CARDS) del intento abortado no se queda pegado al resultado del ganador', async () => {
      ;(prismaMock.giftCard.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'gc1' }).mockResolvedValue(null)
      abortarElPrimerIntento()

      const r = await cleanDemoData(VENUE_ID)

      expect(r.skippedReason).toBeUndefined()
      expect(prismaMock.payment.deleteMany).toHaveBeenCalled()
    })
  })

  // hz:5fad4f26:D10: «Combinar» (importar menú) adopta un grupo demo: el grupo deja de ser demo, pero sus opciones de ejemplo que el
  // archivo no traía siguen siéndolo y la conversión las borra. Si sin ellas la caja ya no puede cumplir el mínimo, no se convierte:
  // no se le cambia la configuración al dueño sin avisarle; el motivo nombra el grupo, lo que se borra y dónde se corrige.
  describe('D10: un grupo adoptado que se queda sin las opciones que pide', () => {
    const salsas = { name: 'Salsas', required: true, allowMultiple: true, allowRepeat: false, minSelections: 2, maxSelections: null }
    /** Tras borrar lo demo, a «Salsas» sólo le queda «Verde» (una vez, o las que quiera si `verdeSeRepite`). */
    const conLasOpciones = (verdeSeRepite: boolean) => {
      ;(prismaMock.modifierGroup.findUnique as jest.Mock).mockResolvedValue({ ...salsas, allowRepeat: verdeSeRepite })
      ;(prismaMock.modifier.findMany as jest.Mock).mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        if (where.isDemo) {
          return [
            { groupId: 'g-salsas', name: 'Roja' },
            { groupId: 'g-salsas', name: 'Habanero' },
          ]
        }
        return where.groupId === 'g-salsas' ? [{ id: 'm-verde', active: true, maxQuantity: null }] : []
      })
    }

    it('🔴 no convierte: 400 que nombra el grupo, las opciones de ejemplo que se borran y dónde se corrige', async () => {
      conLasOpciones(false)

      const error = await cleanDemoData(VENUE_ID).then(
        () => null,
        (e: Error) => e,
      )

      expect(error).toMatchObject({ statusCode: 400 })
      const message = error?.message
      expect(message).toContain('«Salsas»')
      expect(message).toContain('pide elegir 2')
      expect(message).toContain('«Roja»')
      expect(message).toContain('«Habanero»')
      expect(message).toContain('Grupos Modificadores')
    })

    it('los grupos que se revisan son los que se quedan (no demo y vivos) de ESTE negocio con opciones demo, también apagadas', async () => {
      conLasOpciones(true)

      await cleanDemoData(VENUE_ID)

      expect(prismaMock.modifier.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { isDemo: true, group: { venueId: VENUE_ID, isDemo: false, active: true } } }),
      )
    })

    // Codex r1 #7: si la limpieza lee qué opciones demo están prendidas ANTES del candado, un GERENTE puede prender «Roja» (demo) y
    // apagar «Verde» en medio: la limpieza borra «Roja», no revisa el grupo y lo deja sin vender. El candado va primero, en orden.
    it('🔴 toma el candado de esos grupos, en orden, ANTES de releer las opciones prendidas y de borrar', async () => {
      conLasOpciones(true)

      await cleanDemoData(VENUE_ID)

      const llamadas = (prismaMock.$queryRaw as jest.Mock).mock
      const i = llamadas.calls.findIndex(([sql]: [TemplateStringsArray]) => /"ModifierGroup".*ORDER BY id FOR UPDATE/s.test(sql.join('?')))
      expect(i).toBeGreaterThanOrEqual(0)
      expect(llamadas.calls[i].slice(1)).toEqual([['g-salsas']])
      const candado = llamadas.invocationCallOrder[i]
      const prendidas = (prismaMock.modifier.findMany as jest.Mock).mock.calls.findIndex(([a]: any[]) => a.where.active === true)
      expect(candado).toBeLessThan((prismaMock.modifier.findMany as jest.Mock).mock.invocationCallOrder[prendidas])
      expect(candado).toBeLessThan((prismaMock.modifier.deleteMany as jest.Mock).mock.invocationCallOrder[0])
    })

    it('si «Verde» se puede elegir dos veces, el grupo sigue vendible y se limpia como hoy', async () => {
      conLasOpciones(true)

      const r = await cleanDemoData(VENUE_ID)

      expect(r.skippedReason).toBeUndefined()
      expect(prismaMock.modifier.deleteMany).toHaveBeenCalledWith({ where: { isDemo: true, group: { venueId: VENUE_ID } } })
    })
  })
})
