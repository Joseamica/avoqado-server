import {
  duraSuMesa,
  esDeMesa,
  leerSalon,
  mesaEnLinea,
  mesaLibre,
  minutosDeMesa,
  quedaLugar,
  recibeMesas,
  resumenDeMesas,
  salonAlCambiar,
} from '@/services/reservation/salonDeMesas'
import { prismaMock } from '@tests/__helpers__/setup'

/** hz:dfe25992:D22 · una sola lectura del salón para ofrecer, guardar y cambiar de hora, y quién recibe reservas de mesa en línea. */
const VENUE = 'venue-1'
const TZ = 'America/Mexico_City' // UTC−6
const fila = (id: string, inicio: string, min: number, extra: object = {}) => {
  const startsAt = new Date(inicio)
  const endsAt = new Date(startsAt.getTime() + min * 60_000)
  return {
    id,
    startsAt,
    endsAt,
    blockedEndsAt: endsAt,
    tableId: null,
    partySize: 2,
    productId: null,
    productIds: [],
    classSessionId: null,
    orders: [],
    ...extra,
  }
}
const rato = (inicio: string, personas: number, mesa?: string) => ({
  inicio: Date.parse(inicio),
  fin: Date.parse(inicio) + 3_600_000,
  personas,
  mesa,
})
const conMesas = (...capacidades: number[]) =>
  prismaMock.table.findMany.mockResolvedValue(capacidades.map((capacity, i) => ({ id: `m${i}`, capacity })) as any)
/** ¿Ofrece hoy alguna cita, clase o evento? Y de los productos por los que se pregunta, los que son de esos tipos («apagada» no está activa). */
const conServicios = (ofrece: boolean, ...ids: string[]) => {
  prismaMock.product.count.mockResolvedValue(ofrece ? 1 : 0)
  prismaMock.product.findMany.mockResolvedValue(ids.map(id => ({ id, active: id !== 'apagada' })) as any)
}
const conReservas = (...filas: object[]) => prismaMock.reservation.findMany.mockResolvedValue(filas as any)
/** El salón hace dos consultas a mano: las comidas y los ratos bloqueados del calendario (aquí, ninguno). */
const conComidas = (filas: object[]) =>
  prismaMock.$queryRaw.mockImplementation((async (sql: TemplateStringsArray) => (sql.join('').includes('range_agg') ? [] : filas)) as any)
const leer = (fecha: Date | string = '2027-01-15') => leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha })
const ajustes = (extra: { pacingMaxPerSlot?: number | null; capacityMode?: string; showStaffPicker?: boolean } = {}) =>
  ({
    scheduling: { pacingMaxPerSlot: extra.pacingMaxPerSlot ?? null, capacityMode: extra.capacityMode ?? 'pacing' },
    publicBooking: { showStaffPicker: extra.showStaffPicker ?? false },
  }) as any

beforeEach(() => {
  jest.resetAllMocks()
  conMesas()
  conReservas()
  conServicios(false)
  conComidas([])
})

describe('recibeMesas', () => {
  it.each(['RESTAURANT', 'BAR', 'CAFE', 'FAST_FOOD', 'HOTEL_RESTAURANT', 'NIGHTCLUB'] as const)('%s sí', tipo => {
    expect(recibeMesas(tipo)).toBe(true)
  })
  it.each(['SALON', 'SPA', 'CLINIC', 'FITNESS', 'HOTEL', 'EVENT_VENUE', 'RETAIL_STORE', undefined] as const)('%s no', tipo => {
    expect(recibeMesas(tipo)).toBe(false)
  })
})

describe('minutosDeMesa', () => {
  it.each([
    [1, 120],
    [4, 120],
    [5, 150],
    [6, 150],
    [7, 180],
    [20, 180],
  ])('en automático, un grupo de %i se queda %i minutos', (personas, minutos) => {
    expect([minutosDeMesa(null, personas), minutosDeMesa(undefined, personas)]).toEqual([minutos, minutos])
  })
  it('los que puso el DUEÑO valen para todos los grupos', () => {
    expect([minutosDeMesa(45, 2), minutosDeMesa(45, 12)]).toEqual([45, 45])
  })
})

it('duraSuMesa: lo que apuntó RECEPCIÓN, y nunca menos de lo que suele quedarse un grupo así', () => {
  expect([duraSuMesa(30, null, 2), duraSuMesa(60, 90, 2), duraSuMesa(240, null, 2)]).toEqual([120, 90, 240])
})

describe('leerSalon', () => {
  it('lee el día local de la fecha con un día de margen a cada lado, sin importar si llega como día o como instante', async () => {
    const ventana = { startsAt: { lt: new Date('2027-01-17T06:00:00Z') }, blockedEndsAt: { gt: new Date('2027-01-14T06:00:00Z') } }
    await leer('2027-01-15')
    // 15 de enero a las 23:30 en el negocio ya es 16 en UTC
    await leer(new Date('2027-01-16T05:30:00Z'))
    const [porDia, porInstante] = prismaMock.reservation.findMany.mock.calls.map((c: any[]) => c[0].where)
    expect(porDia).toEqual({ venueId: VENUE, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] }, ...ventana })
    expect(porInstante).toEqual(porDia)
    expect((prismaMock.table.findMany.mock.calls[0][0] as any).where).toEqual({ venueId: VENUE, active: true, isTabSlot: false })
  })

  it('una mesa con 0 personas no cuenta', async () => {
    conMesas(4, 0)
    expect((await leer()).mesas).toEqual([{ id: 'm0', capacity: 4 }])
  })

  it('ocupan mesa las que ya la tienen puesta y todas las que no son de una cita o clase', async () => {
    conMesas(4)
    const a20 = rato('2027-01-15T20:00:00Z', 2)
    const cabeCon = async (extra: object, ofrece = false, ...porServicio: string[]) => {
      conServicios(ofrece, ...porServicio)
      conReservas(fila('r', '2027-01-15T20:00:00Z', 60, extra))
      return quedaLugar(await leer(), null, a20)
    }
    expect(await cabeCon({})).toBe(false)
    expect(await cabeCon({ productId: 'masaje' }, true, 'masaje')).toBe(true)
    expect(await cabeCon({ productIds: ['cita'] }, true, 'cita')).toBe(true)
    expect(await cabeCon({ classSessionId: 'sesion', productId: 'clase' })).toBe(true)
    expect(await cabeCon({ productId: 'cita', tableId: 'm0' }, true, 'cita')).toBe(false)
    // El POS obliga a elegir un servicio: uno de los de antes (`SERVICE`) no la saca de la cuenta…
    expect(await cabeCon({ productId: 'reservacion' }, true)).toBe(false)
    // … ni una cita que el DUEÑO apagó: pudo ser la «Reservación» con que se apuntaban mesas, ofrezca hoy otra cosa o no
    expect(await cabeCon({ productIds: ['apagada'] }, false, 'apagada')).toBe(false)
    expect(await cabeCon({ productIds: ['apagada'] }, true, 'apagada')).toBe(false)
  })

  it('pregunta una sola vez por los productos de todas, y no pregunta si ninguna trae', async () => {
    conServicios(true)
    conReservas(fila('a', '2027-01-15T20:00:00Z', 60))
    await leer()
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    conReservas(
      fila('b', '2027-01-15T20:00:00Z', 60, { productId: 'p1', productIds: ['p1', 'p2'] }),
      fila('c', '2027-01-15T21:00:00Z', 60, { productId: 'p1' }),
    )
    await leer()
    expect(prismaMock.product.findMany.mock.calls.map((c: any[]) => c[0].where)).toEqual([
      { venueId: VENUE, id: { in: ['p1', 'p2'] }, type: { in: ['APPOINTMENTS_SERVICE', 'CLASS'] } },
    ])
  })

  it('cuenta el bloque de agenda, y sin él la hora en que se van', async () => {
    conMesas(4)
    const a21 = rato('2027-01-15T21:00:00Z', 2)
    conReservas(fila('r', '2027-01-15T20:00:00Z', 60, { blockedEndsAt: new Date('2027-01-15T21:15:00Z') }))
    expect(quedaLugar(await leer(), null, a21)).toBe(false)
    conReservas(fila('r', '2027-01-15T20:00:00Z', 60, { blockedEndsAt: null }))
    expect(quedaLugar(await leer(), null, a21)).toBe(true)
  })
})

describe('leerSalon para la CLIENTA: también quién está sentado ahora', () => {
  const AHORA = '20:20' // y en este negocio cada mesa se queda 90 minutos
  const a = (hora: string) => new Date(`2027-01-15T${hora}:00Z`)
  const enLinea = (minutos: number | null = 90, ahora = AHORA) =>
    leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea: { ahora: a(ahora), minutos } })
  /** Mesas de 4: `{}` está libre. La base ya contesta una comida por mesa: cómo la elige se prueba con ella, en la integración. */
  const conSalon = (...mesas: Array<{ comida?: object; [campo: string]: unknown }>) => {
    prismaMock.table.findMany.mockResolvedValue(
      mesas.map(({ comida: _, ...m }, i) => ({ id: `m${i}`, capacity: 4, status: 'AVAILABLE', updatedAt: a('09:00'), ...m })) as any,
    )
    conComidas(mesas.flatMap(({ comida }, i) => (comida ? [{ mesa: `m${i}`, comida: `c${i}`, ...comida }] : [])))
  }
  const cuenta = (hora: string, extra: object = {}) => ({
    status: 'OCCUPIED',
    comida: { desde: a(hora), personas: 2, reserva: null, ...extra },
  })
  const reserva = (id: string, hora: string, extra: object = {}) =>
    fila(id, a(hora).toISOString(), 90, { status: 'CONFIRMED', statusLog: null, ...extra })
  const falta = (by: string) =>
    reserva('r', '20:00', {
      status: 'NO_SHOW',
      statusLog: [
        { status: 'CONFIRMED', at: a('10:00').toISOString(), by: null },
        { status: 'NO_SHOW', at: a('20:15').toISOString(), by },
      ],
    })
  /** ¿Cabe un grupo de 2 a esa hora? */
  const cabe = async (hora: string, maximo: number | null = null) => quedaLugar(await enLinea(), maximo, rato(a(hora).toISOString(), 2))

  it('la falta que puso el sistema porque nadie tocó «Llegó» sigue ocupando hasta que acaba; la que marcó una persona, no', async () => {
    conSalon({})
    conReservas(falta('SYSTEM'))
    expect([await cabe('21:00'), await cabe('21:30')]).toEqual([false, true])
    expect(await cabe('21:00', 1)).toBe(false)
    expect((prismaMock.reservation.findMany.mock.calls[0][0] as any).where.status).toEqual({
      in: ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'NO_SHOW'],
    })
    conReservas(falta('staff-1'))
    expect(await cabe('21:00', 1)).toBe(true)
  })

  it('quien se sentó sin reserva ocupa su mesa lo que suele quedarse un grupo; si ya se pasó, media hora más', async () => {
    conSalon(cuenta('20:10'))
    expect([await cabe('21:30'), await cabe('21:45')]).toEqual([false, true])
    conSalon(cuenta('18:30'))
    expect([await cabe('20:45'), await cabe('21:00')]).toEqual([false, true])
  })

  it('una cuenta que nadie cerró hace días sólo aparta la siguiente media hora', async () => {
    conSalon(cuenta('20:00', { desde: new Date('2027-01-09T20:00:00Z') }))
    expect([await cabe('20:45'), await cabe('21:00')]).toEqual([false, true])
  })

  it('una mesa marcada «ocupada» sin cuenta cuenta desde que la marcaron', async () => {
    conSalon({ status: 'OCCUPIED', updatedAt: a('20:10') })
    expect([await cabe('21:30'), await cabe('21:45')]).toEqual([false, true])
  })

  it('una mesa con cuenta tiene gente aunque nadie la haya marcado en el plano (r8 #1)', async () => {
    conSalon({ ...cuenta('20:10'), status: 'AVAILABLE' }, {})
    const salon = await enLinea()
    expect(['m0', 'm1'].map(m => mesaLibre(salon, m, rato(a('21:00').toISOString(), 2)))).toEqual([false, true])
  })

  it('un grupo en dos mesas con la misma comida se cuenta una vez, y le falta lugar sólo si no caben entre las dos', async () => {
    const cabeOtro = async (personas: number) => {
      const comida = { comida: 'c', personas }
      conSalon({ capacity: 2, ...cuenta('20:10', comida) }, cuenta('20:10', comida), {})
      return quedaLugar(await enLinea(), null, rato(a('20:45').toISOString(), 4))
    }
    expect([await cabeOtro(6), await cabeOtro(8)]).toEqual([true, false])
  })

  it('no son reservas: no gastan «Máximo por horario»', async () => {
    conSalon(cuenta('20:10'), {})
    expect(await cabe('21:00', 1)).toBe(true)
  })

  describe('el grupo de una reserva no ocupa dos mesas cuando le abren su cuenta', () => {
    it.each([
      ['llegó a su hora y nadie tocó «Llegó»', '20:05', {}],
      ['el sistema ya le puso falta', '20:12', { status: 'NO_SHOW', statusLog: [{ status: 'NO_SHOW', by: 'SYSTEM' }] }],
      ['RECEPCIÓN le había puesto otra mesa', '20:05', { tableId: 'm1' }],
      ['llegó antes y tocaron «Llegó»', '19:40', { status: 'CHECKED_IN' }],
    ])('%s', async (_, hora, extra) => {
      conSalon(cuenta(hora), {})
      conReservas(reserva('r', '20:00', extra))
      expect(await cabe('21:00')).toBe(true)
    })

    it('la cuenta que nació de la reserva es la suya, se haya abierto a la hora que sea', async () => {
      conSalon(cuenta('18:55', { reserva: 'r' }), {})
      conReservas(reserva('r', '20:00'))
      expect(await cabe('20:45')).toBe(true)
    })

    it('… y si esa reserva ya acabó, siguen siendo ellos: no se toman por el grupo que sigue en esa mesa (r6 #1)', async () => {
      conSalon(cuenta('20:05', { reserva: 'antes' }), {})
      conReservas(reserva('antes', '18:30', { tableId: 'm1' }), reserva('sigue', '20:30', { tableId: 'm0' }))
      expect(await cabe('20:30')).toBe(false)
    })

    it('dos reservas y dos cuentas: cada quien con la suya', async () => {
      conSalon(cuenta('19:35'), cuenta('20:10'), {})
      conReservas(reserva('tarde', '20:00'), reserva('temprano', '19:15'))
      expect(await cabe('20:45')).toBe(true)
    })

    it('… aunque RECEPCIÓN le hubiera puesto una mesa que sigue con la gente de antes', async () => {
      conSalon(cuenta('18:30'), cuenta('20:05', { reserva: 'r' }))
      conReservas(reserva('r', '20:00', { tableId: 'm0' }))
      expect(await cabe('21:00')).toBe(true) // en m0, que se desocupa antes
    })

    it('su mesa es suya hasta que acaba su reserva: la apuntaron por tres horas', async () => {
      conSalon(cuenta('20:05'))
      conReservas(reserva('r', '20:00', { endsAt: a('23:00'), blockedEndsAt: a('23:00') }))
      expect([await cabe('22:45'), await cabe('23:00')]).toEqual([false, true])
    })

    it('… o porque la gente de antes no se ha ido de la mesa que le tocaba', async () => {
      conSalon(cuenta('18:00'))
      conReservas(reserva('r', '20:00', { tableId: 'm0' }))
      expect([await cabe('21:15'), await cabe('21:30')]).toEqual([false, true])
    })
  })

  describe('una cuenta sin reserva no se toma por la reserva que aún no llega (r3 #4)', () => {
    it('son más de los que reservaron', async () => {
      conSalon(cuenta('20:00', { personas: 4 }), {})
      conReservas(reserva('r', '20:00'))
      expect(await cabe('21:00')).toBe(false)
      // Uno más sí: se les sumó alguien. Y menos también: la tablet abre con 2 y no siempre lo corrigen
      for (const personas of [3, 6]) {
        conSalon({ capacity: 6, ...cuenta('20:00', { personas: 4 }) }, {})
        conReservas(reserva('r', '20:00', { partySize: personas }))
        expect(await cabe('21:00')).toBe(true)
      }
    })

    it('la reserva acaba de empezar: a los 15 minutos ya se cree que son ellos; antes, sólo si tocaron «Llegó»', async () => {
      conSalon(cuenta('20:10'), {})
      conReservas(reserva('r', '20:10'))
      expect(await cabe('21:00')).toBe(false)
      conReservas(reserva('r', '20:10', { status: 'CHECKED_IN' }))
      expect(await cabe('21:00')).toBe(true)
      conReservas(reserva('r', '20:05'))
      expect(await cabe('21:00')).toBe(true)
    })

    it('si la cuenta no dice cuántos son, o la mesa sólo está marcada, no se comparan', async () => {
      for (const mesa of [cuenta('20:05', { personas: null }), { status: 'OCCUPIED', updatedAt: a('20:05') }]) {
        conSalon({ capacity: 8, ...mesa }, {})
        conReservas(reserva('r', '20:00'))
        expect(await cabe('21:00')).toBe(true)
      }
    })
  })

  it('la mesa ya tenía reserva, y sigue ahí la gente que se sentó mucho antes: no son ellos (r4 B)', async () => {
    const cabeA = async (ahora: string) => {
      conSalon({ capacity: 6, ...cuenta('18:45', { personas: 6 }) }, {})
      conReservas(reserva('r', '19:30', { tableId: 'm0', partySize: 4 }))
      return quedaLugar(await enLinea(null, ahora), null, rato(a('20:45').toISOString(), 4))
    }
    expect([await cabeA('19:29'), await cabeA('19:30'), await cabeA('20:00')]).toEqual([false, false, false])
  })

  it('dos reservas de la misma hora ya sentadas ocupan dos mesas, se abran sus cuentas en el orden que sea (r4 C)', async () => {
    const [dos, ocho] = [cuenta('19:01', { personas: 2 }), cuenta('19:03', { personas: 8 })]
    const alReves = [cuenta('19:03', { personas: 2 }), cuenta('19:01', { personas: 8 })]
    const mismoRato = [cuenta('19:01', { personas: 2 }), cuenta('19:01', { personas: 8 })]
    for (const [chica, grande] of [[dos, ocho], alReves, mismoRato]) {
      const salon = [{ capacity: 2, ...chica }, { capacity: 8, ...grande }, { capacity: 6 }]
      for (const orden of [salon, [...salon].reverse()]) {
        conSalon(...orden)
        conReservas(reserva('a', '19:00', { partySize: 2 }), reserva('b', '19:00', { partySize: 8 }))
        expect(quedaLugar(await enLinea(null, '19:20'), null, rato(a('20:30').toISOString(), 6))).toBe(true)
      }
    }
  })

  it.each<[string, object, { capacity: number; personas: number }, number, number]>([
    ['5 y 4 sentados, reservas de 4 y de 3: caben las dos si el grande elige primero', { personas: 4 }, { capacity: 6, personas: 5 }, 4, 3],
    ['la tablet dejó el «2» en las dos: la mesa grande es la del grupo grande', { personas: 2 }, { capacity: 8, personas: 2 }, 8, 2],
  ])('%s', async (_, una, { capacity, ...otra }, ...personas) => {
    conSalon({ capacity, ...cuenta('20:01', otra) }, cuenta('20:02', una), { capacity })
    conReservas(...personas.map((partySize, i) => reserva(`r${i}`, '20:00', { partySize })))
    // La tercera mesa sigue libre: cada quien está sentado en la suya
    expect(quedaLugar(await enLinea(), null, rato(a('20:45').toISOString(), capacity))).toBe(true)
  })

  it('el grupo que se sienta en la mesa que RECEPCIÓN ya le había puesto es el suyo desde el primer minuto', async () => {
    conSalon(cuenta('20:10'), {})
    conReservas(reserva('r', '20:10', { tableId: 'm0' }))
    expect(await cabe('21:00')).toBe(true)
  })

  it('contesta lo mismo sin importar en qué orden lea la base dos reservas de la misma hora (r3 #5)', async () => {
    const dos = [reserva('a', '20:00', { partySize: 2 }), reserva('b', '20:00', { partySize: 4 })]
    const respuestas = []
    for (const orden of [dos, [...dos].reverse()]) {
      conSalon(cuenta('20:05', { personas: 2 }), {}, { capacity: 2 })
      conReservas(...orden)
      respuestas.push(quedaLugar(await enLinea(), null, rato(a('21:00').toISOString(), 4)))
    }
    expect(respuestas[0]).toBe(respuestas[1])
  })

  it('«Sin comensales» en la tablet es no saber cuántos son: se quedan lo de un grupo que llena su mesa', async () => {
    conSalon({ capacity: 8, ...cuenta('20:05', { personas: null }) })
    const salon = await enLinea(null)
    expect(['22:45', '23:15'].map(hora => quedaLugar(salon, null, rato(a(hora).toISOString(), 2)))).toEqual([false, true])
  })

  it('la que todavía no llega, y la que ya se sentó pero aún no tiene cuenta, siguen apartando la suya', async () => {
    // En m0 hay gente desde las 18:45: no puede ser el grupo de las 20:00
    conSalon(cuenta('18:45'), {})
    conReservas(reserva('r', '20:00'))
    expect(await cabe('20:45')).toBe(false)
    // Una reserva de más tarde no se empareja con quien está sentado ahora, aunque sea en la misma mesa
    conSalon(cuenta('20:10'), {})
    conReservas(reserva('r', '21:00', { tableId: 'm1' }))
    expect(await cabe('21:15')).toBe(false)
  })

  it('al personal se le contesta como a la página: la mesa con gente, y la que apuntó por menos (r3 #1, r4 F)', async () => {
    const delPersonal = async (enLinea?: object) => {
      conSalon(cuenta('20:10'), {})
      conReservas(fila('corta', a('20:30').toISOString(), 30, { tableId: 'm1' }))
      const args = { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea: enLinea as any }
      const salon = await leerSalon(prismaMock as any, args)
      return ['m0', 'm1'].map(m => mesaLibre(salon, m, rato(a('21:15').toISOString(), 2)))
    }
    expect(await delPersonal()).toEqual([true, true]) // sin su página de reservas, como hoy
    expect(await delPersonal({ minutos: 90, ahora: a(AHORA), personal: true })).toEqual([false, false])
  })

  it('RECEPCIÓN edita la reserva de un grupo que ya está sentado: su propia mesa sale libre; la de los demás no', async () => {
    conSalon(cuenta('20:05'), cuenta('20:05', { personas: 4 }))
    conReservas(reserva('r', '20:00'), reserva('otra', '20:00', { partySize: 4 }))
    const args = { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea: { minutos: 90, ahora: a(AHORA), personal: true } }
    const salon = await leerSalon(prismaMock as any, { ...args, sinContar: 'r' })
    expect(['m0', 'm1'].map(m => mesaLibre(salon, m, rato(a('20:15').toISOString(), 3)))).toEqual([true, false])
  })

  it('la mesa con gente es de esa gente: quien la tenía puesta y no ha llegado va a otra, no ellos (r5 #1)', async () => {
    conSalon({ capacity: 8, ...cuenta('18:10', { personas: 5 }) }, { capacity: 6 }, { capacity: 2 })
    conReservas(fila('r', a('18:00').toISOString(), 60, { tableId: 'm0', status: 'CONFIRMED', statusLog: null }))
    const salon = await enLinea(null, '18:11')
    const a20 = (personas: number) => rato(a('20:00').toISOString(), personas)
    expect(quedaLugar(salon, null, a20(8))).toBe(false)
    expect(['m0', 'm1'].map(m => mesaLibre(salon, m, a20(6)))).toEqual([false, true])
  })

  it('llegaron casi una hora antes, tocaron «Llegó» y los sentaron: son un grupo, no dos', async () => {
    const cabeA = async (extra: object) => {
      conSalon(cuenta('19:12'), {})
      conReservas(reserva('r', '20:00', extra))
      return quedaLugar(await enLinea(null), null, rato(a('21:00').toISOString(), 2))
    }
    expect(await cabeA({ status: 'CHECKED_IN', checkedInAt: a('19:10') })).toBe(true)
    expect(await cabeA({})).toBe(false) // nadie dijo que llegaron: pueden ser otros
  })

  it('RECEPCIÓN edita la de un grupo que se sentó antes de su hora: su mesa le sale libre, antes y después de la hora (r5 #3)', async () => {
    for (const ahora of ['18:50', '19:01']) {
      conSalon(cuenta('18:45', { personas: 4 }), { capacity: 2 })
      conReservas(reserva('r', '19:00', { tableId: 'm0', partySize: 4 }))
      const enLinea = { minutos: 90, ahora: a(ahora), personal: true }
      const salon = await leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', sinContar: 'r', enLinea })
      expect(mesaLibre(salon, 'm0', rato(a('19:15').toISOString(), 4))).toBe(true)
    }
  })

  it('… menos la falta que puso el sistema: él sí ve si esa mesa está vacía', async () => {
    conSalon({})
    conReservas()
    const args = { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea: { minutos: 90, ahora: a(AHORA), personal: true } }
    await leerSalon(prismaMock as any, args)
    expect((prismaMock.reservation.findMany.mock.calls[0][0] as any).where.status).toEqual({ in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] })
  })
})

describe('quedaLugar', () => {
  const a20 = (personas: number, mesa?: string) => rato('2027-01-15T20:00:00Z', personas, mesa)

  it('«Máximo por horario» cuenta todas las activas que se cruzan, de cualquier tipo', async () => {
    conMesas(4, 4, 4)
    conReservas(
      fila('cita', '2027-01-15T19:30:00Z', 60, { productId: 'p' }),
      fila('clase', '2027-01-15T20:30:00Z', 60, { classSessionId: 'c' }),
    )
    const salon = await leer()
    expect(quedaLugar(salon, 2, a20(2))).toBe(false)
    expect(quedaLugar(salon, 3, a20(2))).toBe(true)
    expect(quedaLugar(salon, null, a20(2))).toBe(true)
  })

  it('sin mesas sólo manda el máximo, y sin ninguno de los dos no hay tope', async () => {
    conReservas(fila('r', '2027-01-15T20:00:00Z', 60))
    const salon = await leer()
    expect(quedaLugar(salon, 1, a20(40))).toBe(false)
    expect(quedaLugar(salon, 2, a20(40))).toBe(true)
    expect(quedaLugar(salon, null, a20(40))).toBe(true)
  })

  it('un grupo más grande que toda mesa no cabe, tampoco conservando la mesa que RECEPCIÓN le puso', async () => {
    conMesas(4, 6)
    const salon = await leer()
    expect(quedaLugar(salon, null, a20(12))).toBe(false)
    expect(quedaLugar(salon, null, a20(12, 'm0'))).toBe(false)
    // Cinco personas que RECEPCIÓN sentó en la de 4 sí conservan su mesa
    expect(quedaLugar(salon, null, a20(5, 'm0'))).toBe(true)
  })
})

describe('mesaLibre', () => {
  const a20 = rato('2027-01-15T20:00:00Z', 2)

  it('una mesa de la cuenta: se la quita quien la necesita aunque no la tenga puesta', async () => {
    conMesas(2, 4)
    conReservas(fila('r', '2027-01-15T20:00:00Z', 60, { partySize: 4 }))
    const salon = await leer()
    expect([mesaLibre(salon, 'm0', a20), mesaLibre(salon, 'm1', a20)]).toEqual([true, false])
  })

  it('si al grupo le falta más de una silla, ocupa además otra: ésa también tiene que quedar (r3 #10)', async () => {
    conMesas(4, 6)
    const libre = async () => {
      const salon = await leer()
      return [4, 5, 6].map(personas => mesaLibre(salon, 'm0', { ...a20, personas }))
    }
    expect(await libre()).toEqual([true, true, true])
    conReservas(fila('r', '2027-01-15T20:00:00Z', 60, { partySize: 4 }))
    expect(await libre()).toEqual([true, true, false])
  })

  it('dos llamadas seguidas en la misma mesa, apuntadas por una hora: a la siguiente sale la mesa que la página vende (r4 A)', async () => {
    const seguidas = [
      fila('una', '2027-01-15T18:00:00Z', 60, { partySize: 4, tableId: 'm0' }),
      fila('otra', '2027-01-15T19:00:00Z', 60, { partySize: 4, tableId: 'm0' }),
    ]
    conMesas(4, 4)
    conReservas(...seguidas)
    const enLinea = { minutos: null, ahora: new Date('2027-01-15T12:00:00Z') }
    const salon = await leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea })
    const libres = (hora: string) => ['m0', 'm1'].filter(m => mesaLibre(salon, m, rato(`2027-01-15T${hora}:00Z`, 4)))
    expect(quedaLugar(salon, null, rato('2027-01-15T20:00:00Z', 4))).toBe(true)
    expect(libres('20:00')).toEqual(['m0'])
    expect(libres('19:30')).toEqual([])
    expect(libres('21:00')).toEqual(['m0', 'm1'])
  })

  it('… y si la segunda está apuntada hasta las 21:00, ahí no se ofrece: guardarla daría «ya está reservado para esta mesa»', async () => {
    conMesas(4, 4, 2)
    conReservas(
      fila('una', '2027-01-15T18:00:00Z', 60, { partySize: 4, tableId: 'm0' }),
      fila('otra', '2027-01-15T19:00:00Z', 120, { partySize: 2, tableId: 'm0' }),
    )
    const enLinea = { minutos: null, ahora: new Date('2027-01-15T12:00:00Z') }
    const salon = await leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha: '2027-01-15', enLinea })
    expect(['m0', 'm1'].map(m => mesaLibre(salon, m, rato('2027-01-15T20:00:00Z', 4)))).toEqual([false, true])
  })

  it('una que la cuenta no conoce: libre mientras nadie la tenga puesta en ese rato', async () => {
    conReservas(fila('r', '2027-01-15T20:30:00Z', 60, { tableId: 'vieja' }))
    const salon = await leer()
    expect(mesaLibre(salon, 'vieja', a20)).toBe(false)
    expect(mesaLibre(salon, 'vieja', rato('2027-01-15T19:30:00Z', 2))).toBe(true)
    expect(mesaLibre(salon, 'otra', a20)).toBe(true)
  })
})

it('80 noches al azar: ninguna mesa que se le enseña a RECEPCIÓN es de una hora que la página niega', async () => {
  let semilla = 7
  const azar = (tope: number) => Math.floor(((semilla = (semilla * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * tope)
  const a = (minutos: number) => new Date(Date.parse('2027-01-15T00:00:00Z') + minutos * 60_000)
  let niega = 0
  for (let noche = 0; noche < 80; noche++) {
    const ahora = 18 * 60 + azar(120)
    const reservas: object[] = []
    const salonLleno = Array.from({ length: 3 + azar(4) }, (_, i) => {
      const capacity = [2, 4, 4, 6, 8][azar(5)]
      for (let t = 17 * 60 + 15 * azar(6); t < 23 * 60; t += [60, 120, 135][azar(3)])
        reservas.push(
          fila(`r${reservas.length}`, a(t).toISOString(), [60, 120][azar(2)], {
            tableId: azar(5) < 2 ? `m${i}` : null,
            partySize: 1 + azar(capacity),
            status: 'CONFIRMED',
          }),
        )
      const comida = { mesa: `m${i}`, comida: `c${i}`, desde: a(ahora - azar(130)), personas: 1 + azar(capacity), reserva: null }
      return { id: `m${i}`, capacity, ...(azar(5) < 2 ? { status: 'OCCUPIED', comida } : { status: 'AVAILABLE' }) }
    })
    prismaMock.table.findMany.mockResolvedValue(salonLleno as any)
    conComidas(salonLleno.flatMap(m => ('comida' in m ? m.comida : [])))
    conReservas(...reservas)
    const enLinea = { minutos: null, ahora: a(ahora), personal: true }
    const salon = await leerSalon(prismaMock as any, { venueId: VENUE, timezone: 'UTC', fecha: '2027-01-15', enLinea })
    for (let t = 20 * 60; t <= 22 * 60; t += 15)
      for (const personas of [2, 4]) {
        const nueva = rato(a(t).toISOString(), personas)
        if (quedaLugar(salon, null, nueva)) continue
        niega++
        expect(salonLleno.filter(m => m.capacity >= personas && mesaLibre(salon, m.id, nueva))).toEqual([])
      }
  }
  expect(niega).toBeGreaterThan(200)
})

describe('esDeMesa', () => {
  const es = (...productos: string[]) => esDeMesa(prismaMock as any, VENUE, productos)

  it('si el negocio no ofrece citas ni clases, de mesa: también la que se apuntó con una cita ya apagada', async () => {
    conServicios(false, 'apagada')
    expect([await es(), await es('apagada')]).toEqual([true, true])
  })

  it('si ofrece alguno: la que lo trae es cita; con cualquier otro producto o sin ninguno, de mesa', async () => {
    conServicios(true, 'cita')
    expect([await es(), await es('cita', 'otra')]).toEqual([true, false])
    conServicios(true)
    expect(await es('reservacion')).toBe(true)
  })

  it('… y con el suyo en pausa sigue siendo cita', async () => {
    conServicios(true, 'apagada')
    expect(await es('apagada')).toBe(false)
  })

  it('un evento que hoy se ofrece, no: sus horas las da su cupo; apagado, como cualquier otro', async () => {
    const conEvento = (active: boolean) => prismaMock.product.findMany.mockResolvedValue([{ id: 'cena', active, type: 'EVENT' }] as any)
    prismaMock.product.count.mockResolvedValue(0)
    conEvento(true)
    expect(await es('cena')).toBe(false)
    conEvento(false)
    expect(await es('cena')).toBe(true)
  })
})

describe('salonAlCambiar', () => {
  const cambiar = (tipo: string, maximo: number | null, reserva: object = {}) =>
    salonAlCambiar(prismaMock as any, {
      reserva: { id: 'r1', venueId: VENUE, productId: null, productIds: [], ...reserva },
      venue: { type: tipo as any, timezone: TZ },
      fecha: new Date('2027-01-15T20:00:00Z'),
      scheduling: { pacingMaxPerSlot: maximo },
    })

  it('una reserva de mesa con mesas o con máximo: el salón sin ella misma', async () => {
    conReservas(fila('r1', '2027-01-15T20:00:00Z', 60))
    expect((await cambiar('RESTAURANT', 2))!.activas).toEqual([])
    conMesas(4)
    const salon = await cambiar('RESTAURANT', null)
    expect(quedaLugar(salon!, null, rato('2027-01-15T20:00:00Z', 4))).toBe(true)
  })

  it('sin ningún tope, de otro giro o de una cita: manda la regla de las citas', async () => {
    expect(await cambiar('RESTAURANT', null)).toBeNull()
    conMesas(4)
    expect(await cambiar('SALON', 2)).toBeNull()
    conServicios(true, 'p')
    expect(await cambiar('RESTAURANT', 2, { productId: 'p' })).toBeNull()
    expect(await cambiar('RESTAURANT', 2, { productIds: ['p'] })).toBeNull()
    conServicios(true, 'apagada')
    expect(await cambiar('RESTAURANT', 2, { productId: 'apagada' })).toBeNull()
  })

  it('con un servicio que el negocio no ofrece (de los de antes, o ya apagado) sigue siendo de mesa', async () => {
    conMesas(4)
    expect(await cambiar('RESTAURANT', null, { productId: 'p', productIds: ['p'] })).not.toBeNull()
  })
})

describe('mesaEnLinea', () => {
  const pregunta = (type: any, settings = ajustes()) => mesaEnLinea(prismaMock as any, { id: VENUE, type }, settings)

  it('con mesas: la más grande es el tope de personas', async () => {
    conMesas(2, 6, 4)
    expect(await pregunta('RESTAURANT')).toEqual({ maxPartySize: 6 })
  })
  it('sin mesas y con «Máximo por horario»: sin tope de personas', async () => {
    expect(await pregunta('RESTAURANT', ajustes({ pacingMaxPerSlot: 2 }))).toEqual({ maxPartySize: null })
  })
  it('sin mesas ni máximo, no', async () => {
    expect(await pregunta('RESTAURANT')).toBeNull()
  })
  it('sólo con mesas de 0 personas, no', async () => {
    conMesas(0, 0)
    expect(await pregunta('RESTAURANT')).toBeNull()
  })
  it('otro giro, aunque tenga mesas, no', async () => {
    conMesas(4)
    expect(await pregunta('SALON')).toBeNull()
  })
  it('«Personal disponible» o «Permitir que el cliente elija profesionista», no', async () => {
    conMesas(4)
    expect(await pregunta('RESTAURANT', ajustes({ capacityMode: 'per_staff' }))).toBeNull()
    expect(await pregunta('RESTAURANT', ajustes({ showStaffPicker: true }))).toBeNull()
  })
  it('con un servicio o una clase activos, no', async () => {
    conMesas(4)
    prismaMock.product.count.mockResolvedValue(1)
    expect(await pregunta('RESTAURANT')).toBeNull()
    expect((prismaMock.product.count.mock.calls[0][0] as any).where).toEqual({
      venueId: VENUE,
      active: true,
      type: { in: ['APPOINTMENTS_SERVICE', 'CLASS'] },
    })
  })
})

describe('resumenDeMesas (Ajustes del panel)', () => {
  it('cuántas cuentan, cuántos lugares suman, cuántas no dicen para cuántas personas son y si ofrece servicios', async () => {
    conMesas(2, 4, 6, 0)
    expect(await resumenDeMesas(prismaMock as any, VENUE)).toEqual({ mesas: 3, lugares: 12, sinPersonas: 1, ofreceServicios: false })
    prismaMock.product.count.mockResolvedValue(2)
    expect((await resumenDeMesas(prismaMock as any, VENUE)).ofreceServicios).toBe(true)
  })
})
