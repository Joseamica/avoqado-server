import { armarConteos, ventanasDeVersiones, versionDeLaFecha } from '@/services/billing/planOfferVersionsReport.core'

const d = (iso: string) => new Date(iso)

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

  it('armarConteos: suma por versión y calcula cuántos pagan de cada 100', () => {
    const m = armarConteos(
      [2, 1],
      [
        { number: 2, resultado: 'PAGA_PRO', n: 2 },
        { number: 2, resultado: 'PAGA_PREMIUM', n: 1 },
        { number: 2, resultado: 'PRUEBA', n: 4 },
        { number: 2, resultado: 'ALTA', n: 20 },
        { number: 2, resultado: 'RESTO', n: 2 },
        { number: 2, resultado: 'PAUSA', n: 1 },
        { number: 9, resultado: 'PAGA_PRO', n: 50 },
      ],
    )
    expect([...m.keys()]).toEqual([2, 1])
    expect(m.get(2)).toEqual({
      registros: 30,
      enPrueba: 4,
      pagan: { total: 3, pro: 2, premium: 1, porPlan: { PRO: 2, PREMIUM: 1 } },
      enPausa: 1,
      cobroRechazado: 0,
      indeterminadas: 0,
      seQuedaronEnElAlta: 20,
      pagaDeCada100: 10,
    })
    expect(m.get(1)).toEqual({
      registros: 0,
      enPrueba: 0,
      pagan: { total: 0, pro: 0, premium: 0, porPlan: {} },
      enPausa: 0,
      cobroRechazado: 0,
      indeterminadas: 0,
      seQuedaronEnElAlta: 0,
      pagaDeCada100: null,
    })
    expect(m.has(9)).toBe(false)
  })

  it('armarConteos: un cobro rechazado en gracia es un registro, pero no paga ni sube «de cada 100»', () => {
    const m = armarConteos(
      [3],
      [
        { number: 3, resultado: 'PAGA_PRO', n: 1 },
        { number: 3, resultado: 'COBRO_RECHAZADO', n: 2 },
        { number: 3, resultado: 'RESTO', n: 1 },
      ],
    )
    expect(m.get(3)).toEqual({
      registros: 4,
      enPrueba: 0,
      pagan: { total: 1, pro: 1, premium: 0, porPlan: { PRO: 1 } },
      enPausa: 0,
      cobroRechazado: 2,
      indeterminadas: 0,
      seQuedaronEnElAlta: 0,
      pagaDeCada100: 25,
    })
  })

  it('B4 H1: una organización INDETERMINADA es un registro (el total es exacto) pero no paga; «de cada 100» usa el total real', () => {
    const m = armarConteos(
      [4],
      [
        { number: 4, resultado: 'PAGA_PRO', n: 1 },
        { number: 4, resultado: 'INDETERMINADA', n: 3 },
      ],
    )
    expect(m.get(4)).toMatchObject({ registros: 4, indeterminadas: 3, pagan: { total: 1 }, pagaDeCada100: 25 })
  })

  it('P4 (planes libres): un plan v2 pagado cuenta en su plan; Pro y Premium suman el clásico y el v2 del mismo id', () => {
    const m = armarConteos(
      [5],
      [
        { number: 5, resultado: 'PAGA_PLAN:BASICO_2', n: 3 },
        { number: 5, resultado: 'PAGA_PLAN:PRO', n: 1 },
        { number: 5, resultado: 'PAGA_PRO', n: 2 },
        { number: 5, resultado: 'PRUEBA', n: 4 },
      ],
    )
    expect(m.get(5)).toEqual({
      registros: 10,
      enPrueba: 4,
      pagan: { total: 6, pro: 3, premium: 0, porPlan: { BASICO_2: 3, PRO: 3 } },
      enPausa: 0,
      cobroRechazado: 0,
      indeterminadas: 0,
      seQuedaronEnElAlta: 0,
      pagaDeCada100: 60,
    })
  })
})
