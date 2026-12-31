process.env.OPENAI_API_KEY = 'test-api-key-for-unit-tests'

import OpenAI from 'openai'
import { StaffRole } from '@prisma/client'
import { ActionEngine } from '@/services/dashboard/chatbot-actions/action-engine.service'
import { actionRegistry } from '@/services/dashboard/chatbot-actions/action-registry'
import { registerAllActions } from '@/services/dashboard/chatbot-actions/definitions'
import { ConversationOrchestratorService } from '@/services/dashboard/chatbot-conversation/conversation-orchestrator.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { UserRole } from '@/services/dashboard/table-access-control.service'
import { SqlValidationService } from '@/services/dashboard/sql-validation.service'
import textToSqlService from '@/services/dashboard/text-to-sql-assistant.service'
import { NO_VE_COSTOS } from '@/services/inventory/verCostos'
import { getUserAccess } from '@/services/access/access.service'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/access.service', () => ({ getUserAccess: jest.fn() }))

/** hz:e255fb63:D1: el asistente del panel contesta con frases y también hace cambios; aquí se fija que ni diga ni ponga un costo. */
const conPermisos = (...corePermissions: string[]) =>
  (getUserAccess as jest.Mock).mockResolvedValue({ role: StaffRole.MANAGER, corePermissions })

beforeEach(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
})
afterEach(() => {
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
})

describe('la rentabilidad', () => {
  const asistente = new ConversationOrchestratorService({} as OpenAI, {} as never)
  const preguntar = async () =>
    (await (asistente as any).executeQueryStep({ tool: 'profitAnalysis', args: { dateRange: 'thisMonth' } }, 'venue-1', 'es', 'user-1'))
      .response
  beforeEach(() => {
    jest.spyOn(SharedQueryService, 'getProfitAnalysis').mockResolvedValue({
      ...{ totalRevenue: 100, totalCost: 27.14, grossProfit: 72.86, grossMarginPercent: 72.86, topProfitableProducts: [], currency: 'MXN' },
    } as never)
  })

  it('🔴 sin la casilla la niega; con ella, o apagado, la dice', async () => {
    conPermisos('inventory:read')
    expect(await preguntar()).toContain(NO_VE_COSTOS)
    conPermisos('inventory:read', 'inventory:view-costs')
    expect(await preguntar()).toContain('27.14')
    delete process.env.COSTOS_SE_PUEDEN_OCULTAR
    conPermisos('inventory:read')
    expect(await preguntar()).toContain('27.14')
  })
})

describe('los cambios que hace', () => {
  beforeAll(() => registerAllActions())
  const puede = (actionType: string, params: Record<string, unknown>, ...permissions: string[]) =>
    (new ActionEngine(...([] as unknown as ConstructorParameters<typeof ActionEngine>)) as any).hasRequiredPermission(
      { role: StaffRole.MANAGER, permissions },
      actionRegistry.get(actionType),
      params,
    )
  const TODO = ['inventory:create', 'inventory:update', 'menu:update', 'menu:create']

  it.each([
    ['inventory.rawMaterial.create', {}],
    ['inventory.purchaseOrder.create', {}],
    ['inventory.purchaseOrder.approve', {}],
    ['supplier.createPricing', {}],
    ['pricing.applySuggestedPrice', {}],
    ['inventory.recipe.recalculateCost', {}],
    ['inventory.rawMaterial.update', { costPerUnit: 5 }],
    ['inventory.product.adjustStock', { unitCost: 0 }],
  ])('🔴 «%s» %o pide la casilla', (accion, params) => {
    expect(puede(accion, params, ...TODO)).toBe(false)
    expect(puede(accion, params, ...TODO, 'inventory:view-costs')).toBe(true)
    delete process.env.COSTOS_SE_PUEDEN_OCULTAR
    expect(puede(accion, params, ...TODO)).toBe(true)
  })

  it('mover cantidades no la pide', () => {
    expect(puede('inventory.product.adjustStock', { quantity: 3 }, ...TODO)).toBe(true)
    expect(puede('inventory.rawMaterial.update', { minimumStock: 3 }, ...TODO)).toBe(true)
    expect(puede('inventory.purchaseOrder.receive', {}, ...TODO)).toBe(true)
  })
})

describe('las consultas libres', () => {
  const venueId = 'cmtest0000000000000000001' // cuid falso: la consulta debe nombrar el negocio
  const correr = (columnas: string, resto = '') =>
    (textToSqlService as any).executeSafeQuery(
      `SELECT ${columnas} FROM "Product" WHERE "venueId" = '${venueId}'${resto}`,
      venueId,
      undefined,
      UserRole.ADMIN,
      'user-1',
    )
  beforeEach(() => {
    conPermisos('inventory:read')
    jest.spyOn(SqlValidationService, 'validateDryRun').mockResolvedValue({ isValid: true, errors: [], warnings: [] } as never)
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (f: any) =>
      f({ $executeRawUnsafe: jest.fn(), $queryRawUnsafe: jest.fn().mockResolvedValue([{ name: 'Agua', price: 100, cost: 17.53 }]) }),
    )
  })
  afterEach(() => jest.restoreAllMocks())

  it('🔴 sin la casilla no se pide un costo, no se filtra por él, y si llega sin nombrarlo sale vacío', async () => {
    await expect(correr('"cost" AS "x"')).rejects.toThrow(NO_VE_COSTOS)
    await expect(correr('"name"', ' AND "cost" > 17')).rejects.toThrow(NO_VE_COSTOS)
    expect((await correr('"name", "price"')).result).toEqual([{ name: 'Agua', price: 100, cost: null }])
  })

  it('🔴 un producto que se llama como un costo sí se pregunta (Codex r1 #3)', async () => {
    expect((await correr('"name", "price"', ` AND "name" ILIKE '%costillas%'`)).result).toHaveLength(1)
    await expect(correr('"name"', ` AND "name" ILIKE '%costillas%' AND "cost" > 1`)).rejects.toThrow(NO_VE_COSTOS)
  })

  it('con la casilla, igual que siempre', async () => {
    conPermisos('inventory:view-costs')
    expect((await correr('"cost" AS "x"')).result).toEqual([{ name: 'Agua', price: 100, cost: 17.53 }])
  })
})
