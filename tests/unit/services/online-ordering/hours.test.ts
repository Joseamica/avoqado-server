import {
  closesAt,
  instanteDeHoraDePared,
  isValidOrderingHours,
  isWithinHours,
  proximaApertura,
  ventanaAlLlegar,
} from '@/services/online-ordering/hours'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'

const TZ = 'America/Mexico_City' // UTC-6 todo el año desde 2022
const day = (enabled: boolean, ranges: Array<[string, string]>) => ({
  enabled,
  ranges: ranges.map(([open, close]) => ({ open, close })),
})
const closed = day(false, [])
const week = (overrides: Partial<HorarioSemanal> = {}): HorarioSemanal => ({
  monday: day(true, [['09:00', '18:00']]),
  tuesday: day(true, [['09:00', '18:00']]),
  wednesday: day(true, [['09:00', '18:00']]),
  thursday: day(true, [['09:00', '18:00']]),
  friday: day(true, [['09:00', '18:00']]),
  saturday: closed,
  sunday: closed,
  ...overrides,
})

describe('isWithinHours', () => {
  it('sin horario configurado no restringe', () => {
    expect(isWithinHours(null, new Date('2026-10-14T20:00:00Z'), TZ)).toBe(true)
    expect(isWithinHours(undefined, new Date('2026-10-14T20:00:00Z'), TZ)).toBe(true)
  })

  it('dentro y fuera de la franja del día, en la zona del venue (no la del servidor)', () => {
    // miércoles 14-oct-2026 12:30 en CDMX = 18:30Z
    expect(isWithinHours(week(), new Date('2026-10-14T18:30:00Z'), TZ)).toBe(true)
    // miércoles 20:00 en CDMX = jueves 02:00Z
    expect(isWithinHours(week(), new Date('2026-10-15T02:00:00Z'), TZ)).toBe(false)
  })

  it('un día cerrado no deja pasar', () => {
    // sábado 17-oct-2026 12:00 CDMX = 18:00Z
    expect(isWithinHours(week(), new Date('2026-10-17T18:00:00Z'), TZ)).toBe(false)
  })

  it('el cierre es exclusivo y la apertura inclusiva', () => {
    expect(isWithinHours(week(), new Date('2026-10-14T15:00:00Z'), TZ)).toBe(true) // 09:00
    expect(isWithinHours(week(), new Date('2026-10-15T00:00:00Z'), TZ)).toBe(false) // 18:00
  })

  it('una franja que cruza la medianoche cubre la madrugada del día siguiente', () => {
    const bar = week({ friday: day(true, [['20:00', '02:00']]), saturday: closed })
    // viernes 16-oct 23:00 CDMX = sábado 05:00Z
    expect(isWithinHours(bar, new Date('2026-10-17T05:00:00Z'), TZ)).toBe(true)
    // sábado 17-oct 01:00 CDMX = 07:00Z (todavía es la franja del viernes)
    expect(isWithinHours(bar, new Date('2026-10-17T07:00:00Z'), TZ)).toBe(true)
    // sábado 17-oct 03:00 CDMX = 09:00Z
    expect(isWithinHours(bar, new Date('2026-10-17T09:00:00Z'), TZ)).toBe(false)
  })

  // T3: la vuelta de la semana (domingo es el índice 0: el «ayer» del domingo es el sábado, el del lunes es el domingo).
  it('vuelta de semana: la franja nocturna del DOMINGO cubre la madrugada del LUNES', () => {
    const domingoNoche = week({ sunday: day(true, [['20:00', '02:00']]), monday: closed })
    // lunes 19-oct-2026 01:00 CDMX = 07:00Z
    expect(isWithinHours(domingoNoche, new Date('2026-10-19T07:00:00Z'), TZ)).toBe(true)
    // lunes 19-oct 02:00 CDMX = 08:00Z: el cierre es exclusivo
    expect(isWithinHours(domingoNoche, new Date('2026-10-19T08:00:00Z'), TZ)).toBe(false)
  })

  it('vuelta de semana: la franja nocturna del SÁBADO cubre la madrugada del DOMINGO', () => {
    const sabadoNoche = week({ saturday: day(true, [['22:00', '03:00']]), sunday: closed })
    // domingo 18-oct-2026 02:30 CDMX = 08:30Z
    expect(isWithinHours(sabadoNoche, new Date('2026-10-18T08:30:00Z'), TZ)).toBe(true)
    // domingo 18-oct 04:00 CDMX = 10:00Z
    expect(isWithinHours(sabadoNoche, new Date('2026-10-18T10:00:00Z'), TZ)).toBe(false)
  })

  it('la franja nocturna de AYER no cuenta si ayer está apagado (`enabled: false`), aunque traiga la franja', () => {
    const viernesApagado = week({ friday: { enabled: false, ranges: [{ open: '20:00', close: '02:00' }] }, saturday: closed })
    // sábado 17-oct 01:00 CDMX = 07:00Z
    expect(isWithinHours(viernesApagado, new Date('2026-10-17T07:00:00Z'), TZ)).toBe(false)
    const sabadoApagado = week({ saturday: { enabled: false, ranges: [{ open: '22:00', close: '03:00' }] }, sunday: closed })
    // domingo 18-oct 02:30 CDMX = 08:30Z (la vuelta de semana, también apagada)
    expect(isWithinHours(sabadoApagado, new Date('2026-10-18T08:30:00Z'), TZ)).toBe(false)
  })

  it('la franja nocturna de HOY no abre la madrugada de hoy: antes de su apertura sigue cerrado', () => {
    const viernes = week({ friday: day(true, [['20:00', '02:00']]), thursday: closed })
    // viernes 16-oct 01:00 CDMX = 07:00Z: la franja del viernes empieza a las 20:00 y el jueves está cerrado
    expect(isWithinHours(viernes, new Date('2026-10-16T07:00:00Z'), TZ)).toBe(false)
  })
})

describe('isValidOrderingHours (H5: la ÚNICA validación del horario de pedidos)', () => {
  it('acepta un horario nocturno que cruza la medianoche (22:00–02:00) y días cerrados sin franjas', () => {
    expect(isValidOrderingHours(week({ friday: day(true, [['22:00', '02:00']]) }))).toBe(true)
  })

  it('acepta exactamente 4 franjas en un día, los límites 00:00 y 23:59, y un día apagado que conserva sus franjas', () => {
    const cuatro = Array.from({ length: 4 }, (): [string, string] => ['09:00', '10:00'])
    expect(isValidOrderingHours(week({ monday: day(true, cuatro) }))).toBe(true)
    expect(isValidOrderingHours(week({ monday: day(true, [['00:00', '23:59']]) }))).toBe(true)
    expect(isValidOrderingHours(week({ monday: day(false, [['09:00', '18:00']]) }))).toBe(true)
  })

  // T3: caso por caso, cada uno solo, para que una regla que se rompa se vea por su nombre.
  const cinco = Array.from({ length: 5 }, (): [string, string] => ['09:00', '10:00'])
  const sinDomingo = (): Record<string, unknown> => {
    const semana: Record<string, unknown> = { ...week() }
    delete semana.sunday
    return semana
  }
  it.each<[string, unknown]>([
    ['una hora imposible (25:00)', week({ monday: day(true, [['25:00', '30:00']]) })],
    ['minutos imposibles (09:60)', week({ monday: day(true, [['09:60', '18:00']]) })],
    ['24:00 (el máximo es 23:59)', week({ monday: day(true, [['09:00', '24:00']]) })],
    ['una hora de un dígito (9:00)', week({ monday: day(true, [['9:00', '18:00']]) })],
    ['un día abierto sin franjas', week({ monday: day(true, []) })],
    ['una franja de largo cero', week({ monday: day(true, [['10:00', '10:00']]) })],
    ['más de 4 franjas en un día', week({ monday: day(true, cinco) })],
    ['un día faltante (sin domingo)', sinDomingo()],
    ['`enabled` que no es booleano', { ...week(), monday: { enabled: 'true', ranges: [{ open: '09:00', close: '18:00' }] } }],
    ['`ranges` que no es lista', { ...week(), monday: { enabled: true, ranges: { open: '09:00', close: '18:00' } } }],
    ['una franja nula', { ...week(), monday: { enabled: true, ranges: [null] } }],
    ['una apertura que no es texto', { ...week(), monday: { enabled: true, ranges: [{ open: 900, close: '18:00' }] } }],
    ['un cierre faltante', { ...week(), monday: { enabled: true, ranges: [{ open: '09:00' }] } }],
    ['un día nulo', { ...week(), monday: null }],
    ['null', null],
    ['un texto', 'lunes a viernes'],
  ])('rechaza %s', (_caso, horario) => {
    expect(isValidOrderingHours(horario)).toBe(false)
  })
})

describe('closesAt', () => {
  const iso = (d: Date | null) => d?.toISOString()
  // 2026-10-13 es martes, 14 miércoles. CDMX = UTC-6, Tijuana (oct, PDT) = UTC-7.
  it('martes 10:00 con franja 09–21 ⇒ martes 21:00 local', () => {
    const h = week({ tuesday: day(true, [['09:00', '21:00']]) })
    expect(iso(closesAt(h, new Date('2026-10-13T16:00:00Z'), TZ))).toBe('2026-10-14T03:00:00.000Z')
  })
  it('martes 23:30 con franja 20:00–02:00 ⇒ miércoles 02:00', () => {
    const h = week({ tuesday: day(true, [['20:00', '02:00']]) })
    expect(iso(closesAt(h, new Date('2026-10-14T05:30:00Z'), TZ))).toBe('2026-10-14T08:00:00.000Z')
  })
  it('miércoles 01:00 con la franja del martes 20:00–02:00 ⇒ miércoles 02:00', () => {
    const h = week({ tuesday: day(true, [['20:00', '02:00']]), wednesday: closed })
    expect(iso(closesAt(h, new Date('2026-10-14T07:00:00Z'), TZ))).toBe('2026-10-14T08:00:00.000Z')
  })
  it('dos franjas 09–13 y 17–21, a las 12:00 ⇒ 13:00', () => {
    const h = week({
      tuesday: day(true, [
        ['09:00', '13:00'],
        ['17:00', '21:00'],
      ]),
    })
    expect(iso(closesAt(h, new Date('2026-10-13T18:00:00Z'), TZ))).toBe('2026-10-13T19:00:00.000Z')
  })
  it('fuera de horario ⇒ null', () => {
    expect(closesAt(week(), new Date('2026-10-14T02:00:00Z'), TZ)).toBeNull()
  })
  it('sin horario ⇒ null', () => {
    expect(closesAt(null, new Date('2026-10-13T16:00:00Z'), TZ)).toBeNull()
    expect(closesAt(undefined, new Date('2026-10-13T16:00:00Z'), TZ)).toBeNull()
  })
  it('America/Tijuana: franja 09–21 a las 10:00 locales ⇒ 21:00 locales', () => {
    const h = week({ tuesday: day(true, [['09:00', '21:00']]) })
    expect(iso(closesAt(h, new Date('2026-10-13T17:00:00Z'), 'America/Tijuana'))).toBe('2026-10-14T04:00:00.000Z')
  })
  it('R32: 09–13 + 13–17 a las 12:00 ⇒ 17:00', () => {
    const h = week({
      tuesday: day(true, [
        ['09:00', '13:00'],
        ['13:00', '17:00'],
      ]),
    })
    expect(iso(closesAt(h, new Date('2026-10-13T18:00:00Z'), TZ))).toBe('2026-10-13T23:00:00.000Z')
  })
  it('R32: martes 20:00–24:00 + miércoles 00:00–02:00, martes 23:00 ⇒ miércoles 02:00', () => {
    // el formato no tiene «24:00»: el cierre «00:00» (menor que la apertura) es la medianoche
    const h = week({ tuesday: day(true, [['20:00', '00:00']]), wednesday: day(true, [['00:00', '02:00']]) })
    expect(iso(closesAt(h, new Date('2026-10-14T05:00:00Z'), TZ))).toBe('2026-10-14T08:00:00.000Z')
  })

  describe('R45: el cierre nunca queda en o antes de «ahora» con el negocio abierto (cambio de horario)', () => {
    // Tijuana, domingo 1-nov-2026: a las 02:00 PDT el reloj regresa a 01:00 PST; de 01:00 a 01:59 pasa dos veces.
    const TIJ = 'America/Tijuana'
    const madrugada = week({ sunday: day(true, [['00:00', '01:45']]) })

    it('en la SEGUNDA aparición de las 01:15 (09:15Z) cierra en la segunda de las 01:45 (09:45Z), no en la primera (08:45Z)', () => {
      const now = new Date('2026-11-01T09:15:00Z')
      expect(isWithinHours(madrugada, now, TIJ)).toBe(true)
      expect(iso(closesAt(madrugada, now, TIJ))).toBe('2026-11-01T09:45:00.000Z')
    })

    it('en la PRIMERA aparición de las 01:15 (08:15Z) sigue siendo la primera de las 01:45 (08:45Z)', () => {
      expect(iso(closesAt(madrugada, new Date('2026-11-01T08:15:00Z'), TIJ))).toBe('2026-11-01T08:45:00.000Z')
    })

    it('si la hora de cierre no existe ese día (el reloj salta de 02:00 a 03:00) y no hay cierre futuro, null: el folio usa sus 30 min', () => {
      // Domingo 8-mar-2026: a las 02:00 PST salta a 03:00 PDT; «02:30» no existe. A las 01:50 PST (09:50Z) sigue abierto.
      const marzo = week({ sunday: day(true, [['01:00', '02:30']]) })
      const now = new Date('2026-03-08T09:50:00Z')
      expect(isWithinHours(marzo, now, TIJ)).toBe(true)
      const cierre = closesAt(marzo, now, TIJ)
      expect(cierre === null || cierre.getTime() > now.getTime()).toBe(true)
      expect(cierre).toBeNull()
    })
  })
})

describe('instanteDeHoraDePared (hora de pared → instante, con la hora repetida)', () => {
  // Tijuana, domingo 1-nov-2026: a las 02:00 PDT el reloj regresa a 01:00 PST; 01:30 pasa dos veces (08:30Z y 09:30Z).
  const TIJ = 'America/Tijuana'
  const wall = '2026-11-01T01:30:00'

  it('antes de la primera aparición da la primera (08:30Z)', () => {
    expect(instanteDeHoraDePared(wall, TIJ, new Date('2026-11-01T07:00:00Z'))?.toISOString()).toBe('2026-11-01T08:30:00.000Z')
  })

  it('entre las dos apariciones da la segunda (09:30Z)', () => {
    expect(instanteDeHoraDePared(wall, TIJ, new Date('2026-11-01T08:45:00Z'))?.toISOString()).toBe('2026-11-01T09:30:00.000Z')
    expect(instanteDeHoraDePared(wall, TIJ, new Date('2026-11-01T09:15:00Z'))?.toISOString()).toBe('2026-11-01T09:30:00.000Z')
  })

  it('después de la segunda (o justo en ella) ya no hay instante: null', () => {
    expect(instanteDeHoraDePared(wall, TIJ, new Date('2026-11-01T09:30:00Z'))).toBeNull()
    expect(instanteDeHoraDePared(wall, TIJ, new Date('2026-11-01T10:00:00Z'))).toBeNull()
  })

  it('un día sin repetición: la hora de pared de mañana en la zona del venue', () => {
    expect(instanteDeHoraDePared('2026-10-15T11:00:00', TZ, new Date('2026-10-14T16:00:00Z'))?.toISOString()).toBe(
      '2026-10-15T17:00:00.000Z',
    )
  })
})

describe('proximaApertura (shake al salir: cuándo vuelve a abrir la barra)', () => {
  const partido = day(true, [
    ['17:00', '21:00'],
    ['07:00', '13:00'],
  ])
  const martes = (hora: string) => new Date(`2026-12-22T${hora}:00-06:00`)
  const nunca = { monday: closed, tuesday: closed, wednesday: closed, thursday: closed, friday: closed, saturday: closed, sunday: closed }

  it('la siguiente de hoy; si ya no abre hoy, la primera del siguiente día abierto', () => {
    const hours = { ...nunca, tuesday: partido, friday: partido }
    expect(proximaApertura(hours, martes('05:00'), TZ)).toEqual(martes('07:00'))
    expect(proximaApertura(hours, martes('14:00'), TZ)).toEqual(martes('17:00'))
    expect(proximaApertura(hours, martes('21:30'), TZ)).toEqual(new Date('2026-12-25T07:00:00-06:00'))
  })

  it('sólo abre los martes y hoy ya cerró: el próximo martes; no abre nunca: null', () => {
    expect(proximaApertura({ ...nunca, tuesday: partido }, martes('21:30'), TZ)).toEqual(new Date('2026-12-29T07:00:00-06:00'))
    expect(proximaApertura(nunca, martes('21:30'), TZ)).toBeNull()
  })

  it('franja de madrugada (20:00–02:00): en cuanto cierra, la de esa noche', () => {
    const noche = day(true, [['20:00', '02:00']])
    expect(proximaApertura({ ...nunca, monday: noche, tuesday: noche }, martes('02:00'), TZ)).toEqual(martes('20:00'))
  })

  it('el reloj se adelanta: se salta la apertura de las 02:30, que ese día no existe', () => {
    // Tijuana, domingo 8-mar-2026: a las 02:00 PST salta a 03:00 PDT. A la 01:00 PST todavía no abre.
    const abre = (...domingo: Array<[string, string]>) =>
      proximaApertura(
        { ...nunca, sunday: day(true, domingo), monday: day(true, [['02:30', '05:00']]) },
        new Date('2026-03-08T01:00:00-08:00'),
        'America/Tijuana',
      )
    expect(abre(['02:30', '05:00'], ['12:00', '18:00'])).toEqual(new Date('2026-03-08T12:00:00-07:00'))
    expect(abre(['02:30', '05:00'])).toEqual(new Date('2026-03-09T02:30:00-07:00'))
  })
})

describe('ventanaAlLlegar (pedir sin caja prendida: hasta cuándo vale y cuándo abrimos)', () => {
  // CDMX es UTC-6 todo el año: «-06:00» deja las horas locales a la vista. 2026-10-13 es martes, 14 miércoles, 17 sábado.
  const local = (iso: string) => new Date(`${iso}:00-06:00`)
  const v = (r: ReturnType<typeof ventanaAlLlegar>) =>
    r && { abrimos: r.abrimos?.toISOString() ?? null, valeHasta: r.valeHasta.toISOString() }
  const diaTienda = (open: string, close: string) => day(true, [[open, close]])
  // mié 09:00–18:30, resto 11:00–18:30, dom 10:30–17:30
  const tienda = (overrides: Partial<HorarioSemanal> = {}): HorarioSemanal => ({
    monday: diaTienda('11:00', '18:30'),
    tuesday: diaTienda('11:00', '18:30'),
    wednesday: diaTienda('09:00', '18:30'),
    thursday: diaTienda('11:00', '18:30'),
    friday: diaTienda('11:00', '18:30'),
    saturday: diaTienda('11:00', '18:30'),
    sunday: diaTienda('10:30', '17:30'),
    ...overrides,
  })
  const MIE_18_30_Z = '2026-10-15T00:30:00.000Z'
  const JUE_11_Z = '2026-10-15T17:00:00.000Z'
  const JUE_18_30_Z = '2026-10-16T00:30:00.000Z'

  it('sin horario: null', () => {
    expect(ventanaAlLlegar(null, local('2026-10-14T10:20'), TZ)).toBeNull()
    expect(ventanaAlLlegar(undefined, local('2026-10-14T10:20'), TZ)).toBeNull()
  })

  it('en horario y con ≥ 60 min en la ventana final: abrimos = null y vale hasta el cierre de hoy', () => {
    expect(v(ventanaAlLlegar(tienda(), local('2026-10-14T10:20'), TZ))).toEqual({ abrimos: null, valeHasta: MIE_18_30_Z })
  })

  it('en horario pero con < 60 min: la siguiente apertura y el cierre de su día', () => {
    expect(v(ventanaAlLlegar(tienda(), local('2026-10-14T17:45'), TZ))).toEqual({ abrimos: JUE_11_Z, valeHasta: JUE_18_30_Z })
  })

  it('cerrado de noche: abre mañana; cerrado de madrugada: abre hoy', () => {
    expect(v(ventanaAlLlegar(tienda(), local('2026-10-14T22:00'), TZ))).toEqual({ abrimos: JUE_11_Z, valeHasta: JUE_18_30_Z })
    expect(v(ventanaAlLlegar(tienda(), local('2026-10-14T07:00'), TZ))).toEqual({
      abrimos: '2026-10-14T15:00:00.000Z',
      valeHasta: MIE_18_30_Z,
    })
  })

  describe('dos ventanas en el día (martes 13–16 y 19–23)', () => {
    const h = tienda({
      tuesday: day(true, [
        ['13:00', '16:00'],
        ['19:00', '23:00'],
      ]),
    })
    const MAR_23_Z = '2026-10-14T05:00:00.000Z'

    it('entre las dos: abre en la segunda y vale hasta el cierre del día', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-13T17:00'), TZ))).toEqual({ abrimos: '2026-10-14T01:00:00.000Z', valeHasta: MAR_23_Z })
    })

    it('dentro de la primera: lo que se mide es la ventana final, que aún no abre', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-13T14:00'), TZ))).toEqual({ abrimos: null, valeHasta: MAR_23_Z })
    })

    it('el mínimo de 60 min se mide sobre la ventana final: 22:00 aún cuenta (60 justos), 22:01 ya no', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-13T22:00'), TZ))).toEqual({ abrimos: null, valeHasta: MAR_23_Z })
      expect(v(ventanaAlLlegar(h, local('2026-10-13T22:01'), TZ))).toEqual({ abrimos: '2026-10-14T15:00:00.000Z', valeHasta: MIE_18_30_Z })
    })
  })

  describe('franja que pasa de medianoche (vie 20:00–02:00 y sáb 02:00–12:00)', () => {
    // El día de servicio de la franja nocturna es el viernes (el día en que abre); el sábado 02:00 abre otro día.
    const h = tienda({ friday: diaTienda('20:00', '02:00'), saturday: diaTienda('02:00', '12:00') })

    it('viernes 21:00 y sábado 00:30: vale hasta que cierra la franja (sáb 02:00)', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-16T21:00'), TZ))).toEqual({ abrimos: null, valeHasta: '2026-10-17T08:00:00.000Z' })
      expect(v(ventanaAlLlegar(h, local('2026-10-17T00:30'), TZ))).toEqual({ abrimos: null, valeHasta: '2026-10-17T08:00:00.000Z' })
    })

    it('sábado 01:30: a la ventana final del viernes le quedan 30 min → la siguiente apertura (sáb 02:00) y el cierre de su día', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-17T01:30'), TZ))).toEqual({
        abrimos: '2026-10-17T08:00:00.000Z',
        valeHasta: '2026-10-17T18:00:00.000Z',
      })
    })

    it('sábado 03:00: ya está en la ventana del sábado', () => {
      expect(v(ventanaAlLlegar(h, local('2026-10-17T03:00'), TZ))).toEqual({ abrimos: null, valeHasta: '2026-10-17T18:00:00.000Z' })
    })
  })

  it('franjas pegadas (09–13 + 13–13:30) son una sola ventana (R32): se miden juntas, no la última sola', () => {
    const h = tienda({
      wednesday: day(true, [
        ['09:00', '13:00'],
        ['13:00', '13:30'],
      ]),
    })
    // 12:30: la ventana junta llega a las 13:30 y le quedan 60 min; la última franja sola (13:00–13:30) sólo tendría 30
    expect(v(ventanaAlLlegar(h, local('2026-10-14T12:30'), TZ))).toEqual({ abrimos: null, valeHasta: '2026-10-14T19:30:00.000Z' })
  })

  it('franjas de días distintos que se solapan: si la del día anterior ya no alcanza, vale la de hoy donde también está abierto', () => {
    // vie 20:00–02:00 y sáb 00:00–23:59; sáb 01:30: al viernes le quedan 30 min, pero el sábado ya abrió y le quedan casi 22 h
    const h = tienda({ friday: diaTienda('20:00', '02:00'), saturday: diaTienda('00:00', '23:59') })
    expect(v(ventanaAlLlegar(h, local('2026-10-17T01:30'), TZ))).toEqual({ abrimos: null, valeHasta: '2026-10-18T05:59:00.000Z' })
  })

  it('la apertura siguiente nunca deja un valeHasta a menos de 60 min de ahora', () => {
    // 21:55 con la última ventana de mañana... hoy 22:00–22:30 (30 min): se salta y se va a la del día siguiente
    const h = tienda({ wednesday: diaTienda('22:00', '22:30') })
    expect(v(ventanaAlLlegar(h, local('2026-10-14T21:55'), TZ))).toEqual({ abrimos: JUE_11_Z, valeHasta: JUE_18_30_Z })
  })

  describe('tope de 48 h y días cerrados', () => {
    const cerrado = day(false, [])
    const h = { ...tienda(), monday: cerrado, tuesday: cerrado, thursday: cerrado, saturday: cerrado, sunday: cerrado }

    it('sábado 22:00 con domingo y lunes cerrados: la siguiente apertura queda a más de 48 h → null', () => {
      const sabado = tienda({ sunday: cerrado, monday: cerrado })
      expect(ventanaAlLlegar(sabado, local('2026-10-17T22:00'), TZ)).toBeNull()
    })

    it('valeHasta a exactamente 48 h sí se admite; a 48 h y 1 min no', () => {
      // sólo mié 09–18:30 y vie 11–18:30: desde mié 18:30 el cierre del viernes queda a 48 h justas
      expect(v(ventanaAlLlegar(h, local('2026-10-14T18:30'), TZ))).toEqual({
        abrimos: '2026-10-16T17:00:00.000Z',
        valeHasta: '2026-10-17T00:30:00.000Z',
      })
      expect(ventanaAlLlegar(h, local('2026-10-14T18:29'), TZ)).toBeNull()
    })

    it('todo cerrado: null', () => {
      const nada = Object.fromEntries(Object.keys(tienda()).map(k => [k, cerrado])) as HorarioSemanal
      expect(ventanaAlLlegar(nada, local('2026-10-14T10:00'), TZ)).toBeNull()
    })
  })

  describe('hora repetida (Tijuana, domingo 1-nov-2026, cierre 01:30)', () => {
    const TIJ = 'America/Tijuana'
    const cerrado = day(false, [])
    const h = {
      ...tienda(),
      sunday: day(true, [['00:00', '01:30']]),
      monday: diaTienda('09:00', '18:00'),
      tuesday: cerrado,
      wednesday: cerrado,
      thursday: cerrado,
      friday: cerrado,
      saturday: cerrado,
    }

    it('antes de la primera aparición, con ≥ 60 min reales: vale hasta la primera (08:30Z)', () => {
      expect(v(ventanaAlLlegar(h, new Date('2026-11-01T07:00:00Z'), TIJ))).toEqual({ abrimos: null, valeHasta: '2026-11-01T08:30:00.000Z' })
    })

    it('entre las dos apariciones, con la segunda a 15 min: la siguiente apertura (lunes 09:00 PST)', () => {
      expect(v(ventanaAlLlegar(h, new Date('2026-11-01T09:15:00Z'), TIJ))).toEqual({
        abrimos: '2026-11-02T17:00:00.000Z',
        valeHasta: '2026-11-03T02:00:00.000Z',
      })
    })

    it('Codex C7: a la PRIMERA 01:50 (08:50Z), con franjas 01:30–01:40 y 03:00–05:00, abre en la SEGUNDA 01:30 (09:30Z), no a las 03:00', () => {
      const partido = {
        ...h,
        sunday: day(true, [
          ['01:30', '01:40'],
          ['03:00', '05:00'],
        ]),
      }
      expect(v(ventanaAlLlegar(partido, new Date('2026-11-01T08:50:00Z'), TIJ))).toEqual({
        abrimos: '2026-11-01T09:30:00.000Z',
        valeHasta: '2026-11-01T13:00:00.000Z',
      })
      // Regresión: pasada ya la segunda 01:30 (a la segunda 01:50), abre a las 03:00 como hoy.
      expect(v(ventanaAlLlegar(partido, new Date('2026-11-01T09:50:00Z'), TIJ))).toEqual({
        abrimos: '2026-11-01T11:00:00.000Z',
        valeHasta: '2026-11-01T13:00:00.000Z',
      })
    })

    it('R2-7: a la PRIMERA 01:50 (08:50Z), con franjas 01:30–01:40 y 01:55–05:00, abre en la PRIMERA 01:55 (08:55Z), la más temprana real', () => {
      const partido = {
        ...h,
        sunday: day(true, [
          ['01:30', '01:40'],
          ['01:55', '05:00'],
        ]),
      }
      expect(v(ventanaAlLlegar(partido, new Date('2026-11-01T08:50:00Z'), TIJ))).toEqual({
        abrimos: '2026-11-01T08:55:00.000Z',
        valeHasta: '2026-11-01T13:00:00.000Z',
      })
    })

    it('R2-7 (primavera): una apertura a las 02:30 que no existe ese día nunca se publica como 01:30; se pasa a la siguiente', () => {
      // Domingo 8-mar-2026: a las 02:00 PST el reloj salta a 03:00 PDT. A las 01:00 PST (09:00Z) la tienda aún no abre.
      const marzo = { ...h, sunday: day(true, [['02:30', '05:00']]) }
      const r = v(ventanaAlLlegar(marzo, new Date('2026-03-08T09:00:00Z'), TIJ))
      expect(r?.abrimos).not.toBe('2026-03-08T09:30:00.000Z')
      expect(r).toEqual({ abrimos: '2026-03-09T16:00:00.000Z', valeHasta: '2026-03-10T01:00:00.000Z' })
    })

    it('Codex r4 (primavera): con 00:00–01:20 y 02:30–03:35, a la 01:00 los 60 min no se miden desde una 02:30 que no existe', () => {
      // 8-mar-2026: la franja final sólo dura 35 min reales (03:00–03:35 PDT); no alcanza el mínimo → la siguiente apertura real.
      const partido = {
        ...h,
        sunday: day(true, [
          ['00:00', '01:20'],
          ['02:30', '03:35'],
        ]),
      }
      const r = v(ventanaAlLlegar(partido, new Date('2026-03-08T09:00:00Z'), TIJ))
      expect(r?.valeHasta).not.toBe('2026-03-08T10:35:00.000Z')
      expect(r?.abrimos).not.toBeNull()
    })

    it('Codex r3 (primavera): un CIERRE a las 02:30 que no existe ese día no se vuelve «sin cierre» (la tarjeta y el guardado lo siguen teniendo)', () => {
      // Domingo 8-mar-2026, horario 00:00–02:30; a la 01:19 PST (09:19Z) la tienda está abierta y su cierre existe como instante.
      const marzo = week({ sunday: day(true, [['00:00', '02:30']]) })
      const ahora = new Date('2026-03-08T09:19:00Z')
      expect(closesAt(marzo, ahora, TIJ)).not.toBeNull()
      expect(instanteDeHoraDePared('2026-03-08T02:30:00', TIJ, ahora)).not.toBeNull()
      // y el guardado de esa noche vale para ese mismo domingo, no para el lunes
      expect(ventanaAlLlegar({ ...h, sunday: day(true, [['00:00', '02:30']]) }, new Date('2026-03-08T08:10:00Z'), TIJ)?.abrimos).toBeNull()
    })

    it('en ningún minuto de la madrugada hay un valeHasta a menos de 60 min de ahora', () => {
      for (let t = Date.parse('2026-11-01T07:00:00Z'); t <= Date.parse('2026-11-01T10:30:00Z'); t += 60_000) {
        const r = ventanaAlLlegar(h, new Date(t), TIJ)
        expect(r === null || r.valeHasta.getTime() - t >= 3_600_000).toBe(true)
      }
    })
  })
})
