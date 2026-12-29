/**
 * hz:2790c379:D2 — el dueño cambia la política de cancelación y ya había reservas: cada una conserva la suya completa, salvo que la de hoy
 * le convenga igual o más en todo. Nunca una mezcla de las dos.
 */
import { porcentajeDeDevolucion } from '@/services/dashboard/creditPack.public.service'
import { opcionesAlCancelar } from '@/services/reservation/decisionDelDeposito'
import {
  agregarPoliticaAnterior,
  laVigenteAlReservar,
  leConvieneLaDeHoy,
  politicaConQueReservo,
  type AjustesDeCancelacion,
} from '@/services/reservation/politicaConQueReservo'

const DE_FABRICA: AjustesDeCancelacion = {
  allowCustomerCancel: true,
  minHoursBeforeStart: 2,
  forfeitDeposit: false,
  creditRefundMode: 'TIME_BASED',
  creditFreeRefundHoursBefore: 12,
  creditLateRefundPercent: 0,
  creditNoShowRefund: false,
  allowCustomerReschedule: true,
}
const NUNCA: AjustesDeCancelacion = { ...DE_FABRICA, creditRefundMode: 'NEVER' }
const SIEMPRE: AjustesDeCancelacion = { ...DE_FABRICA, creditRefundMode: 'ALWAYS' }
const t = (iso: string) => new Date(iso)

describe('laVigenteAlReservar', () => {
  const anteriores = [
    { ...DE_FABRICA, hasta: '2026-12-10T18:00:00.000Z' },
    { ...SIEMPRE, hasta: '2026-12-20T18:00:00.000Z' },
  ]
  const reservo = (createdAt: string, politicaDesde?: string) => ({
    createdAt: t(createdAt),
    politicaDesde: politicaDesde ? t(politicaDesde) : null,
  })

  it('sin versiones guardadas, o si reservó después del último cambio, no hay otra que la de hoy', () => {
    expect(laVigenteAlReservar(null, reservo('2026-12-01T00:00:00Z'))).toBeNull()
    expect(laVigenteAlReservar(anteriores, reservo('2026-12-21T00:00:00Z'))).toBeNull()
  })

  it('escoge la que regía cuando reservó', () => {
    expect(laVigenteAlReservar(anteriores, reservo('2026-12-01T00:00:00Z'))).toMatchObject(DE_FABRICA)
    expect(laVigenteAlReservar(anteriores, reservo('2026-12-15T00:00:00Z'))).toMatchObject(SIEMPRE)
  })

  it('si aceptó antes de que existiera su fila (cambió de clase, o pagó y la cita se creó después), cuenta cuándo aceptó', () => {
    expect(laVigenteAlReservar(anteriores, reservo('2026-12-25T00:00:00Z', '2026-12-01T00:00:00Z'))).toMatchObject(DE_FABRICA)
  })
})

describe('leConvieneLaDeHoy', () => {
  const modos: AjustesDeCancelacion['creditRefundMode'][] = ['NEVER', 'ALWAYS', 'TIME_BASED']
  const si = [true, false]
  const variantes = modos.flatMap(creditRefundMode =>
    [0, 12, 48].flatMap(creditFreeRefundHoursBefore =>
      [0, 50].flatMap(creditLateRefundPercent =>
        [null, 0, 24].flatMap(minHoursBeforeStart =>
          si.flatMap(forfeitDeposit =>
            si.map(allowCustomerReschedule => ({
              ...DE_FABRICA,
              creditRefundMode,
              creditFreeRefundHoursBefore,
              creditLateRefundPercent,
              minHoursBeforeStart,
              forfeitDeposit,
              allowCustomerReschedule,
            })),
          ),
        ),
      ),
    ),
  )
  const ahora = t('2026-12-10T12:00:00Z')
  const cita = (horas: number) => ({ startsAt: new Date(ahora.getTime() + horas * 3_600_000), depositProcessorRef: 'pi_1' })
  const HORAS = [1, 12, 23, 24, 60]

  it('🔴 si vale la de hoy, nunca sale perdiendo: ni su clase, ni su depósito, ni cambiar de horario, falten las horas que falten', () => {
    // Lo que da cada política, medido una vez por hora con lo que de verdad decide.
    const da = variantes.map(p =>
      HORAS.map(h => ({
        regresa: porcentajeDeDevolucion(p, cita(h).startsAt, ahora).percent,
        seAnotaTarde: porcentajeDeDevolucion(p, cita(h).startsAt, ahora).tardia,
        sePregunta: opcionesAlCancelar(cita(h), p, ahora).length > 0,
        cambia: p.allowCustomerReschedule && h >= (p.minHoursBeforeStart ?? 0),
      })),
    )
    let deHoy = 0
    variantes.forEach((suya, i) =>
      variantes.forEach((hoy, j) => {
        if (!leConvieneLaDeHoy(suya, hoy)) return
        deHoy += 1
        const pierde = HORAS.some(
          (_, h) =>
            da[j][h].regresa < da[i][h].regresa ||
            // Con un Ilimitado sólo se anota. De «nunca» a «por horas» puede salir la nota: no le quita nada y gana todo lo demás.
            (da[j][h].seAnotaTarde && !da[i][h].seAnotaTarde && suya.creditRefundMode !== 'NEVER') ||
            (da[j][h].sePregunta && !da[i][h].sePregunta) ||
            (da[i][h].cambia && !da[j][h].cambia),
        )
        if (pierde) throw new Error(JSON.stringify({ suya, hoy }))
      }),
    )
    expect(deHoy).toBeGreaterThan(variantes.length)
  })

  it('🔴 si la de hoy mejora una cosa y empeora otra, conserva la suya completa (Codex r1 #3)', () => {
    const suya = { ...DE_FABRICA, minHoursBeforeStart: 24 }
    expect(leConvieneLaDeHoy(suya, { ...suya, minHoursBeforeStart: 2, allowCustomerReschedule: false })).toBe(false)
    expect(leConvieneLaDeHoy(suya, { ...suya, minHoursBeforeStart: 2 })).toBe(true)
  })

  it.each<[string, Partial<AjustesDeCancelacion>, Partial<AjustesDeCancelacion>]>([
    ['cancelar en línea', { allowCustomerCancel: false }, { allowCustomerCancel: true }],
    ['cambiar en línea', { allowCustomerReschedule: false }, { allowCustomerReschedule: true }],
    ['el plazo', { minHoursBeforeStart: 48 }, { minHoursBeforeStart: 2 }],
    ['«sin mínimo» es mejor que 0', { minHoursBeforeStart: 0 }, { minHoursBeforeStart: null }],
    ['el depósito', { forfeitDeposit: true }, { forfeitDeposit: false }],
    ['no llegó', { creditNoShowRefund: false }, { creditNoShowRefund: true }],
    ['la clase: nunca contra por horas', { creditRefundMode: 'NEVER' }, { creditRefundMode: 'TIME_BASED' }],
    ['la clase: por horas contra siempre', { creditRefundMode: 'TIME_BASED' }, { creditRefundMode: 'ALWAYS' }],
    ['la clase: tarde, la mitad', { creditLateRefundPercent: 0 }, { creditLateRefundPercent: 50 }],
  ])('de peor a mejor vale la de hoy; de mejor a peor, la suya: %s', (_caso, peor, mejor) => {
    expect(leConvieneLaDeHoy({ ...DE_FABRICA, ...peor }, { ...DE_FABRICA, ...mejor })).toBe(true)
    expect(leConvieneLaDeHoy({ ...DE_FABRICA, ...mejor }, { ...DE_FABRICA, ...peor })).toBe(false)
  })
})

describe('politicaConQueReservo', () => {
  const reserva = { createdAt: t('2026-12-01T00:00:00Z'), politicaDesde: null }
  const conHoy = (deHoy: AjustesDeCancelacion) =>
    politicaConQueReservo(
      {
        cancellation: { ...deHoy, noShowFeePercent: 50 },
        politicasAnteriores: [{ ...DE_FABRICA, hasta: '2026-12-10T18:00:00.000Z' }],
      } as any,
      reserva,
    )

  it('la suya completa, con lo que no es de cancelar tal como está hoy', () => {
    expect(conHoy(NUNCA)).toEqual({ ...DE_FABRICA, noShowFeePercent: 50 })
  })

  it('si la de hoy le conviene igual o más, la de hoy', () => {
    expect(conHoy(SIEMPRE)).toEqual({ ...SIEMPRE, noShowFeePercent: 50 })
  })
})

describe('agregarPoliticaAnterior', () => {
  const ahora = t('2026-12-10T18:00:00Z')

  it('si nada cambió de valor, no hay nada que guardar', () => {
    expect(agregarPoliticaAnterior(null, DE_FABRICA, { ...DE_FABRICA }, ahora)).toBeUndefined()
  })

  it('guarda cómo estaba y hasta cuándo, sólo lo de cancelar', () => {
    expect(agregarPoliticaAnterior(null, { ...DE_FABRICA, noShowFeePercent: 50 } as AjustesDeCancelacion, NUNCA, ahora)).toEqual([
      { ...DE_FABRICA, hasta: ahora.toISOString() },
    ])
  })

  it('🔴 no olvida ninguna: la que agendó recepción con dos años de anticipación conserva la suya, no la de en medio (Codex r1 del código, #1)', () => {
    const reserva = { createdAt: t('2025-01-10T00:00:00Z'), politicaDesde: null }
    const uno = agregarPoliticaAnterior(null, DE_FABRICA, NUNCA, t('2025-02-01T00:00:00Z'))!
    const dos = agregarPoliticaAnterior(uno, NUNCA, { ...DE_FABRICA, forfeitDeposit: true }, ahora)!
    expect(dos).toHaveLength(2)
    expect(laVigenteAlReservar(dos, reserva)).toMatchObject(DE_FABRICA)
  })
})
