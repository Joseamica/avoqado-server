import {
  esDeMesa,
  leerSalon,
  mesaEnLinea,
  mesaLibre,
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
  prismaMock.product.findMany.mockImplementation((async ({ where }: any) =>
    ids.filter(id => !where.active || id !== 'apagada').map(id => ({ id }))) as any)
}
const conReservas = (...filas: object[]) => prismaMock.reservation.findMany.mockResolvedValue(filas as any)
const leer = (fecha: Date | string = '2027-01-15', sinContar?: string) =>
  leerSalon(prismaMock as any, { venueId: VENUE, timezone: TZ, fecha, sinContar })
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
})

describe('recibeMesas', () => {
  it.each(['RESTAURANT', 'BAR', 'CAFE', 'FAST_FOOD', 'HOTEL_RESTAURANT', 'NIGHTCLUB'] as const)('%s sí', tipo => {
    expect(recibeMesas(tipo)).toBe(true)
  })
  it.each(['SALON', 'SPA', 'CLINIC', 'FITNESS', 'HOTEL', 'EVENT_VENUE', 'RETAIL_STORE', undefined] as const)('%s no', tipo => {
    expect(recibeMesas(tipo)).toBe(false)
  })
})

describe('leerSalon', () => {
  it('lee el día local de la fecha con un día de margen a cada lado, sin importar si llega como día o como instante', async () => {
    const ventana = { startsAt: { lt: new Date('2027-01-17T06:00:00Z') }, blockedEndsAt: { gt: new Date('2027-01-14T06:00:00Z') } }
    await leer('2027-01-15')
    // 15 de enero a las 23:30 en el negocio ya es 16 en UTC
    await leer(new Date('2027-01-16T05:30:00Z'), 'la-que-se-mueve')
    const [porDia, porInstante] = prismaMock.reservation.findMany.mock.calls.map((c: any[]) => c[0].where)
    expect(porDia).toEqual({ venueId: VENUE, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] }, ...ventana })
    expect(porInstante).toEqual({ ...porDia, id: { not: 'la-que-se-mueve' } })
    expect((prismaMock.table.findMany.mock.calls[0][0] as any).where).toEqual({ venueId: VENUE, active: true, isTabSlot: false })
  })

  it('una mesa con 0 personas no cuenta', async () => {
    conMesas(4, 0)
    expect((await leer()).mesas).toEqual([{ id: 'm0', capacity: 4 }])
  })

  it('ocupan mesa las que ya la tienen puesta y todas las que no son de una cita, clase o evento', async () => {
    conMesas(4)
    const a20 = rato('2027-01-15T20:00:00Z', 2)
    const cabeCon = async (extra: object, ofrece = false, ...porServicio: string[]) => {
      conServicios(ofrece, ...porServicio)
      conReservas(fila('r', '2027-01-15T20:00:00Z', 60, extra))
      return quedaLugar(await leer(), null, a20)
    }
    expect(await cabeCon({})).toBe(false)
    expect(await cabeCon({ productId: 'evento' }, true, 'evento')).toBe(true)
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
      { venueId: VENUE, id: { in: ['p1', 'p2'] }, active: true, type: { in: ['APPOINTMENTS_SERVICE', 'EVENT', 'CLASS'] } },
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

  it('una que la cuenta no conoce: libre mientras nadie la tenga puesta en ese rato', async () => {
    conReservas(fila('r', '2027-01-15T20:30:00Z', 60, { tableId: 'vieja' }))
    const salon = await leer()
    expect(mesaLibre(salon, 'vieja', a20)).toBe(false)
    expect(mesaLibre(salon, 'vieja', rato('2027-01-15T19:30:00Z', 2))).toBe(true)
    expect(mesaLibre(salon, 'otra', a20)).toBe(true)
  })
})

describe('esDeMesa', () => {
  const deMesa = (...productos: string[]) => esDeMesa(prismaMock as any, VENUE, productos)

  it('si el negocio no ofrece citas, clases ni eventos, siempre: también la que se apuntó con una cita ya apagada', async () => {
    conServicios(false, 'apagada')
    expect([await deMesa(), await deMesa('apagada')]).toEqual([true, true])
  })

  it('si ofrece alguno, no lo es la que trae uno de esos tipos (se pregunta sin mirar si está pausado); con cualquier otro, sí', async () => {
    conServicios(true, 'cita')
    expect([await deMesa(), await deMesa('cita', 'otra')]).toEqual([true, false])
    expect((prismaMock.product.findMany.mock.calls[0][0] as any).where).not.toHaveProperty('active')
    conServicios(true)
    expect(await deMesa('reservacion')).toBe(true)
  })
})

describe('salonAlCambiar', () => {
  const cambiar = (tipo: string, maximo: number | null, reserva: object = {}) =>
    salonAlCambiar(prismaMock as any, {
      reserva: { id: 'r1', venueId: VENUE, productId: null, productIds: [], ...reserva },
      venue: { type: tipo as any, timezone: TZ },
      fecha: new Date('2027-01-15T20:00:00Z'),
      maximo,
    })

  it('una reserva de mesa con mesas o con máximo: el salón sin ella misma', async () => {
    expect(await cambiar('RESTAURANT', 2)).not.toBeNull()
    conMesas(4)
    expect(await cambiar('RESTAURANT', null)).not.toBeNull()
    expect(prismaMock.reservation.findMany.mock.calls[0][0]?.where).toMatchObject({ id: { not: 'r1' } })
  })

  it('sin ningún tope, de otro giro o de una cita: manda la regla de las citas', async () => {
    expect(await cambiar('RESTAURANT', null)).toBeNull()
    conMesas(4)
    expect(await cambiar('SALON', 2)).toBeNull()
    conServicios(true, 'p')
    expect(await cambiar('RESTAURANT', 2, { productId: 'p' })).toBeNull()
    expect(await cambiar('RESTAURANT', 2, { productIds: ['p'] })).toBeNull()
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
  it('con un servicio, clase o evento activo, no', async () => {
    conMesas(4)
    prismaMock.product.count.mockResolvedValue(1)
    expect(await pregunta('RESTAURANT')).toBeNull()
    expect((prismaMock.product.count.mock.calls[0][0] as any).where).toEqual({
      venueId: VENUE,
      active: true,
      type: { in: ['APPOINTMENTS_SERVICE', 'EVENT', 'CLASS'] },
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
