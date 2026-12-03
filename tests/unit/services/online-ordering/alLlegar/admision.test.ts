// tests/unit/services/online-ordering/alLlegar/admision.test.ts
import { prismaMock } from '@tests/__helpers__/setup'
import { admisionAlLlegar } from '@/services/online-ordering/alLlegar/admision'
import { estadoDeCajas } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import type { AcceptingState, OnlineOrderingConfig } from '@/services/online-ordering/types'

const TZ = 'America/Mexico_City'
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
/** Miércoles 2-dic-2026 22:00 en CDMX (04:00Z del jueves): cerrado; abre mañana 09:00. */
const NOCHE = new Date('2026-12-03T04:00:00.000Z')
/** Miércoles 2-dic-2026 12:00 en CDMX: en horario, cierra a las 21:00. */
const MEDIODIA = new Date('2026-12-02T18:00:00.000Z')
const DIA = 24 * 3_600_000

const config = (o: Partial<OnlineOrderingConfig> = {}): OnlineOrderingConfig => ({
  enabled: true,
  minOrderAmount: 0,
  defaultPrepMinutes: 15,
  acceptsPayAtPickup: true,
  acceptsCardOnline: false,
  manualPause: false,
  pausedUntil: null,
  hours: HORARIO as any,
  requiresAcceptance: false,
  cardOnlineNadie: false,
  prepareOnArrival: true,
  ...o,
})
const estado = (status: AcceptingState['status'], reason: AcceptingState['reason'], c: Partial<OnlineOrderingConfig> = {}, extra = {}) =>
  ({ status, reason, config: config(c), ...extra }) as AcceptingState

/** Una pareja aparato-persona de la señal (§3.9). */
const senal = (o: Record<string, unknown> = {}) => ({
  deviceKey: 'tpv-1',
  ultimaCapazAt: new Date(NOCHE.getTime() - 3_600_000),
  ultimaSinPermisoAt: null,
  ...o,
})
const conCajas = (parejas: unknown[], viejas: Array<{ deviceKey: string; at: Date }> = []) => {
  prismaMock.onlineOrderingCajaSignal.findMany.mockResolvedValue(parejas)
  prismaMock.onlineOrderingCajaSignal.groupBy.mockResolvedValue(
    viejas.map(v => ({ deviceKey: v.deviceKey, _max: { ultimaViejaAt: v.at } })),
  )
}

beforeEach(() => conCajas([senal()]))

describe('admisionAlLlegar — ¿se ofrece? (§3.2)', () => {
  it('de noche, cerrado y con caja capaz: permitido, abre mañana a las 9 y vale hasta las 21 de mañana', async () => {
    const r = await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS'), 'v1', TZ, NOCHE)
    expect(r).toEqual({
      permitido: true,
      abrimos: new Date('2026-12-03T15:00:00.000Z'),
      valeHasta: new Date('2026-12-04T03:00:00.000Z'),
    })
  })

  it('en horario sin caja viva (OFFLINE): permitido con abrimos null y el cierre de hoy', async () => {
    const r = await admisionAlLlegar(estado('OFFLINE', 'NO_DEVICE'), 'v1', TZ, MEDIODIA)
    expect(r).toEqual({ permitido: true, abrimos: null, valeHasta: new Date('2026-12-03T03:00:00.000Z') })
  })

  it.each([
    ['APAGADO', { prepareOnArrival: false }],
    ['NO_NADIE', { requiresAcceptance: true }],
    ['SIN_PAGO_EN_CAJA', { acceptsPayAtPickup: false }],
    ['ESTADO', { enabled: false }],
    ['PAUSA', { manualPause: true }],
    ['PAUSA', { pausedUntil: new Date(NOCHE.getTime() + 15 * 60_000).toISOString() }],
    ['SIN_VENTANA', { hours: null }],
  ])('%s con %j', async (motivo, c) => {
    expect(await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS', c as any), 'v1', TZ, NOCHE)).toEqual({ permitido: false, motivo })
  })

  it('una pausa con hora ya vencida no frena', async () => {
    const c = { pausedUntil: new Date(NOCHE.getTime() - 60_000).toISOString() }
    expect(await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS', c), 'v1', TZ, NOCHE)).toMatchObject({ permitido: true })
  })

  it('la pausa sola (autoPausedAt) frena aunque el estado diga otra cosa', async () => {
    const r = await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS', {}, { autoPausedAt: NOCHE.toISOString() }), 'v1', TZ, NOCHE)
    expect(r).toEqual({ permitido: false, motivo: 'PAUSA' })
  })

  it('para OFRECER, OPEN y TOO_BUSY no cuentan (con una caja viva y en horario todo es como hoy)', async () => {
    expect(await admisionAlLlegar(estado('OPEN', null), 'v1', TZ, MEDIODIA)).toEqual({ permitido: false, motivo: 'ESTADO' })
    expect(await admisionAlLlegar(estado('PAUSED', 'TOO_BUSY'), 'v1', TZ, MEDIODIA)).toEqual({ permitido: false, motivo: 'ESTADO' })
  })

  it('AL CREAR (ya visto) se admite también con OPEN y con PAUSED/TOO_BUSY, nunca con la pausa a mano ni apagada', async () => {
    const alCrear = { alCrear: true }
    expect(await admisionAlLlegar(estado('OPEN', null), 'v1', TZ, MEDIODIA, undefined, alCrear)).toMatchObject({ permitido: true })
    expect(await admisionAlLlegar(estado('PAUSED', 'TOO_BUSY'), 'v1', TZ, MEDIODIA, undefined, alCrear)).toMatchObject({ permitido: true })
    expect(await admisionAlLlegar(estado('PAUSED', 'MANUAL_PAUSE', { manualPause: true }), 'v1', TZ, MEDIODIA, undefined, alCrear)).toEqual(
      {
        permitido: false,
        motivo: 'PAUSA',
      },
    )
    expect(await admisionAlLlegar(estado('DISABLED', 'NOT_ENABLED', { enabled: false }), 'v1', TZ, MEDIODIA, undefined, alCrear)).toEqual({
      permitido: false,
      motivo: 'ESTADO',
    })
  })

  it('sin caja capaz no se ofrece', async () => {
    conCajas([])
    expect(await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS'), 'v1', TZ, NOCHE)).toEqual({
      permitido: false,
      motivo: 'SIN_CAJA_CAPAZ',
    })
  })

  it('lee las cajas con el `db` que recibe (la transacción de crear)', async () => {
    const tx = { onlineOrderingCajaSignal: { findMany: jest.fn().mockResolvedValue([senal()]), groupBy: jest.fn().mockResolvedValue([]) } }
    await admisionAlLlegar(estado('CLOSED', 'OUTSIDE_HOURS'), 'v1', TZ, NOCHE, tx as any)
    expect(tx.onlineOrderingCajaSignal.findMany).toHaveBeenCalled()
    expect(prismaMock.onlineOrderingCajaSignal.findMany).not.toHaveBeenCalled()
  })
})

describe('estadoDeCajas — caja capaz (§3.9, mínimo de la tarea 3)', () => {
  it('pide sólo señales capaces de los últimos 7 días de ESTA sucursal, con tope', async () => {
    await estadoDeCajas('v1', NOCHE)
    expect(prismaMock.onlineOrderingCajaSignal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', ultimaCapazAt: { gte: new Date(NOCHE.getTime() - 7 * DIA) } }, take: 100 }),
    )
  })

  it('capaz y con permiso: hay caja capaz; viejas vacía', async () => {
    expect(await estadoDeCajas('v1', NOCHE)).toEqual({ hayCapaz: true, viejas: [] })
  })

  it('a la misma persona le quitaron el permiso después: no cuenta', async () => {
    conCajas([senal({ ultimaSinPermisoAt: new Date(NOCHE.getTime() - 60_000) })])
    expect((await estadoDeCajas('v1', NOCHE)).hayCapaz).toBe(false)
  })

  it('el permiso volvió después de quitarlo: cuenta', async () => {
    conCajas([senal({ ultimaSinPermisoAt: new Date(NOCHE.getTime() - 2 * 3_600_000) })])
    expect((await estadoDeCajas('v1', NOCHE)).hayCapaz).toBe(true)
  })

  it('el mismo aparato regresó a la app vieja (señal vieja posterior, de cualquier persona): deja de contar', async () => {
    conCajas([senal()], [{ deviceKey: 'tpv-1', at: new Date(NOCHE.getTime() - 60_000) }])
    expect((await estadoDeCajas('v1', NOCHE)).hayCapaz).toBe(false)
  })

  it('una señal vieja anterior a la capaz no la apaga; la de OTRO aparato tampoco', async () => {
    conCajas([senal()], [{ deviceKey: 'tpv-1', at: new Date(NOCHE.getTime() - 5 * 3_600_000) }])
    expect((await estadoDeCajas('v1', NOCHE)).hayCapaz).toBe(true)
    conCajas([senal(), senal({ deviceKey: 'tpv-2' })], [{ deviceKey: 'tpv-1', at: NOCHE }])
    expect((await estadoDeCajas('v1', NOCHE)).hayCapaz).toBe(true)
  })

  it('sin parejas capaces no pregunta por las viejas', async () => {
    conCajas([])
    expect(await estadoDeCajas('v1', NOCHE)).toEqual({ hayCapaz: false, viejas: [] })
    expect(prismaMock.onlineOrderingCajaSignal.groupBy).not.toHaveBeenCalled()
  })
})
