// D8: la pasada del vigilante de planes libres — el lote, el cursor rotativo y que un negocio que falla no detiene a los demás.
// Lo que hace en cada negocio se prueba contra Postgres en `tests/integration/planesLibres/vigilante.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/seatCap.service', () => ({
  topeDeUsuarios: jest.fn().mockResolvedValue(null),
  getActiveSeatCount: jest.fn(),
  getPendingInvitationCount: jest.fn(),
  lockSeatCap: jest.fn(),
}))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ ajustarEquipoEn: jest.fn().mockResolvedValue(2) }))
jest.mock('@/services/stripe.service', () => ({ retrievePlanSubscription: jest.fn(), setSubscriptionCancelAtPeriodEnd: jest.fn() }))

import { getActiveSeatCount, getPendingInvitationCount, lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { ajustarEquipoEn } from '@/services/dashboard/seatReconciliation.service'
import {
  LOTE_DEL_VIGILANTE,
  pasadaDelVigilante,
  reiniciarCursorDelVigilante,
  vigilarNegocio,
} from '@/services/planesLibres/vigilante.service'

const negocios = (n: number, desde = 0) =>
  Array.from({ length: n }, (_, i) => ({ venueId: `cvenue${String(desde + i).padStart(19, '0')}` })) as never

beforeEach(() => {
  reiniciarCursorDelVigilante()
  prismaMock.contratoLocal.findMany.mockResolvedValue([])
})

describe('pasadaDelVigilante', () => {
  it('sin contratos locales (el interruptor apagado): una lectura, no toca nada', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    expect(await pasadaDelVigilante()).toEqual({ revisados: 0, recortados: 0, renovacionesDetenidas: 0, fallidos: 0 })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
  })

  it('un lote lleno deja el cursor en el último; la siguiente pasada sigue desde ahí y, al acabarse, vuelve a empezar', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce(negocios(LOTE_DEL_VIGILANTE)).mockResolvedValueOnce(negocios(3, 100))
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[0][0] as any).take).toBe(LOTE_DEL_VIGILANTE)
    expect((prismaMock.contratoLocal.groupBy.mock.calls[0][0] as any).where.venueId).toBeUndefined()
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[1][0] as any).where.venueId).toEqual({
      gt: `cvenue${String(LOTE_DEL_VIGILANTE - 1).padStart(19, '0')}`,
    })
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce([] as never)
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[2][0] as any).where.venueId).toBeUndefined()
  })

  it('un negocio que falla cuenta como fallido y los demás siguen', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue(negocios(2))
    prismaMock.contratoLocal.findMany.mockRejectedValueOnce(new Error('se cayó')).mockResolvedValueOnce([])
    expect(await pasadaDelVigilante()).toMatchObject({ revisados: 2, fallidos: 1 })
    // El segundo negocio sí se revisó.
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: `cvenue${String(1).padStart(19, '0')}` }) }),
    )
  })
})

describe('vigilarNegocio', () => {
  const DIA = 86_400_000
  const V = 'cvenue0000000000000000001'
  // Una cortesía que perdió su cobertura hace 2 días: ya pasó su espera de 24 h. Sin plan local vigente.
  const vencida = () => ({
    tipo: 'CORTESIA',
    endsAt: new Date(Date.now() - 5 * DIA),
    endedAt: null,
    createdAt: new Date(Date.now() - 40 * DIA),
    updatedAt: new Date(Date.now() - 40 * DIA),
  })
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.contratoLocal.findMany.mockResolvedValue([vencida()] as never)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(2)
    ;(getActiveSeatCount as jest.Mock).mockResolvedValue(4)
    ;(getPendingInvitationCount as jest.Mock).mockResolvedValue(0)
    prismaMock.capabilityGrant.findFirst.mockResolvedValue(null)
  })

  it('no cabe y nada se perdió en las últimas 24 h → recorta bajo los candados (invitaciones → tope) con el tope releído', async () => {
    expect((await vigilarNegocio(V)).recortado).toBe(true)
    expect(lockSeatCap).toHaveBeenCalledWith(prismaMock, [V])
    expect(ajustarEquipoEn).toHaveBeenCalledWith(prismaMock, V, { cap: 2 })
  })

  it('🔴 r6 #5: el Básico vence mientras espera los candados → bajo ellos ve la espera de 24 h y no recorta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'cgrant' } as never)
    expect((await vigilarNegocio(V)).recortado).toBe(false)
    expect(lockSeatCap).toHaveBeenCalled()
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
  })

  it('🔴 r5 #6: un Básico acabó hace menos de un día (su renovación aún no llega) → no recorta en esta vuelta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValue({ id: 'cgrant' } as never)
    expect((await vigilarNegocio(V)).recortado).toBe(false)
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
    const where = (prismaMock.capabilityGrant.findFirst.mock.calls[0][0] as any).where
    expect(where.contract).toEqual({ publication: { definition: { path: ['basicPlan'], equals: true } } })
  })

  it('🔴 r5 #5: si el recorte falla, la renovación se revisa igual en esa vuelta y el error se propaga después', async () => {
    ;(ajustarEquipoEn as jest.Mock).mockRejectedValueOnce(new Error('candado'))
    // Una obligación local vigente: la revisión de la renovación lee las filas clásicas.
    prismaMock.contratoLocal.findMany.mockResolvedValue([{ ...vencida(), endsAt: new Date(Date.now() + 20 * DIA) }] as never)
    ;(getActiveSeatCount as jest.Mock).mockResolvedValue(9)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
    await expect(vigilarNegocio(V)).rejects.toThrow('candado')
    expect(prismaMock.venueFeature.findMany).toHaveBeenCalled()
  })
})
