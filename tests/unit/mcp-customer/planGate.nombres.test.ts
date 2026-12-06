/**
 * Planes libres A7: el texto de «esto no está en tu plan» del MCP nombra el plan como lo llama la oferta vigente, nunca con un nombre
 * escrito a mano (antes `NOMBRE_DEL_PLAN` decía siempre «Pro» y «Premium»).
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

describe('textoDePlanRequerido · el nombre del plan sale de la vigente', () => {
  it('con un Pro renombrado en la vigente, el texto dice ese nombre', async () => {
    mockNombres.mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro Plus', PREMIUM: 'Premium' })
    expect(await textoDePlanRequerido(CODIGO, 'Las promociones')).toContain('que trae el plan Pro Plus')
  })

  it('con los nombres de hoy, el texto queda igual que antes', async () => {
    expect(await textoDePlanRequerido(CODIGO, 'Las promociones')).toBe(
      `Las promociones: el plan actual de este local no incluye esta función (requiere ${CODIGO}, que trae el plan Pro). El dueño puede subir de plan en el dashboard (Configuración → Plan).`,
    )
  })
})
