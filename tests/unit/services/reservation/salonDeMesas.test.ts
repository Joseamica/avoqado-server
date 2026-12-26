import {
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
  prismaMock.product.count.mockResolvedValue(0)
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
    const [porDia, porInstante] = prismaMock.reservation.findMany.mock.calls.map(c => (c[0] as any).where)
    expect(porDia).toEqual({ venueId: VENUE, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] }, ...ventana })
    expect(porInstante).toEqual({ ...porDia, id: { not: 'la-que-se-mueve' } })
    expect((prismaMock.table.findMany.mock.calls[0][0] as any).where).toEqual({ venueId: VENUE, active: true, isTabSlot: false })
  })

  it('una mesa con 0 personas no cuenta', async () => {
    conMesas(4, 0)
    expect((await leer()).mesas).toEqual([{ id: 'm0', capacity: 4 }])
  })

  it('ocupan mesa las que no llevan servicio y las que ya tienen mesa puesta; una cita, una clase y un evento sin mesa, no', async () => {
    conMesas(4)
    const a20 = rato('2027-01-15T20:00:00Z', 2)
    const cabeCon = async (extra: object) => {
      conReservas(fila('r', '2027-01-15T20:00:00Z', 60, extra))
      return quedaLugar(await leer(), null, a20)
    }
    expect(await cabeCon({})).toBe(false)
    expect(await cabeCon({ productId: 'evento' })).toBe(true)
    expect(await cabeCon({ productIds: ['cita'] })).toBe(true)
    expect(await cabeCon({ classSessionId: 'clase' })).toBe(true)
    expect(await cabeCon({ productId: 'cita', tableId: 'm0' })).toBe(false)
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

  it('sin ningún tope, de otro giro o con servicio: manda la regla de las citas', async () => {
    expect(await cambiar('RESTAURANT', null)).toBeNull()
    conMesas(4)
    expect(await cambiar('SALON', 2)).toBeNull()
    expect(await cambiar('RESTAURANT', 2, { productId: 'p' })).toBeNull()
    expect(await cambiar('RESTAURANT', 2, { productIds: ['p'] })).toBeNull()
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
