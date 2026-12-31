/**
 * La cuenta de los descansos (hz:47a60776:D7): un renglón por cada inicio. Los casos salen de las diez rondas del plan; los repartos al azar
 * viven en `docs/audit/2026-12-29-descanso-sin-internet/simulador-v11.py` (workspace).
 */
import { correccionQueLoTapa, cuentaDelTurno, renglonesDe, type Toque } from '@/services/shared/toquesDeDescanso'

/** Minutos desde las 9:00 (la entrada); los segundos, con decimales de 1/60. */
const m = (min: number, seg = 0) => new Date(Date.UTC(2026, 11, 28, 15, min, seg))
const ENTRADA = m(0)
const SALIDA = m(540)
const I = (hora: Date, llave: string, mas: Partial<Toque> = {}): Toque => ({
  tipo: 'INICIO',
  hora,
  llave,
  nombra: null,
  horaDelAparato: false,
  cuenta: true,
  createdAt: hora,
  ...mas,
})
const R = (hora: Date, llave: string, nombra: string | null = null, mas: Partial<Toque> = {}): Toque => ({
  ...I(hora, llave, mas),
  tipo: 'REGRESO',
  nombra,
})
const G = (hora: Date, cuando: Date): Toque => ({ ...I(hora, `g${+hora}${+cuando}`), tipo: 'GERENTE', createdAt: cuando })
const permutaciones = <T>(x: T[]): T[][] =>
  x.length < 2 ? [x] : x.flatMap((t, i) => permutaciones([...x.slice(0, i), ...x.slice(i + 1)]).map(o => [t, ...o]))
/** «a: 300-330» · «b: 300 abierto» · «c: 300 en cero», en minutos desde la entrada. */
const queda = (toques: Toque[], hasta: Date | null = SALIDA, delGerente: string[] = []) =>
  renglonesDe(toques, ENTRADA, hasta, new Set(delGerente)).map(r => {
    const min = (d: Date) => Math.round(((+d - +ENTRADA) / 60_000) * 100) / 100
    return `${r.llave}: ${min(r.inicio)}${r.fin === null ? ' abierto' : +r.fin === +r.inicio ? ' en cero' : `-${min(r.fin)}`}`
  })

describe('cuentaDelTurno: lo que se descuenta al cerrar', () => {
  const b = (startTime: Date, endTime: Date | null = null) => ({ startTime, endTime })
  it.each<[string, ReturnType<typeof b>[], number]>([
    ['sin descansos', [], 0],
    ['dos sueltos, en cualquier orden', [b(m(400), m(410)), b(m(300), m(330))], 40],
    ['lo que dos comparten, una vez', [b(m(300), m(330, 30)), b(m(330), m(345))], 45],
    ['uno dentro de otro', [b(m(300), m(360)), b(m(310), m(320))], 60],
    ['lo anterior a la entrada no', [b(m(-10), m(20))], 20],
    ['lo posterior a la salida no', [b(m(530), m(600)), b(m(545), m(550))], 10],
    ['uno sin terminar llega a la salida', [b(m(510))], 30],
    ['uno en cero no resta', [b(m(300), m(300))], 0],
  ])('%s', (_, descansos, minutos) => {
    expect(cuentaDelTurno(descansos, ENTRADA, SALIDA)).toEqual({ breakMinutes: minutos, totalHours: Number((9 - minutos / 60).toFixed(2)) })
  })
  // En minutos con decimales, 7.205 horas salían 7.20 o 7.21 según cómo se sumaran (Codex, código r16 #1).
  it('las mismas horas dan lo mismo, se sumen como se sumen', () => {
    const descansos = [b(m(120), m(133, 2)), b(m(300), m(334, 41))]
    expect(cuentaDelTurno(descansos, ENTRADA, m(480, 1))).toEqual({ breakMinutes: 48, totalHours: 7.21 })
    expect(cuentaDelTurno([b(m(0), m(20, 38)), b(m(60), m(77, 43)), b(m(120), m(139, 9))], ENTRADA, m(240)).breakMinutes).toBe(58)
  })
  it('nunca negativas ni más de lo que cabe en la columna', () => {
    expect(cuentaDelTurno([], m(10), m(0))).toEqual({ breakMinutes: 0, totalHours: 0 })
    expect(cuentaDelTurno([], m(0), m(60 * 2000))).toEqual({ breakMinutes: 0, totalHours: 999.99 })
  })
})

describe('después de que el gerente corrige, lo marcado antes sólo puede bajar', () => {
  // El inicio que ya no cuenta empujaba el regreso que lo nombra, y el descanso de antes se quedaba con el siguiente (Codex, código r16 #2).
  it('el inicio que sube después no mueve el regreso que lo nombra', () => {
    const marcas = [I(m(180, 42), 'a'), R(m(200, 10), 'x', 'b'), R(m(200, 14), 'y', 'a')]
    expect(queda(marcas)).toEqual(['a: 180.7-200.17'])
    expect(queda([...marcas, I(m(200, 15), 'b', { cuenta: false })])).toEqual(['a: 180.7-200.17', 'b: 200.25 en cero'])
  })

  it('al azar: nada de lo que llega después alarga un descanso', () => {
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    for (let dia = 0; dia < 3000; dia++) {
      const hora = () => m(azar(12), azar(60))
      const llaves = ['a', 'b', 'c', 'nuevo']
      const marcas = llaves.slice(0, 3).flatMap(l => [I(hora(), l), ...(azar(4) ? [R(hora(), `r${l}`, llaves[azar(4)])] : [])])
      const duran = (t: Toque[]) => new Map(renglonesDe(t, ENTRADA, SALIDA, new Set()).map(r => [r.llave, +(r.fin ?? SALIDA) - +r.inicio]))
      const antes = duran(marcas)
      const congelados = marcas.map(t => (antes.get(t.llave) === 0 ? { ...t, cuenta: false } : t))
      const llega = azar(2) ? I(hora(), 'nuevo', { cuenta: false }) : R(hora(), 'rn', llaves[azar(4)])
      for (const [l, d] of duran([...congelados, llega])) expect(d).toBeLessThanOrEqual(antes.get(l) ?? 0)
    }
  })
})

describe('renglonesDe: cada inicio acaba en lo siguiente que ella marcó', () => {
  it.each<[string, Toque[], string[]]>([
    ['inicio y regreso', [I(m(300), 'a'), R(m(330), 'x', 'a')], ['a: 300-330']],
    ['sigue en descanso', [I(m(300), 'a')], ['a: 300 abierto']],
    [
      'olvidó el regreso y horas después descansó en otra tablet (r9 #2)',
      [I(m(180), 'a'), I(m(360), 'b'), R(m(390), 'x', 'b')],
      ['a: 180 en cero', 'b: 360-390'],
    ],
    [
      'inició en dos tablets: cuenta el segundo, aunque el regreso nombre al primero (r6 #1)',
      [I(m(300), 'a'), I(m(306), 'b'), R(m(330), 'x', 'a')],
      ['a: 300 en cero', 'b: 306-330'],
    ],
    ['regresó en dos tablets: vale el primero', [I(m(300), 'a'), R(m(330), 'x'), R(m(345), 'y', 'a')], ['a: 300-330']],
    ['un regreso sin descanso no hace nada', [R(m(100), 'x'), I(m(300), 'a')], ['a: 300 abierto']],
    [
      'la red volteó los dos: el regreso no queda antes de su inicio, dura cero',
      [I(m(300, 30), 'a'), R(m(300, 20), 'x', 'a')],
      ['a: 300.5 en cero'],
    ],
    [
      'ocho segundos por error al entrar, con el regreso registrado antes que la entrada (r7 #1)',
      [I(m(0, 3), 'a'), R(new Date(+m(0) - 7_000), 'x', 'a')],
      ['a: 0.05 en cero'],
    ],
    ['un regreso de otro a la misma hora va antes que el inicio', [I(m(300), 'a'), R(m(300), 'x', 'otro')], ['a: 300 abierto']],
    ['lo de antes de la entrada o después de la salida no es de este turno', [I(m(-5), 'a'), I(m(540), 'b')], []],
    ['si salió sin regresar, sigue abierto: lo acaba la salida', [I(m(500), 'a'), R(m(545), 'x', 'a')], ['a: 500 abierto']],
  ])('%s', (_caso, toques, esperado) => {
    for (const orden of permutaciones(toques)) expect(queda(orden)).toEqual(esperado)
  })

  it('lo del gerente queda fijo: no sale, y su inicio sigue terminando al de antes', () => {
    expect(queda([I(m(180), 'a'), I(m(300), 'b'), R(m(330), 'x', 'b')], SALIDA, ['b'])).toEqual(['a: 180 en cero'])
  })

  it('un inicio que llegó después de que el gerente corrigió se queda en cero, aunque tenga su regreso', () => {
    expect(queda([I(m(300), 'a', { cuenta: false }), R(m(330), 'x', 'a')])).toEqual(['a: 300 en cero'])
  })

  it('dice de dónde salió su hora y qué toque lo terminó', () => {
    const [a, b] = renglonesDe(
      [I(m(60), 'a'), R(m(70), 'x', 'a', { horaDelAparato: true }), I(m(80), 'b', { horaDelAparato: true })],
      ENTRADA,
      null,
      new Set(),
    )
    expect([a.horaDelAparato, a.llaveFin, b.horaDelAparato, b.llaveFin]).toEqual([true, 'x', true, null])
  })
})

describe('correccionQueLoTapa: desde que el gerente corrige, lo de antes ya sólo puede bajar', () => {
  const bordes = [ENTRADA, m(240), m(360)] // 9:00 a 13:00, y otra entrada a las 15:00
  it.each<[string, Date, boolean]>([
    ['marcado antes, en ese tramo', m(200), true],
    ['marcado después de la corrección', m(236), false],
    ['en el otro turno', m(400), false],
  ])('%s', (_caso, hora, tapa) => {
    expect(correccionQueLoTapa(hora, bordes, [G(m(180), m(235))])).toBe(tapa)
  })

  it('moverlo a la tarde no borra que ya había corregido la mañana (r10 #1)', () => {
    const hechos = [G(m(180), m(430)), G(m(390), m(430))]
    expect([m(180), m(420), m(431)].map(h => correccionQueLoTapa(h, bordes, hechos))).toEqual([true, true, false])
  })

  it('la entrada cuenta desde su minuto, como la ve el gerente', () => {
    expect(correccionQueLoTapa(m(5), [m(0, 40)], [G(m(0), m(60))])).toBe(true)
    expect(correccionQueLoTapa(m(0, 18), [m(0, 21)], [G(m(0), m(60))])).toBe(true)
  })
})
