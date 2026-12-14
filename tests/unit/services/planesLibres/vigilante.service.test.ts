// D8: la pasada del vigilante de planes libres — el lote, el cursor rotativo y que un negocio que falla no detiene a los demás.
// Lo que hace en cada negocio se prueba contra Postgres en `tests/integration/planesLibres/vigilante.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/seatCap.service', () => ({
  topeDeUsuarios: jest.fn().mockResolvedValue(null),
  getActiveSeatCount: jest.fn(),
  getPendingInvitationCount: jest.fn(),
  lockSeatCap: jest.fn(),
}))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ executeSeatReconciliation: jest.fn() }))

import { getActiveSeatCount, getPendingInvitationCount, topeDeUsuarios } from '@/services/access/seatCap.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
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
  prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', pendingSeatReconciliation: null } as never)
})

describe('pasadaDelVigilante', () => {
  it('sin contratos locales (el interruptor apagado): una lectura, no toca nada', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    expect(await pasadaDelVigilante()).toEqual({ revisados: 0, recortados: 0, fallidos: 0 })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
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
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', pendingSeatReconciliation: null } as never)
    // El recorte de siempre: le pregunta al vigilante bajo los candados (con la tx y el reloj de después) y, si sí toca, apaga a 2.
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (_v: string, o: any) =>
      (await o.noTodavia(prismaMock, new Date(), null)) ? 0 : 2,
    )
  })

  // Codex b1b r16 #3: una demo cuya conversión con prueba quedó a medias no se recorta (el reintento ajusta su equipo).
  it.each(['TRIAL', 'LIVE_DEMO'])('🔴 un negocio en demo (%s) no se recorta', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status, pendingSeatReconciliation: null } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('no cabe y nada se perdió en las últimas 24 h → el recorte de siempre, con la pregunta para bajo los candados', async () => {
    expect(await vigilarNegocio(V)).toBe(true)
    expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
  })

  it('🔴 r6 #5 / r9 #4: la cobertura vence mientras espera los candados → bajo ellos no recorta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'cgrant' } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).toHaveBeenCalled()
  })

  it('🔴 r7 #5: con «Quién se queda» esperando el fin de su plan no recorta (lo hace ese fin, con la selección)', async () => {
    const scheduledFor = new Date(Date.now() + 3 * DIA).toISOString()
    prismaMock.venue.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      pendingSeatReconciliation: { keepStaffVenueIds: ['a'], scheduledFor },
    } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('🔴 r8 #4: una selección cuya fecha ya pasó sin aplicarse → el recorte de siempre (que la aplica y la borra)', async () => {
    const scheduledFor = new Date(Date.now() - 3 * DIA).toISOString()
    prismaMock.venue.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      pendingSeatReconciliation: { keepStaffVenueIds: ['a'], scheduledFor },
    } as never)
    expect(await vigilarNegocio(V)).toBe(true)
    expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
  })

  it('🔴 r5 #6: un Básico acabó hace menos de un día (su renovación aún no llega) → no recorta en esta vuelta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValue({ id: 'cgrant' } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
    const where = (prismaMock.capabilityGrant.findFirst.mock.calls[0][0] as any).where
    expect(where.contract).toEqual({ publication: { definition: { path: ['basicPlan'], equals: true } } })
  })
})
