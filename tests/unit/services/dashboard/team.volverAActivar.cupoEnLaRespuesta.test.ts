/**
 * hz:4f44541a:D13, parada 4 (founder, 14-dic: «a»): una sola fuente. «Volver a activarlas» contesta, además de quién volvió y por
 * qué no las demás, cómo quedó el cupo justo después de escribir. El panel pinta el aviso de Equipo con esa misma respuesta y
 * no con lo que tenía guardado (Codex c9 #2 y #4: al cerrar la ventana el aviso viejo ofrecía otra vez el botón).
 */
import { StaffRole } from '@prisma/client'
import { reactivateSeatCapSuspended as controlador } from '@/controllers/dashboard/team.dashboard.controller'
import { getVenueSeatStatus, reactivateSeatCapSuspended } from '@/services/dashboard/seatReconciliation.service'

jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  reactivateSeatCapSuspended: jest.fn(),
  getVenueSeatStatus: jest.fn(),
}))
const reactivar = reactivateSeatCapSuspended as jest.MockedFunction<typeof reactivateSeatCapSuspended>
const leerCupo = getVenueSeatStatus as jest.MockedFunction<typeof getVenueSeatStatus>

const VENUE = 'cvenue000000000000000000a'
const RESULTADO = {
  restored: ['csvana000000000000000000a'],
  notRestored: [{ id: 'csvbeto00000000000000000a', reason: 'NO_ROOM' as const }],
  cap: 2,
  remaining: 1,
}
const CUPO = {
  cap: 2,
  active: 2,
  pending: 0,
  current: 2,
  allowed: false,
  exempt: false,
  suspendedByCap: {
    total: 1,
    people: [
      {
        id: 'csvbeto00000000000000000a',
        staffId: 'cstbeto0000000000000000a',
        firstName: 'Beto',
        lastName: 'Gómez',
        role: StaffRole.WAITER,
      },
    ],
  },
}

async function pedir() {
  const json = jest.fn()
  const res = { status: jest.fn().mockReturnValue({ json }) }
  const next = jest.fn()
  await controlador(
    {
      params: { venueId: VENUE },
      body: { staffVenueIds: ['csvana000000000000000000a', 'csvbeto00000000000000000a'] },
      authContext: { userId: 'cstduena00000000000000000' },
      resolvedRole: StaffRole.OWNER,
    } as any,
    res as any,
    next,
  )
  return { status: res.status.mock.calls[0]?.[0], body: json.mock.calls[0]?.[0], next }
}

describe('«Volver a activarlas» contesta cómo quedó el cupo (parada 4, una sola fuente)', () => {
  beforeEach(() => {
    reactivar.mockReset().mockResolvedValue(RESULTADO as any)
    leerCupo.mockReset().mockResolvedValue(CUPO as any)
  })

  it('🔴 la respuesta trae el cupo leído DESPUÉS de escribir', async () => {
    const orden: string[] = []
    reactivar.mockImplementation(async () => (orden.push('escribe'), RESULTADO as any))
    leerCupo.mockImplementation(async () => (orden.push('lee'), CUPO as any))
    const { status, body, next } = await pedir()
    expect(next).not.toHaveBeenCalled()
    expect(status).toBe(200)
    expect(body.data).toEqual({ ...RESULTADO, seatStatus: CUPO })
    expect(orden).toEqual(['escribe', 'lee'])
    expect(leerCupo).toHaveBeenCalledWith(VENUE)
  })

  it('🔴 si la lectura del cupo falla, el resultado sale igual (ya se prendieron): sin seatStatus, nunca un 500', async () => {
    leerCupo.mockRejectedValue(new Error('se cayó la base'))
    const { status, body, next } = await pedir()
    expect(next).not.toHaveBeenCalled()
    expect(status).toBe(200)
    expect(body.data).toEqual(RESULTADO)
  })

  it('🔴 si la lectura del cupo se atasca, la respuesta sale a los 2 s sin ella: un éxito guardado nunca se queda sin contestar (Codex c10 #2)', async () => {
    jest.useFakeTimers()
    try {
      leerCupo.mockReturnValue(new Promise(() => {}))
      const respuesta = pedir()
      await jest.advanceTimersByTimeAsync(2_000)
      const { status, body, next } = await respuesta
      expect(next).not.toHaveBeenCalled()
      expect(status).toBe(200)
      expect(body.data).toEqual(RESULTADO)
    } finally {
      jest.useRealTimers()
    }
  })

  it('si la escritura falla, no lee el cupo y pasa el error como siempre', async () => {
    const error = new Error('sin permiso')
    reactivar.mockRejectedValue(error)
    const { next } = await pedir()
    expect(next).toHaveBeenCalledWith(error)
    expect(leerCupo).not.toHaveBeenCalled()
  })
})
