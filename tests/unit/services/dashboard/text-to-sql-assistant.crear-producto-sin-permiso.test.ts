// hz:1d10e3f9:D5 (Codex r6, hallazgo 1): al confirmar «Crear producto» sin `menu:create` (p. ej. «Todos los permisos» con el
// Menú reservado al dueño en la marca blanca), la respuesta negada no devuelve las categorías ni los modificadores del menú.
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-api-key-for-unit-tests'

jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))

import { getUserAccess } from '@/services/access/access.service'
import textToSqlAssistantService from '@/services/dashboard/text-to-sql-assistant.service'

describe('Crear producto del asistente sin permiso de Menú', () => {
  const service = textToSqlAssistantService as unknown as {
    getCreateProductActionOptions: (venueId: string) => Promise<unknown>
    handleCreateProductExecutionAction: (query: unknown, payload: unknown, startTime: number, sessionId: string) => Promise<any>
  }

  it('niega sin devolver categorías ni modificadores', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue({
      userId: 'u1',
      venueId: 'v1',
      organizationId: 'o1',
      role: 'ADMIN',
      corePermissions: ['menu:read'],
      whiteLabelEnabled: true,
      enabledFeatures: [],
      featureAccess: {},
    })
    jest.spyOn(service, 'getCreateProductActionOptions').mockResolvedValue({
      categories: [{ id: 'c1', name: 'Bebidas' }],
      modifierGroups: [{ id: 'm1', name: 'Leche' }],
    })

    const r = await service.handleCreateProductExecutionAction(
      { message: '', venueId: 'v1', userId: 'u1', userRole: 'ADMIN' },
      { name: 'Café', price: 30, sku: 'CAF', categoryId: 'c1' },
      Date.now(),
      's1',
    )

    expect(r.metadata.reasonCode).toBe('create_product_permission_denied')
    expect(r.metadata.action).toBeUndefined()
    expect(JSON.stringify(r)).not.toContain('Bebidas')
    expect(JSON.stringify(r)).not.toContain('Leche')
  })
})
