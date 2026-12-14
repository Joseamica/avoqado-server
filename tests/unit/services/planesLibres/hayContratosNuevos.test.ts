/**
 * D8 (Codex b1b r12–r15, el POS): «¿existe ALGÚN contrato nuevo?» en memoria. Mientras se sabe que no hay ninguno (con el interruptor
 * apagado), `getVenuePlanInfo` hace exactamente las lecturas de develop. Las pruebas van en orden: el estado es del módulo.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import {
  cargarSiHayContratosNuevos,
  marcarQueHayContratosNuevos,
  olvidarContratosNuevos,
  quizasHayContratosNuevos,
} from '@/services/planesLibres/planQueManda'

const V = 'cvenue000000000000000000a'
const seleccionDelNegocio = () =>
  (
    prismaMock.venue.findUnique.mock.calls.map((c: unknown[]) => c[0]) as Array<{ where: { id: string }; select: Record<string, unknown> }>
  ).find(a => a.where?.id === V && 'status' in (a.select ?? {}))!.select

beforeEach(() => {
  prismaMock.venue.findUnique
    .mockReset()
    .mockResolvedValue({ seatCapExempt: false, organization: { seatCapExempt: false }, status: 'ACTIVE' } as never)
  prismaMock.venue.findMany.mockReset().mockResolvedValue([] as never)
})

describe('¿hay contratos nuevos? (memoria del proceso)', () => {
  it('sin servidor (sin carga pedida, en pruebas) → «sí»: la lectura del negocio trae los subselects', async () => {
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

  // Codex b1b r19 #1: con «no» ya no se vuelve a consultar (ni una consulta de más mientras no exista ninguno).
  it('con «no» sabido, pasa el minuto y no vuelve a consultar', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T11:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    try {
      prismaMock.contratoLocal.findFirst.mockClear()
      jest.setSystemTime(new Date('2026-12-14T11:05:00Z'))
      expect(quizasHayContratosNuevos()).toBe(false)
      expect(prismaMock.contratoLocal.findFirst).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  // Codex b1b r16 #2: una carga que falla no deja la memoria en «no se sabe» para siempre: se vuelve a mirar al minuto.
  it('tras una carga fallida se reintenta al pasar un minuto', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    try {
      olvidarContratosNuevos() // recién arrancado
      prismaMock.contratoLocal.findFirst.mockRejectedValueOnce(new Error('la base no contesta'))
      await cargarSiHayContratosNuevos()
      prismaMock.contratoLocal.findFirst.mockClear()
      jest.setSystemTime(new Date('2026-12-14T12:01:01Z'))
      prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
      // Codex b1b r18 #1: mientras no se sabe, el POS lee como develop (no espera la carga) y la carga se vuelve a pedir.
      expect(quizasHayContratosNuevos()).toBe(false)
      await Promise.resolve()
      expect(prismaMock.contratoLocal.findFirst).toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('al crear uno se marca «sí» y ya no vuelve a «no» aunque una carga no encuentre nada', async () => {
    marcarQueHayContratosNuevos()
    expect(quizasHayContratosNuevos()).toBe(true)
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    await cargarSiHayContratosNuevos()
    expect(quizasHayContratosNuevos()).toBe(true)
  })
})
