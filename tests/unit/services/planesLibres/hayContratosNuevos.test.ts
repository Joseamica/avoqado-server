/**
 * D8 (Codex b1b r12–r15, el POS): «¿existe ALGÚN contrato nuevo?» en memoria. Mientras se sabe que no hay ninguno (con el interruptor
 * apagado), `getVenuePlanInfo` hace exactamente las lecturas de develop. Las pruebas van en orden: el estado es del módulo.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { cargarSiHayContratosNuevos, marcarQueHayContratosNuevos, quizasHayContratosNuevos } from '@/services/planesLibres/planQueManda'

const V = 'cvenue000000000000000000a'
const seleccionDelNegocio = () =>
  (prismaMock.venue.findUnique.mock.calls.map(c => c[0]) as Array<{ where: { id: string }; select: Record<string, unknown> }>).find(
    a => a.where?.id === V && 'status' in (a.select ?? {}),
  )!.select

beforeEach(() => {
  prismaMock.venue.findUnique
    .mockReset()
    .mockResolvedValue({ seatCapExempt: false, organization: { seatCapExempt: false }, status: 'ACTIVE' } as never)
  prismaMock.venue.findMany.mockReset().mockResolvedValue([] as never)
})

describe('¿hay contratos nuevos? (memoria del proceso)', () => {
  it('sin cargar todavía → «sí» (el camino seguro: leer), con los subselects', async () => {
    expect(quizasHayContratosNuevos()).toBe(true)
    await getVenuePlanInfo(V)
    expect(seleccionDelNegocio()).toHaveProperty('contratosLocales')
  })

  it('🔴 cargado sin ninguno (interruptor apagado) → «no»: la lectura del negocio es la de develop, ni subselects ni ganador', async () => {
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    await cargarSiHayContratosNuevos()
    expect(quizasHayContratosNuevos()).toBe(false)
    await getVenuePlanInfo(V)
    expect(seleccionDelNegocio()).not.toHaveProperty('contratosLocales')
    expect(seleccionDelNegocio()).not.toHaveProperty('hybridContracts')
    expect(prismaMock.venue.findMany).not.toHaveBeenCalled()
  })

  it('al crear uno se marca «sí» y ya no vuelve a «no» aunque una carga no encuentre nada', async () => {
    marcarQueHayContratosNuevos()
    expect(quizasHayContratosNuevos()).toBe(true)
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    await cargarSiHayContratosNuevos()
    expect(quizasHayContratosNuevos()).toBe(true)
  })
})
