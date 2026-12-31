/**
 * hz:39ee10e9:D7 · Lo que una herramienta exige al confirmar tiene que viajar en `confirmationArguments`. `rappi_disconnect` exige el
 * `conexionId` de su vista previa y `refund_order_items` sus `parts`; el catálogo no los copiaba y, con la confirmación tal cual, volvían a
 * pedir la vista previa, sin fin. Se prueba por el catálogo real, porque llamando directo a la herramienta no se ve. `refund_order_items` se
 * prueba igual, pero contra la base: `tests/integration/mcp/ensena/devolucion.integration.test.ts`.
 */
import { registerDeliveryChannelTools } from '../../../src/mcp/tools/deliveryChannels'
import type { McpScope } from '../../../src/mcp/scope'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'

const mockDesconectar = jest.fn()
const mockLink = jest.fn()

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: async () => true }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: () => undefined,
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    deliveryChannelLink: { findFirst: (...a: unknown[]) => mockLink(...a) },
  },
}))
jest.mock('@/services/delivery-channels/providers/rappi/rappi.desconectar', () => ({
  exigirDesconectable: jest.fn(),
  conexionIdDe: (l: { externalLocationId: string }) => `i1:${l.externalLocationId}`,
  contarPedidosEnCurso: async () => new Map([['l1', 0]]),
  desconectarTiendaRappi: (...a: unknown[]) => mockDesconectar(...a),
}))

const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const LINK = { id: 'l1', provider: 'RAPPI', status: 'ACTIVE', externalLocationId: '900', externalAccountId: 'Tacos QA', config: {} }

describe('rappi_disconnect por el catálogo real', () => {
  let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
  beforeEach(async () => {
    jest.clearAllMocks()
    mockLink.mockResolvedValue(LINK)
    mockDesconectar.mockResolvedValue({ link: { ...LINK, status: 'DISABLED' }, yaEstaba: false, forzada: false })
    c = await conectarPorElCatalogo(s => registerDeliveryChannelTools(s, scope), scope)
  })
  afterEach(() => c.close())

  it.each([
    ['normal', {}, undefined],
    ['forzada', { forzar: true }, true],
  ])('🔴 %s: confirmar tal cual lo que devolvió la vista previa desconecta la tienda', async (_n, extra, forzar) => {
    const vista = await c.call('rappi_disconnect', { venueId: 'v1', linkId: 'l1', ...extra })
    expect(vista.confirmationArguments).toEqual({ venueId: 'v1', linkId: 'l1', conexionId: 'i1:900', ...extra })
    expect(mockDesconectar).not.toHaveBeenCalled()

    const r = await c.call('rappi_disconnect', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(r).toMatchObject({ ok: true, estado: 'DISABLED' })
    expect(mockDesconectar).toHaveBeenCalledTimes(1)
    expect(mockDesconectar).toHaveBeenCalledWith(expect.objectContaining({ conexionId: 'i1:900', forzar }))
  })

  it('con el conexionId de otra conexión la firma ya no vale y no se desconecta nada', async () => {
    const vista = await c.call('rappi_disconnect', { venueId: 'v1', linkId: 'l1' })
    const r = await c.call('rappi_disconnect', {
      ...vista.confirmationArguments,
      conexionId: 'i1:901',
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(mockDesconectar).not.toHaveBeenCalled()
  })
})
