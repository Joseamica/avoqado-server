/** Shake al salir (hz:a5bfc2b4:D1), Bloque 2: ¿a qué hora sale lo ya pagado, y con qué aviso? Aquí la cuenta; la base, en `salida.proyeccion`. */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import {
  esperaSuHora,
  esperasDeSalida,
  notaDeSalida,
  textoParaLaBarra,
  tocaAlPagar,
  tocaPreparar,
  type AvisoDeSalida,
} from '@/services/online-ordering/salida/tocaPreparar'

const TZ = 'America/Mexico_City'
/** Martes 22-dic-2026 a esa hora en la Ciudad de México; `dia` 23 = miércoles. */
const a = (hora: string, dia = 22) => new Date(`2026-12-${dia}T${hora}:00-06:00`)
const semana = (dia: unknown) =>
  Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [d, dia]))
const barra = (open: string, close: string) => semana({ enabled: true, ranges: [{ open, close }] })

/** Lo que la base contesta de su clase: en pie, de 8:00 a 9:00, con la barra de 7:00 a 21:00 y 15 min de preparación. */
const clase = (extra: Record<string, unknown> = {}) => ({
  id: 'f1',
  clase: 'Yoga',
  customerId: 'c1',
  empieza: a('08:00'),
  salida: a('09:00'),
  enPie: true,
  canceladaEn: null,
  timezone: TZ,
  hours: barra('07:00', '21:00'),
  prepMinutes: 15,
  ...extra,
})
const venta = (extra: Record<string, unknown> = {}) => ({
  orderId: 'o1',
  devuelta: false,
  conCambio: false,
  ultimaDevolucion: null,
  pagadaEn: null,
  ...extra,
})
const fila = (n = 1) => ({ id: `f${n}`, venueId: `v${n}`, orderId: `o${n}`, salidaDeReservaId: `r${n}` })
const base = (clases: unknown[], ventas: unknown[] = [venta()]) => {
  const $queryRaw = jest.fn().mockResolvedValueOnce(clases).mockResolvedValueOnce(ventas)
  return { $queryRaw, db: { $queryRaw } as unknown as Prisma.TransactionClient }
}
const espera = async (c: Record<string, unknown>, v: Record<string, unknown> = {}) =>
  (await esperasDeSalida(base([clase(c)], [venta(v)]).db, [fila()])).get('f1')!

const de = (empieza: string, salida: string) => ({ empieza: a(empieza), salida: a(salida) })
const SE_DEVOLVIO = a('07:50')
const HORARIO_ROTO = semana({ enabled: true, ranges: [{ open: 'x', close: '21:00' }] })

describe('esperasDeSalida', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each<[string, Record<string, unknown>, Date, AvisoDeSalida[]]>([
    ['en pie: su salida menos lo que tarda', {}, a('08:45'), []],
    ['tarda 90 en una clase de 60: nunca antes de que empiece', { prepMinutes: 90 }, a('08:00'), []],
    [
      'la barra cierra justo a su salida: a su hora',
      { ...de('19:00', '20:00'), hours: barra('07:00', '20:00') },
      a('19:45'),
      ['BARRA_CERRADA'],
    ],
    ['sale 20 min antes del cierre: a su hora', de('19:40', '20:40'), a('20:25'), []],
    ['la barra abre a media clase: a su hora', { ...de('07:00', '08:00'), hours: barra('07:30', '21:00') }, a('07:45'), []],
    ['la barra abre justo a su salida: al abrir', { hours: barra('09:00', '21:00') }, a('09:00'), []],
    [
      'la barra abre después: al abrir, no a su salida',
      { ...de('06:00', '07:00'), hours: barra('10:00', '21:00') },
      a('10:00'),
      ['BARRA_CERRADA'],
    ],
    [
      'la barra ya cerró, y pagó un día antes: al abrir el día siguiente a su clase',
      de('22:00', '23:00'),
      a('07:00', 23),
      ['BARRA_CERRADA'],
    ],
    [
      'franja de madrugada: a las 00:45 sigue abierta la de ayer',
      { ...de('00:00', '01:00'), hours: barra('20:00', '02:00') },
      a('00:45'),
      [],
    ],
    [
      'franja de madrugada que ya cerró: al abrir esa noche',
      { ...de('02:00', '03:00'), hours: barra('20:00', '02:00') },
      a('20:00'),
      ['BARRA_CERRADA'],
    ],
    [
      // Tijuana, domingo 14-mar-2027: a las 02:00 PST el reloj salta a las 03:00 PDT.
      'su cierre de las 02:30 no existe ese día: a la 01:35 sigue abierta',
      {
        timezone: 'America/Tijuana',
        empieza: new Date('2027-03-14T00:30:00-08:00'),
        salida: new Date('2027-03-14T01:50:00-08:00'),
        hours: barra('00:00', '02:30'),
      },
      new Date('2027-03-14T01:35:00-08:00'),
      [],
    ],
    ['sin horario no hay restricción: a su hora', { hours: null }, a('08:45'), []],
    [
      'la barra no abre en 7 días: su salida, nunca sin fecha',
      { hours: semana({ enabled: false, ranges: [] }) },
      a('09:00'),
      ['BARRA_CERRADA'],
    ],
    ['cancelada: la hora que tenía', { enPie: false }, a('08:45'), ['CLASE_CANCELADA']],
    [
      'cancelada, con la barra cerrada a la hora que tenía: al abrir',
      { ...de('22:00', '23:00'), enPie: false },
      a('07:00', 23),
      ['CLASE_CANCELADA'],
    ],
  ])('%s', async (_caso, c, sale, avisos) => {
    const e = await espera(c)
    expect(e).toMatchObject({
      sale,
      avisos,
      devuelta: false,
      cancelada: c.enPie === false,
      hoy: { clase: 'Yoga', salida: c.salida ?? a('09:00') },
    })
    // Un día antes a mediodía, con la barra abierta: ninguna se adelanta.
    expect(tocaPreparar(e, a('12:00', 21))).toBe(false)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>, AvisoDeSalida[]]>([
    ['la zona no sirve', { timezone: 'Marte/Olimpo' }, []],
    ['la zona no sirve y está cancelada', { timezone: 'Marte/Olimpo', enPie: false }, ['CLASE_CANCELADA']],
    ['el horario está roto', { hours: HORARIO_ROTO }, []],
  ])('%s: su salida menos lo que tarda, y se registra', async (_caso, c, avisos) => {
    expect(await espera(c)).toMatchObject({
      sale: a('08:45'),
      avisos,
      cancelada: c.enPie === false,
      hoy: { empieza: a('08:00'), salida: a('09:00') },
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('la reserva o su clase ya no existen: toca ya', async () => {
    const e = (await esperasDeSalida(base([]).db, [fila()])).get('f1')!
    expect(e).toEqual({
      sale: null,
      hoy: undefined,
      avisos: [],
      devuelta: false,
      conCambio: false,
      cancelada: false,
      pagoAntes: false,
      ultimaDevolucion: null,
    })
    expect([tocaPreparar(e, a('07:55')), tocaAlPagar(e, a('07:55'))]).toEqual([true, true])
  })

  it('toca justo a su hora, ni un segundo antes', async () => {
    const e = await espera({})
    expect([new Date(a('08:45').getTime() - 1000), a('08:45'), a('09:20')].map(t => tocaPreparar(e, t))).toEqual([false, true, true])
  })

  it('su clase termina con la barra cerrada: si paga al salir toca ya; si pagó antes, al abrir', async () => {
    const e = await espera(de('22:00', '23:00'))
    expect([a('22:59'), a('23:00')].map(t => tocaAlPagar(e, t))).toEqual([false, true])
    expect([a('23:05'), a('07:00', 23)].map(t => tocaPreparar(e, t))).toEqual([false, true])
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>, boolean]>([
    ['cancelada', { enPie: false }, {}, true],
    ['cancelada, y su venta tiene una devolución', { enPie: false }, { ultimaDevolucion: SE_DEVOLVIO }, true],
    ['cancelada, y su venta se devolvió completa', { enPie: false }, { ultimaDevolucion: SE_DEVOLVIO, devuelta: true }, false],
    ['en pie', {}, {}, false],
    ['en pie, y su venta tiene una devolución', {}, { ultimaDevolucion: SE_DEVOLVIO }, false],
  ])('paga antes de su hora con su clase %s: ¿toca ya? Si pagó antes, siempre a la hora que tenía', async (_caso, c, v, toca) => {
    const e = await espera(c, v)
    expect(tocaAlPagar(e, a('07:55'))).toBe(toca)
    expect([a('08:44'), a('08:45')].map(t => tocaPreparar(e, t))).toEqual([false, true])
  })

  it.each<[string, Date | null, Date | null, boolean]>([
    ['pagó antes de que se cancelara', a('07:55'), a('08:05'), false],
    ['pagó cuando ya se había cancelado', a('08:10'), a('08:05'), true],
    ['pagó en ese mismo instante', a('08:05'), a('08:05'), true],
    ['no quedó a qué hora pagó', null, a('08:05'), true],
    ['no quedó a qué hora se canceló', a('07:55'), null, true],
  ])('cancelada y %s; el cobro sube a las 8:20: ¿toca ya?', async (_caso, pagadaEn, canceladaEn, toca) => {
    const e = await espera({ enPie: false, canceladaEn }, { pagadaEn })
    expect([a('08:20'), a('08:44'), a('08:45')].map(t => tocaAlPagar(e, t))).toEqual([toca, toca, true])
    expect(tocaPreparar(e, a('08:20'))).toBe(false)
  })

  it('pagó antes de que se cancelara, con la barra cerrada a su salida: en cuanto su clase habría terminado, toca ya', async () => {
    const e = await espera({ ...de('22:00', '23:00'), enPie: false, canceladaEn: a('08:05') }, { pagadaEn: a('07:55') })
    expect([a('22:59'), a('23:00')].map(t => tocaAlPagar(e, t))).toEqual([false, true])
  })

  it('la hora mira si se canceló, no los avisos', async () => {
    const e = await espera({ enPie: false })
    expect(tocaAlPagar({ ...e, avisos: [] }, a('07:55'))).toBe(true)
    expect(tocaAlPagar({ ...e, cancelada: false }, a('07:55'))).toBe(false)
  })

  it('con la barra abierta, al pagar toca a la misma hora que si pagó antes', async () => {
    const e = await espera({})
    for (const toca of [tocaAlPagar, tocaPreparar])
      expect([a('08:44'), a('08:45'), a('09:00'), a('09:20')].map(t => toca(e, t))).toEqual([false, true, true, true])
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>, AvisoDeSalida[]]>([
    ['devolución en parte', {}, { ultimaDevolucion: SE_DEVOLVIO }, ['CON_DEVOLUCION']],
    ['devuelta completa: ya no se prepara, nada que revisar', {}, { ultimaDevolucion: SE_DEVOLVIO, devuelta: true }, []],
    ['cancelada y devuelta completa: tampoco', { enPie: false }, { ultimaDevolucion: SE_DEVOLVIO, devuelta: true }, []],
    [
      'cancelada y con devolución: los dos, primero su clase',
      { enPie: false },
      { ultimaDevolucion: SE_DEVOLVIO },
      ['CLASE_CANCELADA', 'CON_DEVOLUCION'],
    ],
  ])('avisos · %s', async (_caso, c, v, avisos) => {
    expect(await espera(c, v)).toMatchObject({
      sale: a('08:45'),
      avisos,
      devuelta: v.devuelta ?? false,
      cancelada: c.enPie === false,
      ultimaDevolucion: SE_DEVOLVIO,
    })
  })

  it('dos negocios en la misma página: cada uno con su zona y su preparación, en dos lecturas', async () => {
    const { db, $queryRaw } = base(
      // Las 21:00 de aquí son las 19:00 de allá: su barra (de 7:00 a 21:00) sigue abierta; la de aquí ya cerró.
      [
        clase({ empieza: a('20:00'), salida: a('21:00') }),
        clase({ id: 'f2', empieza: a('20:00'), salida: a('21:00'), timezone: 'America/Tijuana', prepMinutes: 5 }),
      ],
      [venta(), venta({ orderId: 'o2', ultimaDevolucion: SE_DEVOLVIO })],
    )
    const esperas = await esperasDeSalida(db, [fila(1), fila(2)])
    expect(Object.fromEntries(esperas)).toMatchObject({
      f1: { sale: a('20:45'), avisos: ['BARRA_CERRADA'] },
      f2: { sale: a('20:55'), avisos: ['CON_DEVOLUCION'] },
    })
    expect($queryRaw).toHaveBeenCalledTimes(2)
  })

  it('una con la zona rota no tumba a las demás', async () => {
    const { db } = base([clase({ timezone: 'Marte/Olimpo' }), clase({ id: 'f2' })])
    const esperas = await esperasDeSalida(db, [fila(1), fila(2)])
    expect([esperas.get('f1')?.sale, esperas.get('f2')?.sale]).toEqual([a('08:45'), a('08:45')])
  })

  it('ilegible: un renglón de error por negocio en cada lectura, no uno por pedido', async () => {
    const rota = { timezone: 'Marte/Olimpo' }
    await esperasDeSalida(base([clase(rota), clase({ id: 'f2', ...rota }), clase({ id: 'f3', ...rota })]).db, [
      fila(1),
      { ...fila(2), venueId: 'v1' },
      fila(3),
    ])
    await esperasDeSalida(base([clase(rota)]).db, [fila(1)])
    expect((logger.error as jest.Mock).mock.calls.map(c => c[1].venueId)).toEqual(['v1', 'v3', 'v1'])
  })

  it('si la base falla, falla: la siguiente pasada reintenta', async () => {
    const $queryRaw = jest.fn().mockRejectedValue(new Error('sin base'))
    await expect(esperasDeSalida({ $queryRaw } as unknown as Prisma.TransactionClient, [fila()])).rejects.toThrow('sin base')
  })

  it('un folio sin salida no está en el mapa y no pregunta nada', async () => {
    const { db, $queryRaw } = base([])
    expect(await esperasDeSalida(db, [{ ...fila(), salidaDeReservaId: null }])).toEqual(new Map())
    expect($queryRaw).not.toHaveBeenCalled()
  })
})

describe('esperaSuHora', () => {
  const pedido = { ...fila(), arrivedAt: null }

  it('pagado y sin soltar: espera hasta que toque al pagar', async () => {
    const espera = (hora: string, c: Record<string, unknown> = {}) => esperaSuHora(base([clase(c)]).db, pedido, a(hora))
    expect([await espera('08:44'), await espera('08:45')]).toEqual([true, false])
    // Con la barra cerrada sale al abrir; pero si su clase ya terminó, alguien le está cobrando: toca ya.
    expect([await espera('22:59', de('22:00', '23:00')), await espera('23:00', de('22:00', '23:00'))]).toEqual([true, false])
    expect(await espera('07:55', { enPie: false })).toBe(false) // su clase se canceló: tampoco espera
  })

  it.each<[string, Partial<Parameters<typeof esperaSuHora>[1]>]>([
    ['el que no es de salida', { salidaDeReservaId: null }],
    ['el que «aceptar» ya soltó', { arrivedAt: a('08:45') }],
  ])('%s no espera, y no se lee nada', async (_caso, extra) => {
    const { db, $queryRaw } = base([clase()])
    expect(await esperaSuHora(db, { ...pedido, ...extra }, a('07:55'))).toBe(false)
    expect($queryRaw).not.toHaveBeenCalled()
  })
})

it.each<[string, AvisoDeSalida[], string | null]>([
  ['uno solo', ['BARRA_CERRADA'], 'Su clase termina con la barra cerrada: confirma antes de preparar'],
  [
    'dos juntos',
    ['CLASE_CANCELADA', 'CON_DEVOLUCION'],
    'Clase cancelada: confirma antes de preparar · Tiene devolución: revisa qué se prepara',
  ],
  ['ninguno', [], null],
])('textoParaLaBarra · %s', (_caso, avisos, texto) => expect(textoParaLaBarra(avisos)).toBe(texto))

describe('notaDeSalida', () => {
  const NOTA = 'Sin nuez'
  const CANCELADA = 'Clase cancelada: confirma antes de preparar'
  const EN_PARTE = 'Tiene devolución: revisa qué se prepara'

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['nada que revisar: sólo la hora', {}, {}, 'Para la salida de las 09:00'],
    ['cancelada: el aviso, y la hora que tenía', { enPie: false }, {}, `${CANCELADA} · Para la salida de las 09:00`],
    [
      'cancelada y con devolución: los dos avisos antes que la hora',
      { enPie: false },
      { ultimaDevolucion: SE_DEVOLVIO },
      `${CANCELADA} · ${EN_PARTE} · Para la salida de las 09:00`,
    ],
    ['en otra zona: la hora del negocio', { timezone: 'America/Cancun' }, {}, 'Para la salida de las 10:00'],
    ['de noche: en 24 horas, como el horario de la tienda', de('19:00', '20:00'), {}, 'Para la salida de las 20:00'],
    ['el horario está roto: su hora sí se sabe', { hours: HORARIO_ROTO }, {}, 'Para la salida de las 09:00'],
    ['la zona no sirve: el aviso sin la hora', { timezone: 'Marte/Olimpo', enPie: false }, {}, CANCELADA],
  ])('soltado a su hora · %s; su nota va al final, y sin nota no sobra nada', async (_caso, c, v, delante) => {
    const e = await espera(c, v)
    expect([NOTA, null].map(nota => notaDeSalida(e, e.sale, nota))).toEqual([`${delante} · ${NOTA}`, delante])
  })

  it('la hora sólo si se soltó a su hora: con «Preparar ya», un segundo antes, ella ya está ahí', async () => {
    const e = await espera({ enPie: false })
    expect([new Date(a('08:45').getTime() - 1000), null].map(solto => notaDeSalida(e, solto, NOTA))).toEqual([
      `${CANCELADA} · ${NOTA}`,
      `${CANCELADA} · ${NOTA}`,
    ])
    expect(notaDeSalida(await espera({}), a('07:55'), null)).toBeNull()
  })

  it('devuelta completa: si ya se había soltado, el aviso como en la parcial; mientras espera no se prepara y no hay nada que revisar', async () => {
    const e = await espera({}, { ultimaDevolucion: SE_DEVOLVIO, devuelta: true })
    expect([a('08:45'), a('07:55'), null].map(solto => notaDeSalida(e, solto, NOTA))).toEqual([
      `${EN_PARTE} · Para la salida de las 09:00 · ${NOTA}`,
      `${EN_PARTE} · ${NOTA}`,
      NOTA,
    ])
  })

  it.each<[string, Record<string, unknown>, Date, string]>([
    ['el mismo día', de('19:00', '20:00'), a('19:45'), 'Para la salida de las 20:00'],
    ['sube a la mañana siguiente', de('19:00', '20:00'), a('07:00', 23), 'Para la salida del martes 22 a las 20:00'],
    // 17:55 aquí ya son las 23:55 en UTC, y su salida de las 18:10 cae en el día siguiente de allá.
    ['otro día en UTC, el mismo en el negocio', de('17:00', '18:10'), a('17:55'), 'Para la salida de las 18:10'],
  ])('si sale otro día, el papel dice de qué día es · %s', async (_caso, c, solto, texto) => {
    expect(notaDeSalida(await espera(c), solto, null)).toBe(texto)
  })

  it('con la barra cerrada a su salida, sale al abrir al otro día y dice de cuál es', async () => {
    const e = await espera(de('22:00', '23:00'))
    expect(notaDeSalida(e, e.sale, null)).toBe(
      'Su clase termina con la barra cerrada: confirma antes de preparar · Para la salida del martes 22 a las 23:00',
    )
  })

  it('su reserva ya no existe, o no es de salida: la nota tal cual', async () => {
    const yaNoExiste = (await esperasDeSalida(base([]).db, [fila()])).get('f1')
    for (const e of [yaNoExiste, undefined]) expect([NOTA, null].map(nota => notaDeSalida(e, a('08:45'), nota))).toEqual([NOTA, null])
    expect(notaDeSalida(undefined, a('08:45'), '')).toBe('') // la de un folio normal, ni un carácter distinta
  })
})
