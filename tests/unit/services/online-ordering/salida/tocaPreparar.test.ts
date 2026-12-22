/** Shake al salir (hz:a5bfc2b4:D1), Bloque 2: ¿a qué hora sale lo ya pagado, y con qué aviso? Aquí la cuenta; la base, en `salida.proyeccion`. */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { esperasDeSalida, tocaPreparar } from '@/services/online-ordering/salida/tocaPreparar'

const TZ = 'America/Mexico_City'
/** Martes 22-dic-2026 a esa hora en la Ciudad de México; `dia` 23 = miércoles. */
const a = (hora: string, dia = 22) => new Date(`2026-12-${dia}T${hora}:00-06:00`)
const semana = (dia: unknown) =>
  Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [d, dia]))
const de7a21 = semana({ enabled: true, ranges: [{ open: '07:00', close: '21:00' }] })
const CANCELADA = 'Clase cancelada: confirma antes de preparar'
const CAMBIO_DE_HORA = 'Su clase cambió de hora: confirma antes de preparar'
const DEVOLUCION = 'Tiene devolución: revisa qué se prepara'

/** Lo que la base contesta de su clase: en pie, de 8:00 a 9:00, con la barra de 7:00 a 21:00 y 15 min de preparación. */
const clase = (extra: Record<string, unknown> = {}) => ({
  id: 'f1',
  clase: 'Yoga',
  customerId: 'c1',
  empieza: a('08:00'),
  salida: a('09:00'),
  enPie: true,
  timezone: TZ,
  hours: de7a21,
  prepMinutes: 15,
  ...extra,
})
const venta = (extra: Record<string, unknown> = {}) => ({ orderId: 'o1', devuelta: false, conDevolucion: false, ...extra })
const fila = (n = 1) => ({ id: `f${n}`, venueId: `v${n}`, orderId: `o${n}`, salidaDeReservaId: `r${n}` })
const base = (clases: unknown[], ventas: unknown[] = [venta()]) => {
  const $queryRaw = jest.fn().mockResolvedValueOnce(clases).mockResolvedValueOnce(ventas)
  return { $queryRaw, db: { $queryRaw } as unknown as Prisma.TransactionClient }
}
const espera = async (c: Record<string, unknown>, ahora = a('07:55'), v: Record<string, unknown> = {}) =>
  (await esperasDeSalida(base([clase(c)], [venta(v)]).db, [fila()], ahora)).get('f1')!

const DE_NOCHE = { empieza: a('22:00'), salida: a('23:00') }

describe('esperasDeSalida', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each<[string, Record<string, unknown>, Date, Date | null, string | null]>([
    ['en pie: su salida menos lo que tarda', {}, a('07:55'), a('08:45'), null],
    ['tarda 90 en una clase de 60: nunca antes de que empiece', { prepMinutes: 90 }, a('07:55'), a('08:00'), null],
    ['cancelada: la hora que tenía', { enPie: false }, a('07:55'), a('08:45'), CANCELADA],
    ['a una hora sin barra, abierta ahora: ya', DE_NOCHE, a('20:00'), null, CAMBIO_DE_HORA],
    ['a una hora sin barra, cerrada ahora: cuando vuelva a abrir, no a su salida', DE_NOCHE, a('21:30'), a('07:00', 23), CAMBIO_DE_HORA],
    [
      'cancelada y además a una hora sin barra: igual, con «cancelada»',
      { ...DE_NOCHE, enPie: false },
      a('21:30'),
      a('07:00', 23),
      CANCELADA,
    ],
    [
      'a una hora sin barra, y no vuelve a abrir en 7 días: su salida, nunca sin fecha',
      { hours: semana({ enabled: false, ranges: [] }) },
      a('09:30'),
      a('09:00'),
      CAMBIO_DE_HORA,
    ],
  ])('%s', async (_caso, c, ahora, sale, aviso) => {
    const e = await espera(c, ahora)
    expect(e).toMatchObject({ sale, aviso, devuelta: false, hoy: { clase: 'Yoga', salida: c.salida ?? a('09:00') } })
    expect(tocaPreparar(e, ahora)).toBe(sale === null || sale <= ahora)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('🔴 sin barra a esa hora no sale con la barra cerrada, ni al llegar su salida: abre a las 10:00 y la clase sale a las 7:00', async () => {
    const abreALas10 = semana({ enabled: true, ranges: [{ open: '10:00', close: '21:00' }] })
    const alas = async (hora: string) => {
      const e = await espera({ empieza: a('06:00'), salida: a('07:00'), hours: abreALas10 }, a(hora))
      return { sale: e.sale, aviso: e.aviso, toca: tocaPreparar(e, a(hora)) }
    }
    const esperando = { sale: a('10:00'), aviso: CAMBIO_DE_HORA, toca: false }
    expect([await alas('06:59'), await alas('07:00'), await alas('09:59')]).toEqual([esperando, esperando, esperando])
    expect(await alas('10:00')).toEqual({ sale: null, aviso: CAMBIO_DE_HORA, toca: true })
  })

  it.each<[string, Record<string, unknown>, string | null]>([
    ['la zona no sirve', { timezone: 'Marte/Olimpo' }, null],
    ['la zona no sirve y está cancelada', { timezone: 'Marte/Olimpo', enPie: false }, CANCELADA],
    ['no hay horario', { hours: null }, null],
    ['el horario está roto', { hours: semana({ enabled: true, ranges: [{ open: 'x', close: '21:00' }] }) }, null],
  ])('%s: su salida menos lo que tarda, y se registra', async (_caso, c, aviso) => {
    expect(await espera(c)).toMatchObject({ sale: a('08:45'), aviso, hoy: { empieza: a('08:00'), salida: a('09:00') } })
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('la reserva ya no existe: toca ya', async () => {
    const e = (await esperasDeSalida(base([]).db, [fila()], a('07:55'))).get('f1')!
    expect(e).toEqual({ sale: null, hoy: undefined, aviso: null, devuelta: false })
    expect(tocaPreparar(e, a('07:55'))).toBe(true)
  })

  it('toca justo a su hora, ni un segundo antes', async () => {
    const e = await espera({})
    expect([new Date(a('08:45').getTime() - 1000), a('08:45'), a('09:20')].map(t => tocaPreparar(e, t))).toEqual([false, true, true])
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string | null]>([
    ['devolución en parte', {}, { conDevolucion: true }, DEVOLUCION],
    ['devuelta completa: ya no se prepara, sin aviso', {}, { conDevolucion: true, devuelta: true }, null],
    ['cancelada y con devolución: los dos', { enPie: false }, { conDevolucion: true }, `${CANCELADA} · ${DEVOLUCION}`],
  ])('aviso · %s', async (_caso, c, v, aviso) => {
    expect(await espera(c, a('07:55'), v)).toMatchObject({ sale: a('08:45'), aviso, devuelta: v.devuelta ?? false })
  })

  it('dos negocios en la misma página: cada uno con su zona y su preparación, en dos lecturas', async () => {
    const { db, $queryRaw } = base(
      // Las 19:30 de aquí son las 17:30 de allá: su barra (de 7:00 a 21:00) sí alcanza; la de aquí ya no.
      [
        clase({ empieza: a('20:00'), salida: a('21:00') }),
        clase({ id: 'f2', empieza: a('20:00'), salida: a('21:00'), timezone: 'America/Tijuana', prepMinutes: 5 }),
      ],
      [venta(), venta({ orderId: 'o2', conDevolucion: true })],
    )
    const esperas = await esperasDeSalida(db, [fila(1), fila(2)], a('19:30'))
    expect(Object.fromEntries(esperas)).toMatchObject({
      f1: { sale: null, aviso: CAMBIO_DE_HORA },
      f2: { sale: a('20:55'), aviso: DEVOLUCION },
    })
    expect($queryRaw).toHaveBeenCalledTimes(2)
  })

  it('una con la zona rota no tumba a las demás', async () => {
    const { db } = base([clase({ timezone: 'Marte/Olimpo' }), clase({ id: 'f2' })])
    const esperas = await esperasDeSalida(db, [fila(1), fila(2)], a('07:55'))
    expect([esperas.get('f1')?.sale, esperas.get('f2')?.sale]).toEqual([a('08:45'), a('08:45')])
  })

  it('si la base falla, falla: la siguiente pasada reintenta', async () => {
    const $queryRaw = jest.fn().mockRejectedValue(new Error('sin base'))
    await expect(esperasDeSalida({ $queryRaw } as unknown as Prisma.TransactionClient, [fila()], a('07:55'))).rejects.toThrow('sin base')
  })

  it('un folio sin salida no está en el mapa y no pregunta nada', async () => {
    const { db, $queryRaw } = base([])
    expect(await esperasDeSalida(db, [{ ...fila(), salidaDeReservaId: null }], a('07:55'))).toEqual(new Map())
    expect($queryRaw).not.toHaveBeenCalled()
  })
})
