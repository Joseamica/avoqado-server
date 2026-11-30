import {
  contarGrupo,
  resultadoDelRegistro,
  ventanasDeVersiones,
  versionDeLaFecha,
  type DatosDelRegistro,
  type ResultadoDelRegistro,
} from '@/services/billing/planOfferVersionsReport.core'

const d = (iso: string) => new Date(iso)

const datos = (p: Partial<DatosDelRegistro> & { plan?: Partial<DatosDelRegistro['plan']> }): DatosDelRegistro => ({
  plan: { nivel: 'FREE', condicion: null, pagoVencido: false, ...p.plan },
  contratoVivo: p.contratoVivo ?? false,
  eligioAlgunaVez: p.eligioAlgunaVez ?? false,
  ultimaIntencion: p.ultimaIntencion ?? null,
})

describe('planOfferVersionsReport.core', () => {
  it('ventanas: la v1 semilla cuenta los 30 días antes de la v2', () => {
    const v = ventanasDeVersiones(
      [
        { number: 1, publishedAt: d('2026-11-27T10:00:00Z') },
        { number: 2, publishedAt: d('2026-11-30T01:50:18Z') },
      ],
      null,
      d('2026-12-05T00:00:00Z'),
    )
    expect(v[0]).toEqual({ number: 1, desde: d('2026-10-31T01:50:18Z'), hasta: d('2026-11-30T01:50:18Z'), recortada: true })
    expect(v[1]).toEqual({ number: 2, desde: d('2026-11-30T01:50:18Z'), hasta: null, recortada: false })
  })

  it('ventanas: v1 vigente sola = últimos 30 días', () => {
    const v = ventanasDeVersiones([{ number: 1, publishedAt: d('2026-11-27T10:00:00Z') }], null, d('2026-11-29T12:00:00Z'))
    expect(v[0]).toMatchObject({ desde: d('2026-10-30T12:00:00Z'), hasta: null, recortada: true })
  })

  it('ventanas: la más nueva de la página termina en la siguiente', () => {
    const v = ventanasDeVersiones(
      [
        { number: 3, publishedAt: d('2026-12-01T00:00:00Z') },
        { number: 4, publishedAt: d('2026-12-03T00:00:00Z') },
      ],
      { number: 5, publishedAt: d('2026-12-07T00:00:00Z') },
      d('2026-12-10T00:00:00Z'),
    )
    expect(v[0].hasta).toEqual(d('2026-12-03T00:00:00Z'))
    expect(v[1].hasta).toEqual(d('2026-12-07T00:00:00Z'))
  })

  it('versionDeLaFecha', () => {
    const v = ventanasDeVersiones(
      [
        { number: 1, publishedAt: d('2026-11-27T10:00:00Z') },
        { number: 2, publishedAt: d('2026-11-30T01:50:18Z') },
      ],
      null,
      d('2026-12-05T00:00:00Z'),
    )
    expect(versionDeLaFecha(v, d('2026-11-30T01:50:17Z'))).toBe(1)
    expect(versionDeLaFecha(v, d('2026-11-30T01:50:18Z'))).toBe(2)
    expect(versionDeLaFecha(v, d('2026-10-01T00:00:00Z'))).toBeNull()
  })

  it('pagando con plan pagado o campaña', () => {
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'PAGADO' } }))).toEqual({
      resultado: 'PAGANDO',
      nivel: 'PRO',
      pidioCancelar: false,
    })
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'CAMPANA' } })).resultado).toBe('PAGANDO')
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PREMIUM', condicion: null } }))).toMatchObject({
      resultado: 'PAGANDO',
      nivel: 'PREMIUM',
    })
  })

  it('campaña o Básico con nivel Gratis es pagando', () => {
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'FREE' }, contratoVivo: true }))).toMatchObject({
      resultado: 'PAGANDO',
      nivel: null,
    })
  })

  it('cobro rechazado', () => {
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'PAGADO', pagoVencido: true } })).resultado).toBe(
      'COBRO_RECHAZADO',
    )
  })

  it('en prueba', () => {
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'PRUEBA_SIN_TARJETA' } })).resultado).toBe('EN_PRUEBA')
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'PRUEBA_CON_TARJETA' } })).resultado).toBe('EN_PRUEBA')
    expect(
      resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'PRUEBA_CON_TARJETA' }, ultimaIntencion: 'CANCELAR' })).pidioCancelar,
    ).toBe(true)
  })

  it('dejó el plan: lo canceló él / se le acabó la prueba / reactivó y luego se fue', () => {
    expect(resultadoDelRegistro(datos({ eligioAlgunaVez: true, ultimaIntencion: 'CANCELAR' }))).toMatchObject({
      resultado: 'DEJO_EL_PLAN',
      pidioCancelar: true,
    })
    expect(resultadoDelRegistro(datos({ eligioAlgunaVez: true }))).toMatchObject({ resultado: 'DEJO_EL_PLAN', pidioCancelar: false })
    expect(resultadoDelRegistro(datos({ eligioAlgunaVez: true, ultimaIntencion: 'REACTIVAR' }))).toMatchObject({
      resultado: 'DEJO_EL_PLAN',
      pidioCancelar: false,
    })
  })

  it('nunca eligió', () => {
    expect(resultadoDelRegistro(datos({})).resultado).toBe('NUNCA_ELIGIO')
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'FREE', condicion: 'DE_ANTES' } })).resultado).toBe('NUNCA_ELIGIO')
  })

  it('cortesía aparte', () => {
    expect(resultadoDelRegistro(datos({ plan: { nivel: 'PRO', condicion: 'CORTESIA' } })).resultado).toBe('CORTESIA')
  })

  it('contarGrupo', () => {
    const r = (resultado: ResultadoDelRegistro['resultado'], nivel: ResultadoDelRegistro['nivel'] = null, pidioCancelar = false) => ({
      resultado,
      nivel,
      pidioCancelar,
    })
    const c = contarGrupo([
      r('PAGANDO', 'PRO'),
      r('PAGANDO', 'PRO'),
      r('PAGANDO', 'PREMIUM'),
      r('COBRO_RECHAZADO', 'PRO'),
      r('EN_PRUEBA', 'PRO', true),
      r('EN_PRUEBA', 'PRO'),
      r('DEJO_EL_PLAN', null, true),
      r('DEJO_EL_PLAN'),
      r('CORTESIA', 'PRO'),
      r('NUNCA_ELIGIO'),
    ])
    expect(c).toEqual({
      registros: 10,
      eligieron: 9,
      enPrueba: { total: 2, pidieronCancelar: 1 },
      pagando: { total: 3, pro: 2, premium: 1, cobroRechazado: 1 },
      dejaron: { total: 2, loCancelaron: 1, seLesAcaboLaPrueba: 1 },
      cortesia: 1,
      pagaDeCada100: 30,
    })
    expect(contarGrupo([]).pagaDeCada100).toBeNull()
  })
})
