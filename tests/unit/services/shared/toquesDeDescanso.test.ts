/**
 * La cuenta de los descansos (hz:47a60776:D7): un renglón por cada inicio. Los casos salen de las diez rondas del plan; los repartos al azar
 * viven en `docs/audit/2026-12-29-descanso-sin-internet/simulador-v11.py` (workspace).
 */
import { cuentaDelTurno, renglonesDe, seCerroSola, type Toque } from '@/services/shared/toquesDeDescanso'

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
  tope: null,
  ...mas,
})
/** Una comida: su inicio trae hasta cuándo dura, a lo más. */
const C = (hora: Date, llave: string, mas: Partial<Toque> = {}) => I(hora, llave, { tope: new Date(+hora + 45 * 60_000), ...mas })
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

describe('después de que el gerente corrige', () => {
  // Una sola regla para todos: si el inicio que ya no cuenta no moviera a su regreso, saldría distinto según qué subió primero (código r17).
  it('al azar: suba lo que suba, ningún descanso cuenta más de lo que él vio, salvo lo que la red volteó un regreso', () => {
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    const masLargos: number[] = []
    for (let dia = 0; dia < 4000; dia++) {
      const hora = () => m(azar(12), azar(60))
      const llaves = ['a', 'b', 'c', 'd', 'e']
      const inicio = (l: string, mas = {}) => I(hora(), l, mas)
      const regreso = (l: string) => R(hora(), `r${l}`, llaves[azar(5)])
      const marcas = llaves.slice(0, 3).flatMap(l => [inicio(l), ...(azar(4) ? [regreso(l)] : [])])
      const duran = (t: Toque[]) => new Map(renglonesDe(t, ENTRADA, SALIDA, new Set()).map(r => [r.llave, +(r.fin ?? SALIDA) - +r.inicio]))
      const vio = duran(marcas)
      let hay = marcas.map(t => (vio.get(t.llave) === 0 ? { ...t, cuenta: false } : t))
      hay = [...hay, G(m(0), m(30))]
      for (const llega of [inicio('d', { createdAt: m(40) }), regreso('x'), inicio('e', { createdAt: m(40) }), regreso('y')]) {
        if (azar(3)) hay = [...hay, llega]
        const tarde = hay.filter(t => t.llave === 'd' || t.llave === 'e')
        const suInicio = (r: Toque) => +(tarde.find(t => t.llave === r.nombra)?.hora ?? 0)
        const volteado = Math.max(0, ...hay.filter(t => t.tipo === 'REGRESO').map(r => suInicio(r) - +r.hora))
        for (const [l, dura] of duran(hay)) {
          if (!vio.has(l)) expect(dura).toBe(0) // sin tolerancia: el que llega después no cuenta ni un segundo
          expect(dura).toBeLessThanOrEqual((vio.get(l) ?? 0) + volteado)
          if (vio.has(l) && dura > vio.get(l)!) masLargos.push(dura)
        }
      }
    }
    expect(masLargos.length).toBeGreaterThan(0) // si no, no se probó el caso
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

describe('el inicio que llega después de que el gerente corrigió ese turno se queda en cero', () => {
  const llego = (hora: Date) => I(hora, 'a', { createdAt: m(600) })
  const deLaManana = (t: Toque, hechos: Toque[], desde = ENTRADA) => renglonesDe([t, ...hechos], desde, m(240), new Set())
  const deLaTarde = (t: Toque, hechos: Toque[]) => renglonesDe([t, ...hechos], m(360), null, new Set())
  const [enCero, cuenta] = [(r: { inicio: Date; fin: Date | null }[]) => r.map(x => +x.inicio === +(x.fin ?? 0)), [false]]

  it('marcado antes, sí; marcado después de la corrección, no', () => {
    const g = [G(m(180), m(235))]
    expect(enCero(deLaManana(llego(m(200)), g))).toEqual([true])
    expect(enCero(deLaManana(llego(m(236)), g))).toEqual(cuenta)
  })
  it('el que ya estaba cuando corrigió, tampoco', () => {
    expect(enCero(deLaManana(I(m(200), 'a', { createdAt: m(220) }), [G(m(180), m(235))]))).toEqual(cuenta)
  })
  it('el del otro turno no: da lo mismo que el SERVIDOR todavía no conociera su entrada cuando llegó (r18 #1)', () => {
    expect(enCero(deLaTarde(llego(m(400)), [G(m(180), m(420))]))).toEqual(cuenta)
    expect(enCero(renglonesDe([llego(m(400)), G(m(180), m(420))], ENTRADA, null, new Set()))).toEqual([true])
  })
  it('moverlo a la tarde no borra que ya había corregido la mañana (r10 #1)', () => {
    const hechos = [G(m(180), m(430)), G(m(390), m(430))]
    expect([deLaManana(llego(m(180)), hechos), deLaTarde(llego(m(420)), hechos), deLaTarde(llego(m(431)), hechos)].map(enCero)).toEqual([
      [true],
      [true],
      cuenta,
    ])
  })
  it('la entrada cuenta desde su minuto, como la ve el gerente', () => {
    expect(enCero(deLaManana(llego(m(5)), [G(m(0), m(60))], m(0, 40)))).toEqual([true])
  })
})

describe('la comida: su inicio trae tope y acaba en lo primero (hz:c2377907)', () => {
  it.each<[string, Toque[], string[]]>([
    ['nunca marca el fin: se cierra sola', [C(m(300), 'c')], ['c: 300-345']],
    ['la termina antes', [C(m(300), 'c'), R(m(330), 'x', 'c')], ['c: 300-330']],
    ['un fin que llega pasado el tope no la alarga', [C(m(300), 'c'), R(m(370), 'x', 'c')], ['c: 300-345']],
    ['ni termina el descanso que empezó después', [C(m(300), 'c'), I(m(360), 'd'), R(m(370), 'x', 'c')], ['c: 300-345', 'd: 360 abierto']],
    [
      'terminada, y otro descanso dentro de sus 45 minutos: los dos completos',
      [C(m(300), 'c'), R(m(330), 'x', 'c'), I(m(335), 'd'), R(m(365), 'y', 'd')],
      ['c: 300-330', 'd: 335-365'],
    ],
    ['un descanso normal a media comida la termina ahí', [C(m(300), 'c'), I(m(320), 'd')], ['c: 300-320', 'd: 320 abierto']],
    ['un descanso normal mucho después no la toca', [C(m(300), 'c'), I(m(400), 'd')], ['c: 300-345', 'd: 400 abierto']],
    ['el regreso de otro descanso, pasado el tope, tampoco', [C(m(300), 'c'), R(m(400), 'y')], ['c: 300-345']],
    ['sale a media comida: acaba en la salida', [C(m(520), 'c')], ['c: 520-540']],
    [
      'un descanso abierto sin regreso se queda en cero al empezar la comida',
      [I(m(290), 'd'), C(m(300), 'c')],
      ['d: 290 en cero', 'c: 300-345'],
    ],
  ])('%s', (_caso, toques, esperado) => {
    for (const orden of permutaciones(toques)) expect(queda(orden)).toEqual(esperado)
  })

  it('con el turno abierto ya trae hora de fin: nadie tiene que cerrarla', () => {
    expect(queda([C(m(300), 'c')], null)).toEqual(['c: 300-345'])
  })

  it('en el empate gana el tope, y sólo se cerró sola la que llegó a él', () => {
    const una = (t: Toque[], hasta: Date | null = SALIDA) => renglonesDe(t, ENTRADA, hasta, new Set())[0]
    const c = C(m(300), 'c')
    const casos: [Toque[], Date | null, string | null, boolean][] = [
      [[c], null, null, true],
      [[c, R(m(345), 'x', 'c')], SALIDA, null, true],
      [[c, R(m(344), 'x', 'c')], SALIDA, 'x', false],
      [[c], m(320), null, false],
      [[I(m(300), 'c')], null, null, false],
    ]
    for (const [toques, hasta, llaveFin, sola] of casos) {
      const r = una(toques, hasta)
      expect([r.llaveFin, seCerroSola({ endTime: r.fin, llaveFin: r.llaveFin }, toques[0].tope)]).toEqual([llaveFin, sola])
    }
  })

  it('si el gerente ya había corregido ese turno, la que llega después se queda en cero', () => {
    expect(queda([C(m(300), 'c', { createdAt: m(600) }), G(m(180), m(560))])).toEqual(['c: 300 en cero'])
  })
})
