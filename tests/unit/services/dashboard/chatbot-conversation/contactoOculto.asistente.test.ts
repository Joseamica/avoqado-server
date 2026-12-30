process.env.OPENAI_API_KEY = 'test-api-key-for-unit-tests'

import OpenAI from 'openai'
import { StaffRole } from '@prisma/client'
import { ConversationOrchestratorService } from '@/services/dashboard/chatbot-conversation/conversation-orchestrator.service'
import * as customerDashboardService from '@/services/dashboard/customer.dashboard.service'
import * as creditPackDashboardService from '@/services/dashboard/creditPack.dashboard.service'
import { UserRole } from '@/services/dashboard/table-access-control.service'
import textToSqlService from '@/services/dashboard/text-to-sql-assistant.service'
import { SqlValidationService } from '@/services/dashboard/sql-validation.service'
import { getUserAccess } from '@/services/access/access.service'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/access.service', () => ({ getUserAccess: jest.fn() }))
jest.mock('@/services/dashboard/customer.dashboard.service')
jest.mock('@/services/dashboard/creditPack.dashboard.service')

/** hz:e255fb63:D1: el asistente del panel no contesta con res.json de un cliente, sino con una frase; aquí se fija que tampoco se le escape. */
const conPermisos = (...extra: string[]) =>
  (getUserAccess as jest.Mock).mockResolvedValue({
    role: StaffRole.MANAGER,
    corePermissions: ['customers:read', 'credit-packs:read', ...extra],
  })

const TELEFONO = '5512345678'
const ficha = {
  firstName: TELEFONO,
  lastName: null,
  phone: TELEFONO,
  email: 'ana@correo.mx',
  active: true,
  orders: [],
  loyaltyTransactions: [],
}

describe('El asistente del panel, sin «Ver teléfono y correo del cliente»', () => {
  const asistente = new ConversationOrchestratorService({} as OpenAI, {} as never)
  const preguntar = async (message: string, userRole = UserRole.MANAGER) =>
    (await asistente.process({ message, venueId: 'venue-1', userId: 'user-1', userRole }))?.response
  const buscar = customerDashboardService.getCustomers as jest.Mock

  beforeEach(() => {
    process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
    conPermisos()
    buscar.mockReset().mockResolvedValue({ data: [ficha], meta: { totalCount: 1, pageSize: 5 } })
    ;(customerDashboardService.getCustomerById as jest.Mock).mockResolvedValue(ficha)
    ;(customerDashboardService.getCustomerStats as jest.Mock).mockResolvedValue({
      totalCustomers: 1,
      activeCustomers: 1,
      newCustomersThisMonth: 0,
      vipCustomers: 0,
      averageLifetimeValue: 0,
      averageVisitsPerCustomer: 0,
      topSpenders: [{ name: TELEFONO, totalSpent: 10, totalVisits: 1 }],
    })
    ;(creditPackDashboardService.getCustomerPurchases as jest.Mock).mockResolvedValue({
      total: 1,
      purchases: [{ customer: ficha, itemBalances: [], status: 'ACTIVE' }],
    })
  })
  afterEach(() => delete process.env.CONTACTO_SE_PUEDE_OCULTAR)

  it('busca con la regla exacta y el nombre que es un teléfono sale «Cliente»', async () => {
    const respuesta = await preguntar('detalle del cliente Ana Perez')
    expect(buscar.mock.calls[0][10]).toEqual({ sinContacto: true })
    expect(respuesta).toContain('- Cliente: activo')
    expect(respuesta).not.toContain(TELEFONO)
  })

  it.each(['detalle del cliente cust_123', 'resumen de clientes', 'saldo de creditos del cliente cust_123'])(
    '«%s» no enseña el teléfono guardado como nombre',
    async pregunta => {
      const respuesta = await preguntar(pregunta)
      expect(respuesta).toContain('Cliente')
      expect(respuesta).not.toContain(TELEFONO)
    },
  )

  it('si no se puede leer el permiso, no lo enseña', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValueOnce({ corePermissions: ['customers:read'] }).mockRejectedValue(new Error('sin base'))
    expect(await preguntar('detalle del cliente cust_123')).not.toContain(TELEFONO)
  })

  it('con el permiso, o con la función apagada, todo sigue igual', async () => {
    conPermisos('customers:view-contact')
    expect(await preguntar('detalle del cliente cust_123')).toContain(TELEFONO)
    conPermisos()
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    expect(await preguntar('detalle del cliente cust_123')).toContain(TELEFONO)
    await preguntar('detalle del cliente Ana Perez')
    expect(buscar.mock.calls[0]).toHaveLength(10)
  })
})

describe('Las consultas SQL del asistente', () => {
  // cuid falso: la consulta debe nombrar el negocio.
  const venueId = 'cmtest0000000000000000001'
  const correr = (sql: string, rol = UserRole.ADMIN): Promise<{ result: any }> =>
    (textToSqlService as any).executeSafeQuery(sql, venueId, undefined, rol, 'user-1')
  const DE_CLIENTES = `SELECT "firstName" AS "nombre" FROM "Customer" WHERE "venueId" = '${venueId}'`
  // `Customer.phone` ya se niega a todos los puestos; el teléfono copiado en la venta, no.
  const DE_TELEFONOS = `SELECT "customerName" AS "nombre" FROM "Order" WHERE "venueId" = '${venueId}' AND "customerPhone" LIKE '%1234%'`
  const filas = [{ nombre: '55 1234 5678' }, { nombre: '+525512345678' }, { nombre: 'ana@correo.mx' }, { nombre: 'Ana' }]

  beforeEach(() => {
    process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
    conPermisos()
    jest.spyOn(SqlValidationService, 'validateDryRun').mockResolvedValue({ isValid: true, errors: [], warnings: [] } as never)
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (f: any) =>
      f({ $executeRawUnsafe: jest.fn(), $queryRawUnsafe: jest.fn().mockResolvedValue(filas) }),
    )
  })
  afterEach(() => {
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    jest.restoreAllMocks()
  })

  it.each([UserRole.ADMIN, UserRole.MANAGER])('%s sin el permiso: ningún teléfono ni correo, escrito como sea', async rol => {
    const { result } = await correr(DE_CLIENTES, rol)
    expect(JSON.stringify(result)).not.toMatch(/\d{4}|@/)
    expect(result[3]).toEqual({ nombre: 'Ana' })
  })

  it('sin el permiso no se puede preguntar por el teléfono: adivinarlo sería leerlo', async () => {
    await expect(correr(DE_TELEFONOS)).rejects.toThrow('teléfono')
  })

  it('con el permiso o apagado, igual que siempre', async () => {
    conPermisos('customers:view-contact')
    expect((await correr(DE_TELEFONOS)).result).toEqual(filas)
    conPermisos()
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    expect((await correr(DE_TELEFONOS)).result).toEqual(filas)
  })
})
