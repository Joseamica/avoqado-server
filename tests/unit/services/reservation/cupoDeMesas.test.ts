import { cupoDeMesas, type MesaDelSalon, type ReservaDeMesa } from '@/services/reservation/cupoDeMesas'

/**
 * hz:dfe25992:D22 · «¿caben todos a la vez?». Los casos con nombre son los de las dos auditorías de la promesa; las noches al azar se
 * comparan contra una fuerza bruta escrita aparte (`sinMesa`), que prueba todas las formas de sentar a la gente.
 */
type Consulta = Omit<ReservaDeMesa, 'id'> & { id?: string }

const cabe = (mesas: MesaDelSalon[], reservas: ReservaDeMesa[], nueva: Consulta) => cupoDeMesas(mesas, reservas)({ id: 'nueva', ...nueva })
const seCruzan = (a: Consulta, b: Consulta) => a.inicio < b.fin && b.inicio < a.fin
const MIN = 60_000

let folio = 0
beforeEach(() => {
  folio = 0
})
/** Una reserva de `min` minutos que empieza a las `hhmm`. */
const h = (hhmm: string, personas: number, extra: { mesa?: string } = {}, min = 60): ReservaDeMesa => {
  const [hora, minuto] = hhmm.split(':').map(Number)
  const inicio = (hora * 60 + minuto) * MIN
  return { id: String(++folio).padStart(4, '0'), inicio, fin: inicio + min * MIN, personas, ...extra }
}
const mesas = (...capacidades: number[]): MesaDelSalon[] => capacidades.map((capacity, i) => ({ id: `m${i}`, capacity }))

describe('cupoDeMesas · casos con nombre', () => {
  const m24 = [
    { id: 'dos', capacity: 2 },
    { id: 'cuatro', capacity: 4 },
  ]
  const m44 = [
    { id: 'a', capacity: 4 },
    { id: 'b', capacity: 4 },
  ]
  const una = [{ id: 'x', capacity: 4 }]
  const m446 = mesas(4, 4, 6)

  const casos: Array<[string, MesaDelSalon[], () => ReservaDeMesa[], () => ReservaDeMesa, boolean]> = [
    ['r1 #1 · quien se cambia a una hora en que caben todos, puede', m24, () => [h('19:30', 2), h('20:00', 4)], () => h('19:00', 2), true],
    [
      'r1 #1 · y el siguiente grupo ya no cabe a las 20:00',
      m24,
      () => [h('19:00', 2), h('19:30', 2), h('20:00', 4)],
      () => h('20:00', 2),
      false,
    ],
    [
      'r1 #1 · se canceló la de las 19:00 y a las 20:30 no hay para uno más',
      m24,
      () => [h('19:30', 2), h('20:00', 2), h('20:30', 4)],
      () => h('20:30', 2),
      false,
    ],
    [
      'r1 #1 · dos grupos de 2 que no se estorban no le quitan la mesa a 4',
      m24,
      () => [h('19:00', 2), h('19:30', 2)],
      () => h('20:00', 4),
      true,
    ],
    [
      'r1 #3 · conservar la mesa de 4 dejaría fuera al grupo de 4',
      m24,
      () => [h('21:00', 4)],
      () => h('21:00', 2, { mesa: 'cuatro' }),
      false,
    ],
    ['r1 #3 · soltándola sí cabe', m24, () => [h('21:00', 4)], () => h('21:00', 2), true],
    ['r1 #3 · si no estorba, la conserva', m24, () => [h('21:00', 2)], () => h('21:00', 2, { mesa: 'cuatro' }), true],
    [
      'r1 #7 · la mesa que le pusieron ya no existe: su grupo sigue contando',
      una,
      () => [h('20:00', 2, { mesa: 'archivada' })],
      () => h('20:00', 2),
      false,
    ],
    ['justo cuando se desocupa', una, () => [h('19:00', 2)], () => h('20:00', 4), true],
    ['un minuto antes de que se desocupe, no', una, () => [h('19:01', 2)], () => h('20:00', 4), false],
    ['12 personas toman las tres mesas', m446, () => [h('19:00', 12)], () => h('19:00', 2), false],
    ['8 personas toman dos y queda una', m446, () => [h('19:00', 8)], () => h('19:00', 2), true],
    ['40 personas en un salón de 14 no cierran la hora siguiente', m446, () => [h('19:00', 40)], () => h('20:00', 2), true],
    ['en línea nadie junta mesas', m446, () => [], () => h('19:00', 7), false],
    ['sin mesas no cabe nadie', [], () => [], () => h('19:00', 2), false],
    [
      'RECEPCIÓN sentó a uno de más: a las 20:00 queda una mesa',
      m44,
      () => [h('19:00', 4), h('19:00', 4), h('19:30', 4)],
      () => h('20:00', 4),
      true,
    ],
    ['… y con otra a las 20:00 ya no', m44, () => [h('19:00', 4), h('19:00', 4), h('19:30', 4), h('20:00', 4)], () => h('20:00', 4), false],
    [
      'los 5 de las 21:00 esperan la mesa grande hasta las 21:45: la chica no se vende mientras, porque ya son tres grupos en dos mesas',
      mesas(4, 6),
      () => [h('18:30', 4, { mesa: 'm0' }, 90), h('19:45', 3, {}, 120), h('21:00', 5, {}, 120)],
      () => h('20:45', 4),
      false,
    ],
    [
      '… y antes de que empiecen a esperar, sí',
      mesas(4, 6),
      () => [h('18:30', 4, { mesa: 'm0' }, 90), h('19:45', 3, {}, 120), h('21:00', 5, {}, 120)],
      () => h('20:00', 4),
      true,
    ],
    [
      'r3 #6 · la mesa de la reserva de las 19:30 sigue con otra gente hasta las 20:00: ese grupo necesita la otra',
      m44,
      () => [h('18:00', 4, { mesa: 'a' }, 120), h('19:30', 4, { mesa: 'a' }, 120)],
      () => h('19:30', 4, {}, 120),
      false,
    ],
    [
      '… y a las 21:30, cuando ya se fueron todos, sí queda',
      m44,
      () => [h('18:00', 4, { mesa: 'a' }, 120), h('19:30', 4, { mesa: 'a' }, 120)],
      () => h('21:30', 4, {}, 120),
      true,
    ],
    [
      '… y a las 20:30 la que se desocupó es «a», la que RECEPCIÓN le había puesto (r4 A)',
      m44,
      () => [h('18:00', 4, { mesa: 'a' }, 120), h('19:30', 4, { mesa: 'a' }, 120)],
      () => h('20:30', 4, { mesa: 'a' }),
      true,
    ],
    [
      '… y «b» no: ahí se sentaron',
      m44,
      () => [h('18:00', 4, { mesa: 'a' }, 120), h('19:30', 4, { mesa: 'a' }, 120)],
      () => h('20:30', 4, { mesa: 'b' }),
      false,
    ],
    ['un mediodía pasado de gente no decide la noche', m44, () => [h('13:00', 4), h('13:00', 4), h('13:00', 4)], () => h('20:00', 4), true],
    [
      'una cena pasada de gente no cierra la comida',
      m44,
      () => [h('14:00', 4), h('20:00', 4), h('20:00', 4), h('20:00', 4)],
      () => h('14:00', 4),
      true,
    ],
    [
      'r2 #1 · a las 22:00 serían tres grupos en dos mesas',
      m44,
      () => [h('19:30', 4, {}, 90), h('20:00', 4, {}, 90), h('20:00', 4), h('21:00', 2, {}, 90), h('22:00', 4, { mesa: 'a' })],
      () => h('21:30', 4),
      false,
    ],
    ['r2 #2 · 12 personas con UNA mesa puesta llenan el salón', m446, () => [h('20:00', 12, { mesa: 'm0' })], () => h('20:00', 4), false],
    ['r2 #2 · 9 toman la suya y la de 6; queda una de 4', m446, () => [h('20:00', 9, { mesa: 'm0' })], () => h('20:00', 4), true],
    ['5 en una mesa de 4 siguen siendo una mesa', m446, () => [h('20:00', 5, { mesa: 'm0' })], () => h('20:00', 6), true],
    [
      '8 en una de 4 tienen juntas las dos de 4: queda la de 10',
      mesas(4, 4, 10),
      () => [h('20:00', 8, { mesa: 'm0' })],
      () => h('20:00', 10),
      true,
    ],
    [
      '… y con ella ocupada ya no hay para 4',
      mesas(4, 4, 10),
      () => [h('20:00', 8, { mesa: 'm0' }), h('20:00', 10)],
      () => h('20:00', 4),
      false,
    ],
    ['7 en un salón de 2, 4 y 6 toman la de 6 y la de 2', mesas(2, 4, 6), () => [h('20:00', 7)], () => h('20:00', 4), true],
    ['r2 #2 · un grupo más grande que toda mesa no se acomoda solo', m446, () => [], () => h('20:00', 12), false],
    ['una mesa que ya no existe no se puede dar', una, () => [], () => h('20:00', 2, { mesa: 'archivada' }), false],
  ]

  it.each(casos)('%s', (_nombre, salon, reservas, nueva, esperado) => {
    expect(cabe(salon, reservas(), nueva())).toBe(esperado)
  })

  it('r2 #1 · con RECEPCIÓN pasada a las 20:30, sólo se cierra el rato en que no caben', () => {
    const panel = [h('20:00', 4), h('20:00', 4), h('20:30', 4, { mesa: 'a' })]
    const horas = ['19:00', '19:15', '20:00', '20:30', '20:45', '21:00', '21:15']
    expect(horas.map(x => cabe(m44, panel, h(x, 4)))).toEqual([true, false, false, false, false, true, true])
  })
})

it('r5 #5 · quien no alcanza mesa sólo cierra hasta la hora en que ya se habría ido', () => {
  const cabeDos = cupoDeMesas(mesas(4, 2), [h('18:00', 4, {}, 120), h('19:00', 4, { mesa: 'm0' }, 120)])
  expect(['19:45', '20:00', '20:30'].map(hora => cabeDos({ ...h(hora, 2), id: '' }))).toEqual([false, true, true])
})

describe('cupoDeMesas · noches medidas (auditoría del código r2)', () => {
  const idMesa = (i: number | string) => `m${String(i).padStart(2, '0')}`
  const salonDe = (...capacidades: number[]) => capacidades.map((capacity, i) => ({ id: idMesa(i), capacity }))
  /** `cuarto/cuartos/personas/mesa`: el cuarto de hora en que empieza desde las 16:00, cuántos dura, y su mesa puesta o `-`. */
  const deLaNoche = (filas: string): ReservaDeMesa[] =>
    filas.split(' ').map((fila, i) => {
      const [cuarto, dura, personas, mesa] = fila.split('/')
      const inicio = (960 + 15 * +cuarto) * MIN
      return {
        id: `r${100 + i}`,
        inicio,
        fin: inicio + 15 * +dura * MIN,
        personas: +personas,
        ...(mesa === '-' ? {} : { mesa: idMesa(mesa) }),
      }
    })

  it('#5 · una hora contesta lo mismo sola que en la lista del día', () => {
    const salon = salonDe(2, 4, 4, 6, 2, 4, 4, 6)
    const reservas = deLaNoche(
      '2/6/1/3 3/6/2/0 8/6/3/1 8/6/4/2 10/6/3/7 16/6/2/5 3/6/4/- 6/6/1/- 7/6/2/- 8/6/4/- 9/6/3/- 12/6/1/- 13/6/1/- 14/6/4/- 15/6/3/- 16/6/4/- 17/6/2/- 18/6/6/-',
    )
    const lista = cupoDeMesas(salon, reservas)
    expect(lista({ ...h('20:15', 4, {}, 90), id: '' })).toBe(false)
    expect(lista({ ...h('20:30', 4, {}, 90), id: '' })).toBe(true) // antes: false, porque la de las 20:15 se había gastado los intentos
  })

  it('#6 · con 26 reservas en la tarde, la hora en que ya sólo queda un grupo sigue saliendo', () => {
    const salon = salonDe(6, 2, 2, 4, 2, 2, 4, 4, 4, 6, 6, 4)
    const reservas = deLaNoche(
      '6/6/5/- 7/8/1/- 19/8/5/- 10/6/1/- 1/8/1/- 3/6/6/- 17/6/4/- 6/6/5/- 12/8/1/- 17/8/1/0 10/8/1/- 14/6/2/- 19/6/6/- 13/8/2/- 1/8/2/- 11/8/1/- 2/6/4/3 16/8/3/- 6/8/1/- 12/6/4/- 14/6/3/- 19/6/2/- 6/6/4/6 14/6/1/- 17/6/2/- 10/6/2/7',
    )
    const tarde = h('22:15', 2, {}, 90)
    expect(reservas.filter(r => seCruzan(r, tarde))).toHaveLength(1) // de 12 mesas
    expect(cabe(salon, reservas, tarde)).toBe(true)
  })
})

it('r3 #7 · en 108 mesas, un grupo de más a las 18:30 no cierra la noche: a las 20:00 ya se desocuparon', () => {
  const salon = mesas(...Array(54).fill(2), ...Array(54).fill(4))
  const turno = (hhmm: string, personas: number) => Array.from({ length: 54 }, () => h(hhmm, personas, {}, 120))
  const panel = [...turno('17:00', 2), ...turno('18:00', 4), h('18:30', 4, {}, 120), h('20:00', 2, {}, 120), h('21:30', 2, {}, 120)]
  expect(['19:00', '20:00', '20:30', '22:00'].map(x => cabe(salon, panel, h(x, 2, {}, 120)))).toEqual([false, true, true, true])
})

it.each([
  ['60 mesas', 30],
  ['108 mesas', 54],
])('r4 E · en %s, con las cuentas abiertas a distintos minutos, un turno pasado tampoco cierra el resto de la noche', (_, n) => {
  const salon = mesas(...Array(n).fill(2), ...Array(n).fill(4))
  /** Sentados ahora (18:05) en la mesa `m`, hasta esa hora. */
  const sentados = (m: number, hasta: number, personas: number) => h('18:05', personas, { mesa: `m${m}` }, hasta)
  const panel = [
    ...Array.from({ length: n }, (_, i) => sentados(i, 30 + (i % 22), 2)),
    ...Array.from({ length: 4 }, (_, i) => sentados(n + i, 70 + i, 4)),
    ...Array.from({ length: n }, () => h('18:30', 4, {}, 120)),
    h('20:00', 2, {}, 120),
    h('21:30', 2, {}, 120),
  ]
  expect(['19:00', '20:30', '22:00'].map(x => cabe(salon, panel, h(x, 2, {}, 120)))).toEqual([false, true, true])
})

describe('cupoDeMesas · noches al azar contra fuerza bruta', () => {
  let semilla = 11
  const azar = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648
  const de = <T>(lista: T[]): T => lista[Math.floor(azar() * lista.length)]
  const TAMANOS = [1, 2, 2, 2, 2, 2, 3, 3, 4, 4, 4, 4, 5, 6, 6, 8]
  const DURACIONES = [60, 90, 90, 120]
  const SALON = mesas(2, 2, 2, 4, 4, 4, 6, 8)
  const cuarto = (n: number) => (1080 + 15 * n) * MIN
  const pide = (): ReservaDeMesa => {
    const inicio = cuarto(Math.floor(azar() * 16))
    return { id: String(++folio).padStart(4, '0'), inicio, fin: inicio + de(DURACIONES) * MIN, personas: de(TAMANOS) }
  }

  beforeEach(() => {
    semilla = 11
  })

  /** La verdad: a cuántos grupos no se les puede dar mesa, probando todas las formas. No usa nada de la cuenta. */
  function sinMesa(reservas: ReservaDeMesa[]): number {
    const en = new Map(SALON.map(m => [m.id, reservas.filter(r => r.mesa === m.id)]))
    const sueltas = reservas.filter(r => !r.mesa).sort((a, b) => a.inicio - b.inicio)
    let mejor = sueltas.length
    const ir = (i: number, fuera: number): void => {
      if (fuera >= mejor) return
      if (i === sueltas.length) {
        mejor = fuera
        return
      }
      const r = sueltas[i]
      const vistas = new Set<string>()
      for (const m of SALON) {
        const suyas = en.get(m.id)!
        const huella = `${m.capacity}:${suyas
          .filter(o => o.fin > r.inicio)
          .map(o => `${o.inicio}-${o.fin}`)
          .sort()}`
        if (m.capacity < r.personas || vistas.has(huella) || suyas.some(o => seCruzan(o, r))) continue
        vistas.add(huella)
        suyas.push(r)
        ir(i + 1, fuera)
        suyas.splice(suyas.indexOf(r), 1)
        if (mejor <= fuera) return
      }
      ir(i + 1, fuera + 1)
    }
    ir(0, 0)
    return mejor
  }

  /** Una noche llena: reservas en línea y llamadas que RECEPCIÓN sienta en una mesa que la lista del panel le enseñó libre. */
  function noche(intentos: number, porTelefono: number): ReservaDeMesa[] {
    const reservas: ReservaDeMesa[] = []
    for (let i = 0; i < intentos; i++) {
      const nueva = pide()
      const queda = cupoDeMesas(SALON, reservas)
      if (azar() < porTelefono) {
        const mesa = SALON.find(m => m.capacity >= nueva.personas && queda({ ...nueva, mesa: m.id }))
        if (mesa) reservas.push({ ...nueva, mesa: mesa.id })
      } else if (queda(nueva)) reservas.push(nueva)
    }
    return reservas
  }

  it('si nadie se pasa, nadie se queda sin mesa: con cancelaciones, cambios de hora y mesas puestas a mano', () => {
    let cambios = 0
    for (let k = 0; k < 250; k++) {
      let reservas: ReservaDeMesa[] = []
      for (let i = 0; i < 30; i++) {
        const nueva = pide()
        if (cabe(SALON, reservas, nueva)) reservas.push(nueva)
        const suerte = azar()
        const r = reservas[Math.floor(azar() * reservas.length)]
        const otras = reservas.filter(o => o !== r)
        if (!r) continue
        if (suerte < 0.08) reservas = otras
        else if (suerte < 0.2) {
          // «Cambiar horario»: conserva su mesa si puede; si no, la suelta
          const inicio = cuarto(Math.floor(azar() * 16))
          const movida = { ...r, inicio, fin: inicio + r.fin - r.inicio }
          const conserva = !!movida.mesa && cabe(SALON, otras, movida)
          const suelta = { ...movida, mesa: undefined }
          if (conserva || cabe(SALON, otras, suelta)) {
            reservas = [...otras, conserva ? movida : suelta]
            cambios++
          }
        } else if (!r.mesa && suerte < 0.3) {
          const queda = cupoDeMesas(SALON, otras)
          const mesa = SALON.find(m => m.capacity >= r.personas && queda({ ...r, mesa: m.id }))
          if (mesa) reservas = [...otras, { ...r, mesa: mesa.id }]
        }
      }
      expect(sinMesa(reservas)).toBe(0)
    }
    expect(cambios).toBeGreaterThan(100)
  })

  it('ninguna hora ni mesa «de más», y casi ninguna de menos', () => {
    let salen = 0
    let caben = 0
    for (let k = 0; k < 25; k++) {
      const reservas = noche(20, 0.4)
      expect(sinMesa(reservas)).toBe(0)
      const queda = cupoDeMesas(SALON, reservas)
      for (const personas of [2, 4]) {
        for (let i = 0; i < 16; i += 2) {
          const nueva: ReservaDeMesa = { id: 'zz', inicio: cuarto(i), fin: cuarto(i) + 90 * MIN, personas }
          for (const mesa of [undefined, ...SALON.filter(m => m.capacity >= personas).map(m => m.id)]) {
            const consulta = { ...nueva, mesa }
            const verdad = !reservas.some(r => mesa && r.mesa === mesa && seCruzan(r, consulta)) && sinMesa([...reservas, consulta]) === 0
            const dice = queda(consulta)
            if (dice) expect(verdad).toBe(true)
            salen += Number(dice)
            caben += Number(verdad)
          }
        }
      }
    }
    expect(caben).toBeGreaterThan(500)
    expect(salen / caben).toBeGreaterThan(0.9)
  })

  it('con RECEPCIÓN pasada: si la hora sale, mientras ese grupo está sentado nadie se queda sin mesa', () => {
    let salen = 0
    let caben = 0
    for (let k = 0; k < 12; k++) {
      const reservas = [...noche(16, 0.4), ...Array.from({ length: 5 }, pide)]
      const queda = cupoDeMesas(SALON, reservas)
      for (const personas of [2, 4]) {
        for (let i = 0; i < 20; i += 2) {
          const nueva: ReservaDeMesa = { id: 'zz', inicio: cuarto(i), fin: cuarto(i) + 90 * MIN, personas }
          const enSuRato = reservas
            .filter(r => seCruzan(r, nueva))
            .map(r => ({ ...r, inicio: Math.max(r.inicio, nueva.inicio), fin: Math.min(r.fin, nueva.fin) }))
          const verdad = sinMesa([...enSuRato, nueva]) === 0
          const dice = queda(nueva)
          if (dice) expect(verdad).toBe(true)
          salen += Number(dice)
          caben += Number(verdad)
        }
      }
    }
    expect(caben).toBeGreaterThan(60)
    expect(salen / caben).toBeGreaterThan(0.85) // y casi ninguna de menos
  })

  it('una noche que sí cabe por construcción: a quien ya tiene lugar se le vuelve a dar', () => {
    for (let k = 0; k < 60; k++) {
      const reservas: ReservaDeMesa[] = []
      for (const m of SALON) {
        for (let cuartos = Math.floor(azar() * 6); cuartos < 16; ) {
          const min = de(DURACIONES)
          if (azar() < 0.8) {
            const personas = Math.max(1, m.capacity - Math.floor(azar() * 2))
            const inicio = cuarto(cuartos)
            reservas.push({
              id: String(++folio).padStart(4, '0'),
              inicio,
              fin: inicio + min * MIN,
              personas,
              ...(azar() < 0.2 ? { mesa: m.id } : {}),
            })
            cuartos += min / 15 + Math.floor(azar() * 2)
          } else cuartos += 1 + Math.floor(azar() * 4)
        }
      }
      const quien = de(reservas)
      const otras = reservas.filter(r => r !== quien)
      expect(cabe(SALON, otras, quien)).toBe(true)
    }
  })

  it('dos mesas iguales que nadie tiene puestas contestan lo mismo: la lista del personal no enseña una sí y su gemela no', () => {
    let comparadas = 0
    for (let k = 0; k < 40; k++) {
      const reservas = noche(24, 0.15)
      const queda = cupoDeMesas(SALON, reservas)
      for (const capacity of [2, 4]) {
        const iguales = SALON.filter(m => m.capacity === capacity && !reservas.some(r => r.mesa === m.id))
        if (iguales.length < 2) continue
        for (let i = 0; i < 16; i++) {
          const dicen = iguales.map(m => queda({ id: 'zz', inicio: cuarto(i), fin: cuarto(i) + 90 * MIN, personas: 2, mesa: m.id }))
          expect(new Set(dicen).size).toBe(1)
          comparadas++
        }
      }
    }
    expect(comparadas).toBeGreaterThan(300)
  })

  it('la misma respuesta sin importar el orden en que llegan las filas', () => {
    for (let k = 0; k < 60; k++) {
      // La mitad de las noches, con RECEPCIÓN pasada: ahí también tiene que contestar igual
      const reservas = [...noche(24, 0.3), ...(k % 2 ? [pide(), pide(), pide()] : [])]
      const revueltas = [...reservas].map(r => [azar(), r] as const).sort((a, b) => a[0] - b[0])
      const respuestas = (filas: ReservaDeMesa[], salon: MesaDelSalon[]) => {
        const queda = cupoDeMesas(salon, filas)
        return Array.from({ length: 16 }, (_, i) =>
          [2, 4, 6].map(personas => queda({ id: 'zz', inicio: cuarto(i), fin: cuarto(i) + 90 * MIN, personas })),
        )
      }
      expect(
        respuestas(
          revueltas.map(([, r]) => r),
          [...SALON].reverse(),
        ),
      ).toEqual(respuestas(reservas, SALON))
    }
  })
})

// Auditoría del código r1 #6: el panel y el POS preguntan mesa por mesa y hora por hora, y mientras tanto el SERVIDOR no atiende a nadie más.
it('la lista del personal en un salón de 60 mesas lleno no repite la cuenta por cada mesa (mide trabajo, no tiempo)', () => {
  let lecturas = 0
  const salon = Array.from({ length: 60 }, (_, i) => ({
    id: `m${String(i).padStart(2, '0')}`,
    get capacity() {
      lecturas++
      return [2, 4, 4, 6][i % 4]
    },
  }))
  const reservas = ['18:00', '20:00', '22:00'].flatMap(hora => salon.map(m => h(hora, m.capacity, {}, 120)))
  const queda = cupoDeMesas(salon, reservas)
  lecturas = 0
  const horas = ['17:00', '17:30', '18:00', '18:30', '19:00', '19:30', '20:00', '20:30', '21:00', '21:30', '22:00', '22:30']
  const libres = horas.flatMap(x => salon.filter(m => queda({ ...h(x, 2, {}, 60), mesa: m.id })))
  expect(libres).toHaveLength(60) // sólo a las 17:00
  expect(lecturas).toBeLessThan(400_000) // antes: 1,633,500
})

describe('cupoDeMesas · los intentos tienen tope (auditoría del código r4; mide trabajo, no tiempo)', () => {
  /** Una tarde muy pedida: mesas de 2 a 8 y grupos de 13:00 a 21:00, siempre los mismos para esa semilla. */
  const tarde = (semilla: number, cuantasMesas: number, cuantas: number) => {
    const azar = (n: number) => Math.floor(((semilla = (semilla * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * n)
    const trabajo = { lecturas: 0 }
    const salon = Array.from({ length: cuantasMesas }, (_, i) => ({
      id: `m${String(i).padStart(2, '0')}`,
      get capacity() {
        trabajo.lecturas++
        return [2, 4, 4, 6, 8][i % 5]
      },
    }))
    const reservas = Array.from({ length: cuantas }, (_, i) => {
      const personas = 1 + azar(4) + (azar(3) ? 0 : azar(5))
      const inicio = (13 * 60 + 15 * azar(33)) * MIN
      const dura = personas <= 4 ? 120 : personas <= 6 ? 150 : 180
      return { id: `r${String(i).padStart(3, '0')}`, inicio, fin: inicio + dura * MIN, personas }
    })
    const queda = cupoDeMesas(salon, reservas)
    const horas = (desde: number, hasta: number, personas: number) =>
      Array.from({ length: (hasta - desde) * 4 + 1 }, (_, i) => (desde * 60 + 15 * i) * MIN)
        .map(inicio => +queda({ id: '', inicio, fin: inicio + 120 * MIN, personas }))
        .join('')
    return { trabajo, horas }
  }

  it('al preguntar por una hora', () => {
    const { trabajo, horas } = tarde(24, 30, 100)
    expect(horas(12, 21, 4).replace(/0/g, '')).toHaveLength(22)
    expect(trabajo.lecturas).toBeLessThan(400_000) // sin el tope: 2 millones, con las mismas 22 horas
  })

  it('al acomodar a los que ya están', () => {
    expect(tarde(1, 40, 200).trabajo.lecturas).toBeLessThan(200_000) // sin el tope: 602,990
  })

  it('cuando se acaban, quien sigue toma la primera mesa vacía a su hora: no cierra la tarde ni la noche', () => {
    // Desde las 11:00, cada cuarto de hora: sólo se cierran de las 12:30 a las 19:30
    expect(tarde(127, 20, 100).horas(11, 23, 2)).toBe('1'.repeat(6) + '0'.repeat(29) + '1'.repeat(14))
  })
})
