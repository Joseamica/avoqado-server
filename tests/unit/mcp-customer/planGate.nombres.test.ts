/**
 * El texto de «esto no está en tu plan» del MCP. Con la v1 (o sin versión del editor) nombra el plan con los nombres fijos de siempre
 * (Gratis, Pro, Premium), aunque la v1 editada lo haya renombrado: la respuesta clásica no cambia (Codex código r1 #8). Con una v2
 * vigente nombra el plan como lo llama la vigente (`planGate.planesLibres.test.ts`).
 */
import { CODIGOS_EDITABLES } from '@/services/access/repartoDePlanes'

const mockReparto = jest.fn()
const mockNombres = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartoDeLaVigente: () => mockReparto() }))
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  nombresDeLosPlanes: () => mockNombres(),
  vigenteV2ParaMostrar: async () => null, // A8: con la v1 el reparto de la vigente decide, como hoy
}))

import { textoDePlanRequerido } from '@/mcp/planGate'

const CODIGO = CODIGOS_EDITABLES[0]

beforeEach(() => {
  mockReparto.mockResolvedValue({ FREE: [], PRO: [CODIGO], PREMIUM: [CODIGO] })
  mockNombres.mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' })
})

describe('textoDePlanRequerido · con la v1, los nombres fijos de siempre', () => {
  it('🔴 r1 #8: con un Pro renombrado «Pro Plus» en una v1 editada, el texto sigue diciendo «Pro», byte a byte', async () => {
    mockNombres.mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro Plus', PREMIUM: 'Premium' })
    expect(await textoDePlanRequerido(CODIGO, 'Las promociones')).toBe(
      `Las promociones: el plan actual de este local no incluye esta función (requiere ${CODIGO}, que trae el plan Pro). El dueño puede subir de plan en el dashboard (Configuración → Plan).`,
    )
  })

  it('con los nombres de hoy, el texto queda igual que antes', async () => {
    expect(await textoDePlanRequerido(CODIGO, 'Las promociones')).toBe(
      `Las promociones: el plan actual de este local no incluye esta función (requiere ${CODIGO}, que trae el plan Pro). El dueño puede subir de plan en el dashboard (Configuración → Plan).`,
    )
  })
})
