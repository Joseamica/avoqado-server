/**
 * hz:2c557f40:D2: `noShowGraceMin = 0` APAGA la falta automática (el job sólo toma `> 0`); no la marca al instante. El
 * asistente lo tiene que saber al cambiar el ajuste, y la persona al confirmar la vista previa.
 */
import { z } from 'zod'
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'

jest.mock('@/mcp/planGate', () => ({ planGateMessage: async () => null }))
jest.mock('@/mcp/guard', () => ({ createGuard: () => ({ venueFilter: () => ({}), requirePermission: () => undefined }) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { reservationSettings: { findUnique: async () => ({ noShowGraceMin: 15 }) } },
}))

const shapes = new Map<string, z.ZodRawShape>()
const handlers = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>()

beforeAll(() => {
  registerReservationTools(
    {
      tool: (name: string, _description: string, shape: z.ZodRawShape, handler: never) => {
        shapes.set(name, shape)
        handlers.set(name, handler)
      },
    } as never,
    { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope,
  )
})

it('el campo le dice al asistente que 0 nunca la marca', () => {
  expect(shapes.get('configure_reservations')!.noShowGraceMin.description).toMatch(/0 = never marked automatically/)
})

it('la vista previa de 15 → 0 le dice a la persona qué hace el 0', async () => {
  const { content } = await handlers.get('configure_reservations')!({ venueId: 'v1', noShowGraceMin: 0 })
  const vista = JSON.parse(content[0].text)
  expect(vista.requiresConfirmation).toBe(true)
  expect(vista.message).toContain('• Gracia para «No se presentó» (min; 0 = no se marca automáticamente): 15 → 0')
})
