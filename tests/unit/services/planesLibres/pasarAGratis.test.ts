/** hz:e5b93316:D6 · qué le dice «Tu plan» de «Pasar a Gratis y conservar funciones», caso por caso. */
import type { PlanOrigin } from '@/services/dashboard/planState.service'
import { pasarAGratis, type ParaPasarAGratis } from '@/services/planesLibres/pasarAGratis'

const AHORA = new Date('2026-12-24T18:00:00.000Z')
const en = (horas: number) => new Date(AHORA.getTime() + horas * 3_600_000)
const iso = (horas: number) => en(horas).toISOString()
const TRES_DIAS = 72

const origen = (kind: PlanOrigin['kind'], horas: number | null, mas: Partial<PlanOrigin> = {}) =>
  ({
    kind,
    tier: 'PRO',
    subscriptionId: kind === 'COMP' ? null : 'sub_antes',
    currentPeriodEnd: horas === null ? null : iso(horas),
    cancelAt: null,
    ...mas,
  }) as PlanOrigin

/** Un estado de planes nuevos que termina en `fin` horas. */
const estado = (tipo: 'SUSCRIPCION' | 'PRUEBA' | 'CORTESIA' | 'PREPAGO' | 'PRORROGA', fin: number, obligacion: object | null = null) => {
  const plan = {
    fuente: tipo === 'SUSCRIPCION' ? 'HIBRIDO' : 'LOCAL',
    tipo,
    planName: 'Básico',
    finDeCobertura: en(fin),
    finDelContrato: en(fin),
  }
  return {
    manda: plan,
    estado: { alFin: plan, fin: en(fin), accesoHasta: en(fin + TRES_DIAS), obligacion },
  } as unknown as Pick<ParaPasarAGratis, 'manda' | 'estado'>
}
const cobra = (estadoDelCobro: string, fin: number) => ({
  tipo: 'SUSCRIPCION',
  estado: estadoDelCobro,
  seCobraEl: en(fin),
  hasta: en(fin + TRES_DIAS),
  stripeSubscriptionId: 'sub_nueva',
})
const guardada = (estadoDelCobro: string) => ({ tipo: 'APUNTE', estado: estadoDelCobro })
const decide = (mas: Partial<ParaPasarAGratis>) =>
  pasarAGratis({ ahora: AHORA, origin: null, debe: false, estado: null, reemplaza: null, renovacionViva: null, ...mas })

describe('planes nuevos: conservan 3 días', () => {
  it.each([
    ['al corriente', estado('SUSCRIPCION', 240, cobra('AL_DIA', 240)), 'sub_nueva', null, 'CAMBIAR', null, true],
    ['último día y se va a cobrar', estado('SUSCRIPCION', 20, cobra('AL_DIA', 20)), 'sub_nueva', null, 'ESPERAR', 'QUITA_TU_TARJETA', true],
    ['se está cobrando', estado('SUSCRIPCION', -1, cobra('COBRANDO', -1)), 'sub_nueva', null, 'ESPERAR', 'SE_ESTA_COBRANDO', true],
    ['rechazada y viva', estado('SUSCRIPCION', -5, cobra('FALLO', -5)), 'sub_nueva', true, 'ESPERAR', 'QUITA_TU_TARJETA', true],
    ['rechazada y Stripe no contesta', estado('SUSCRIPCION', -5, cobra('FALLO', -5)), null, null, 'ESPERAR', 'QUITA_TU_TARJETA', true],
    ['rechazada y ya cancelada en Stripe', estado('SUSCRIPCION', -5, cobra('FALLO', -5)), null, false, 'ELEGIR', null, false],
    ['baja puesta', estado('SUSCRIPCION', 240), 'sub_nueva', null, 'CAMBIAR', null, false],
    ['baja puesta, último día', estado('SUSCRIPCION', 2), 'sub_nueva', null, 'CAMBIAR', null, false],
    ['baja puesta y otra tarjeta guardada', estado('SUSCRIPCION', 240, guardada('AL_DIA')), 'sub_nueva', null, 'CAMBIAR', null, true],
    ['Stripe ya la canceló, con días pagados', estado('SUSCRIPCION', 240), null, null, 'ESPERAR', 'CUANDO_TERMINE', false],
    ['terminó', estado('SUSCRIPCION', -5), null, null, 'ELEGIR', null, false],
    ['prueba que corre', estado('PRUEBA', 240), null, null, 'ESPERAR', 'CUANDO_TERMINE', false],
    ['prepago que terminó', estado('PREPAGO', -5), null, null, 'ELEGIR', null, false],
    ['prueba con tarjeta guardada', estado('PRUEBA', 240, guardada('AL_DIA')), null, null, 'ESPERAR', 'QUITA_TU_TARJETA', true],
    ['terminó y se cobra la guardada', estado('PRUEBA', -1, guardada('COBRANDO')), null, null, 'ESPERAR', 'QUITA_TU_TARJETA', true],
    ['terminó y el banco rechazó la guardada', estado('PRUEBA', -5, guardada('FALLO')), null, null, 'ELEGIR', null, false],
  ] as const)('%s', (_, est, reemplaza, renovacionViva, como, motivo, seRenueva) => {
    const r = decide({ ...est, reemplaza, renovacionViva })
    expect(r).toMatchObject({ como, motivo, seRenueva, planName: 'Básico', subscriptionId: como === 'CAMBIAR' ? 'sub_nueva' : null })
    expect(r?.eligeHasta).toBe(new Date(Date.parse(r!.termina!) + TRES_DIAS * 3_600_000).toISOString())
  })

  it('una cortesía encima de lo que ya paga: hasta que termine la cortesía, sin prometer 3 días', () => {
    for (const con of [{ reemplaza: 'sub_nueva' }, { origin: origen('CLASSIC', 480) }])
      expect(decide({ ...estado('CORTESIA', 48), ...con })).toMatchObject({
        como: 'ESPERAR',
        motivo: 'CUANDO_TERMINE',
        termina: iso(48),
        eligeHasta: null,
      })
  })
  it('una prórroga no trae 3 días', () =>
    expect(decide(estado('PRORROGA', 48))).toMatchObject({ como: 'ESPERAR', termina: iso(48), eligeHasta: null }))
  it('en Gratis no hay nada que ofrecer', () => {
    expect(decide({})).toBeNull()
    expect(decide({ estado: { alFin: null, fin: null, accesoHasta: null, obligacion: null } })).toBeNull()
  })
})

describe('planes de antes: se apagan a la hora en que terminan', () => {
  it.each([
    ['al corriente', origen('CLASSIC', 240), false, 'CAMBIAR', null, true],
    ['contrato de campaña', origen('CONTRACT', 240), false, 'CAMBIAR', null, true],
    ['baja puesta', origen('CLASSIC', 240, { cancelAt: iso(240) }), false, 'CAMBIAR', null, false],
    ['último día y se va a cobrar', origen('CLASSIC', 20), false, 'ESPERAR', 'SE_VA_A_COBRAR', true],
    ['último día con la baja puesta', origen('CLASSIC', 20, { cancelAt: iso(20) }), false, 'ESPERAR', 'CUANDO_TERMINE', false],
    ['debe un cobro', origen('CLASSIC', 480), true, 'ESPERAR', 'PAGA_PRIMERO', true],
    ['su contrato no se renovó', origen('CONTRACT', -5, { unpaidRenewal: { cancelsWith: [] } }), false, 'ESPERAR', 'PAGA_PRIMERO', true],
    ['Stripe no contestó', origen('CLASSIC', null), false, 'CAMBIAR', null, true],
  ] as const)('%s', (_, origin, debe, como, motivo, seRenueva) =>
    expect(decide({ origin, debe })).toMatchObject({
      como,
      motivo,
      seRenueva,
      planName: null,
      eligeHasta: null,
      termina: origin.currentPeriodEnd,
      subscriptionId: como === 'CAMBIAR' ? 'sub_antes' : null,
    }),
  )
  // Ensayo E-2: en la hora en que Stripe tiene la factura del mes en borrador, su periodo ya dice el mes que viene.
  it('se está cobrando su renovación: espera, y no le dice que pague (todavía no hay factura); con la baja puesta o si debe, lo de siempre', () => {
    const origin = origen('CLASSIC', 720)
    expect(decide({ origin, cobrando: true })).toMatchObject({ como: 'ESPERAR', motivo: 'SE_ESTA_COBRANDO', subscriptionId: null })
    expect(decide({ origin, cobrando: true, debe: true })).toMatchObject({ motivo: 'PAGA_PRIMERO' })
    expect(decide({ origin, cobrando: false })).toMatchObject({ como: 'CAMBIAR' })
  })
  it('dice hasta qué hora puede hacerlo: el último día ya no (un plan nuevo no lo lleva, conserva 3 días)', () => {
    for (const origin of [origen('CLASSIC', 240), origen('CLASSIC', 240, { cancelAt: iso(240) }), origen('CONTRACT', 240)])
      expect(decide({ origin })?.cambiaHasta).toBe(iso(240 - 24))
    expect(decide({ origin: origen('CLASSIC', 240) })?.como).toBe('CAMBIAR')
    for (const sin of [
      { origin: origen('CLASSIC', 20) },
      { origin: origen('CLASSIC', null) },
      estado('SUSCRIPCION', 240, cobra('AL_DIA', 240)),
    ])
      expect(decide(sin)?.cambiaHasta).toBeNull()
  })
  it('cortesía clásica: hasta su día; sin fecha, nada que ofrecer', () => {
    expect(decide({ origin: origen('COMP', 48) })).toMatchObject({ como: 'ESPERAR', motivo: 'CUANDO_TERMINE', termina: iso(48) })
    expect(decide({ origin: origen('COMP', null) })).toBeNull()
  })
  it('el Básico de antes no lo ofrece: sus funciones se compraron aparte y no habría qué marcar', () =>
    expect(decide({ origin: origen('NONE', null) })).toBeNull())
})
