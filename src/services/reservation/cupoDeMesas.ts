import logger from '@/config/logger'

/**
 * El cupo de mesas de las reservas en línea (hz:dfe25992:D22): «¿caben todos a la vez?».
 *
 * Una reserva en línea no trae mesa. La cuenta busca una mesa para cada grupo durante todo su rato, sin mover a los que RECEPCIÓN ya
 * sentó; la hora se ofrece sólo si con el grupo nuevo todos siguen teniendo dónde. Contar «cuántos hay a esa hora contra cuántas mesas»
 * no basta: dos grupos chicos que no se cruzan pueden acabar en mesas distintas y dejar sin lugar a uno grande.
 *
 * Es pura (sin base ni reloj). Las cifras contra fuerza bruta están en `tests/unit/services/reservation/cupoDeMesas.test.ts`.
 */
export interface MesaDelSalon {
  id: string
  capacity: number
}

/** `inicio` y `fin` en ms. `fin` es el del bloque de agenda (`blockedEndsAt`). `mesa` sólo si ya se la pusieron (o se pregunta por ésa). */
export interface ReservaDeMesa {
  id: string
  inicio: number
  fin: number
  personas: number
  mesa?: string | null
}

interface Rato {
  inicio: number
  fin: number
}
type PorMesa = Map<string, ReservaDeMesa[]>
interface Lugar {
  /** Las que ya tienen mesa, en la suya. No se mueven. */
  puestas: PorMesa
  sueltas: ReservaDeMesa[]
}
/** Lo que le queda a una búsqueda, para que una página de horas nunca frene al SERVIDOR; en la duda, no cabe. */
interface Gasto {
  quedan: number
}
interface Tramo extends Lugar, Rato {
  en: PorMesa
  /** Ratos en que ya no se ofrece ninguna mesa. */
  cerrados: Rato[]
}

const PASOS = 3000
/** Para acomodar a los que ya están, una vez por consulta: si no lo logra, cierra el tramo completo. */
const PASOS_DEL_TRAMO = 30_000
/** Para la lista de mesas del personal, que pregunta mesa por mesa y hora por hora. Con más casi no encuentra más (medido con 20, 40 y 60). */
const PASOS_POR_MESA = 100
const seCruzan = (a: Rato, b: Rato) => a.inicio < b.fin && b.inicio < a.fin
const porHora = (a: ReservaDeMesa, b: ReservaDeMesa) => a.inicio - b.inicio || b.personas - a.personas || (a.id < b.id ? -1 : 1)
const ORDENES = [
  porHora,
  (a: ReservaDeMesa, b: ReservaDeMesa) => b.fin - a.fin || porHora(a, b),
  (a: ReservaDeMesa, b: ReservaDeMesa) => b.personas - a.personas || porHora(a, b),
]
const libre = (en: PorMesa, m: MesaDelSalon, r: ReservaDeMesa) => !en.get(m.id)!.some(o => seCruzan(o, r))

/** Un grupo más grande que cualquier mesa (sólo lo apunta RECEPCIÓN) ocupa varias: un renglón por cada mesa que le falta, de la más grande a la más chica. */
function porMesa(mesas: MesaDelSalon[], r: ReservaDeMesa, suya?: MesaDelSalon): ReservaDeMesa[] {
  if (r.personas <= mesas[mesas.length - 1].capacity) return suya ? [] : [r]
  const partes: ReservaDeMesa[] = []
  let faltan = r.personas - (suya?.capacity ?? 0)
  for (const m of [...mesas].reverse()) {
    if (m === suya || faltan <= 0) continue
    partes.push({ ...r, personas: m.capacity })
    faltan -= m.capacity
  }
  return partes
}

/** Las que ya tienen mesa, en la suya; el resto, sueltas y por hora. Si su mesa ya no existe, va suelta. */
function repartir(mesas: MesaDelSalon[], reservas: ReservaDeMesa[]): Lugar {
  const puestas: PorMesa = new Map(mesas.map(m => [m.id, []]))
  const sueltas: ReservaDeMesa[] = []
  for (const r of reservas) {
    const suya = mesas.find(m => m.id === r.mesa)
    if (suya) puestas.get(suya.id)!.push(r)
    sueltas.push(...porMesa(mesas, r, suya))
  }
  return { puestas, sueltas: sueltas.sort(porHora) }
}

/** Sienta a `r` en la mesa libre más chica; si no hay, pasa a otra mesa a quienes le estorban y tampoco tienen mesa puesta. Cada quien se mueve una vez. */
function sentar(mesas: MesaDelSalon[], puestas: PorMesa, en: PorMesa, r: ReservaDeMesa, gasto: Gasto, movidos = new Set([r])): boolean {
  if (--gasto.quedan < 0) return false
  const sirven = mesas.filter(m => m.capacity >= r.personas && libre(puestas, m, r))
  const sola = sirven.find(m => libre(en, m, r))
  if (sola) {
    en.set(sola.id, [...en.get(sola.id)!, r])
    return true
  }
  const opciones = sirven.map(m => ({ m, estorban: en.get(m.id)!.filter(o => seCruzan(o, r)) }))
  const grupo = (o: { estorban: ReservaDeMesa[] }) => Math.max(...o.estorban.map(x => x.personas))
  for (const { m, estorban } of opciones.sort((x, y) => grupo(x) - grupo(y))) {
    if (estorban.some(o => movidos.has(o))) continue
    const antes = new Map(en)
    estorban.forEach(o => movidos.add(o))
    en.set(m.id, [...en.get(m.id)!.filter(o => !estorban.includes(o)), r])
    if (estorban.every(o => sentar(mesas, puestas, en, o, gasto, movidos))) return true
    for (const [id, lista] of antes) en.set(id, lista)
  }
  return false
}

/** Prueba todas las formas, por hora: si alguien no cabe, regresa al último que le estorba. `false`: seguro que no caben todos. `null`: se le acabaron los pasos. */
function todasLasFormas(mesas: MesaDelSalon[], { puestas, sueltas }: Lugar, gasto: Gasto): PorMesa | false | null {
  const en: PorMesa = new Map(puestas)
  const conPuestas = new Set(mesas.filter(m => puestas.get(m.id)!.length))
  /** `true`: todos sentados. `null`: sin pasos. Si no, quiénes estorban al que no cupo. */
  const seguir = (i: number): true | null | Set<ReservaDeMesa> => {
    if (i === sueltas.length) return true
    if (--gasto.quedan < 0) return null
    const r = sueltas[i]
    const estorban = new Set<ReservaDeMesa>()
    let probada = 0
    for (const m of mesas) {
      if (m.capacity < r.personas || (m.capacity === probada && !conPuestas.has(m))) continue // dos mesas iguales y libres dan lo mismo
      const suyas = en.get(m.id)!
      const choca = suyas.find(o => seCruzan(o, r))
      if (choca) {
        estorban.add(choca)
        continue
      }
      if (!conPuestas.has(m)) probada = m.capacity
      en.set(m.id, [...suyas, r])
      const v = seguir(i + 1)
      if (v === true) return true
      en.set(m.id, suyas)
      if (v === null || !v.has(r)) return v // se acabaron los pasos, o mover a éste no arregla nada
      for (const o of v) if (o !== r) estorban.add(o)
    }
    return estorban
  }
  const v = seguir(0)
  return v === true ? en : v && false
}

/** Una mesa para cada quien durante todo su rato. `false`: seguro que no caben todos. `null`: no lo supo a tiempo (en un salón chico, casi nunca). */
function acomodo(mesas: MesaDelSalon[], lugar: Lugar, gasto: Gasto): PorMesa | false | null {
  for (const orden of ORDENES) {
    const en: PorMesa = new Map(lugar.puestas)
    const suyo = { quedan: PASOS }
    if ([...lugar.sueltas].sort(orden).every(r => sentar(mesas, lugar.puestas, en, r, suyo))) return en
  }
  return todasLasFormas(mesas, { ...lugar, sueltas: [...lugar.sueltas].sort(porHora) }, gasto)
}

/** ¿En algún momento de `rato` hay más grupos que mesas donde quepan? Entonces es seguro que no caben todos. */
function sobran(mesas: MesaDelSalon[], { puestas, sueltas }: Lugar, rato: Rato): boolean {
  const vivas = sueltas.filter(r => seCruzan(r, rato))
  const fijas = [...puestas.values()].flat().filter(r => seCruzan(r, rato))
  return [rato, ...vivas, ...fijas].some(({ inicio: t }) => {
    if (t < rato.inicio) return false
    const a = (o: Rato) => o.inicio <= t && t < o.fin
    const grupos = vivas.filter(a)
    const libres = mesas.filter(m => !puestas.get(m.id)!.some(a))
    return [...new Set(grupos.map(g => g.personas))].some(
      n => grupos.filter(o => o.personas >= n).length > libres.filter(m => m.capacity >= n).length,
    )
  })
}

/** El día en tramos que no se tocan entre sí: una cena llena no decide la comida. */
function tramos(reservas: ReservaDeMesa[]): Array<Rato & { reservas: ReservaDeMesa[] }> {
  const lista: Array<Rato & { reservas: ReservaDeMesa[] }> = []
  for (const r of [...reservas].sort(porHora)) {
    const ultimo = lista[lista.length - 1]
    if (ultimo && r.inicio < ultimo.fin) {
      ultimo.reservas.push(r)
      ultimo.fin = Math.max(ultimo.fin, r.fin)
    } else lista.push({ inicio: r.inicio, fin: r.fin, reservas: [r] })
  }
  return lista
}

/** RECEPCIÓN apuntó de más en este tramo: quien no cabe espera, y ocupa mesa desde que se le desocupa una. Si nunca se le desocupa, su rato se cierra. */
function conEspera(mesas: MesaDelSalon[], { puestas, sueltas }: Lugar): Pick<Tramo, 'en' | 'sueltas' | 'cerrados'> {
  const en: PorMesa = new Map(puestas)
  const dentro: ReservaDeMesa[] = []
  const cerrados: ReservaDeMesa[] = []
  const gasto = { quedan: PASOS }
  for (const r of sueltas) {
    const ratos = [...en.values()]
      .flat()
      .map(o => o.fin)
      .filter(f => r.inicio < f && f < r.fin)
      .sort((a, b) => a - b)
    const quien = [r, ...ratos.map(inicio => ({ ...r, inicio }))].find(x => sentar(mesas, puestas, en, x, gasto))
    if (quien) dentro.push(quien)
    else cerrados.push(r)
  }
  return { en, sueltas: dentro, cerrados }
}

/**
 * Se arma una vez por consulta y se pregunta hora por hora: ¿cabe la nueva sin quitarle la mesa a nadie? Con `mesa`: ¿y en ésa?
 *
 * `todas`: las mesas activas con personas. Con `mesa` no revisa que el grupo quepa en ella: eso lo filtra quien pregunta.
 */
export function cupoDeMesas(todas: MesaDelSalon[], reservas: ReservaDeMesa[]): (nueva: ReservaDeMesa) => boolean {
  const mesas = [...todas].sort((a, b) => a.capacity - b.capacity || (a.id < b.id ? -1 : 1))
  const gastoDelDia = { quedan: PASOS }
  const dia = (mesas.length ? tramos(reservas) : []).map((x): Tramo => {
    const lugar = repartir(mesas, x.reservas)
    const rato = { inicio: x.inicio, fin: x.fin }
    const en = !sobran(mesas, lugar, rato) && acomodo(mesas, lugar, { quedan: PASOS_DEL_TRAMO })
    if (en) return { ...rato, ...lugar, en, cerrados: [] }
    // Seguro que no caben todos: alguien del personal se pasó. No se supo: en la duda, ese tramo no se ofrece.
    if (en === null) logger.warn(`[MESAS] En la duda se cierra un tramo: ${x.reservas.length} reservas en ${mesas.length} mesas`)
    return { ...rato, ...lugar, ...(en === false ? conEspera(mesas, lugar) : { en: lugar.puestas, cerrados: [rato] }) }
  })
  const deEsasMesas = new Map<string, boolean>()
  return nueva => {
    const toca = dia.filter(x => seCruzan(x, nueva))
    if (toca.some(x => x.cerrados.some(c => seCruzan(c, nueva)))) return false
    const juntas = (cual: 'puestas' | 'en'): PorMesa => new Map(mesas.map(m => [m.id, toca.flatMap(x => x[cual].get(m.id)!)]))
    if (nueva.mesa) {
      const suya = mesas.find(m => m.id === nueva.mesa)
      if (!suya || toca.some(x => !libre(x.puestas, suya, nueva))) return false
      // Las mesas iguales que nadie tiene puestas se cambian una por otra: si se le puede dar una, se le puede dar cualquiera.
      const sinPuestas = (m: MesaDelSalon) => toca.every(x => x.puestas.get(m.id)!.length === 0)
      const iguales = sinPuestas(suya) ? mesas.filter(m => m.capacity === suya.capacity && sinPuestas(m)) : [suya]
      const llave = `${iguales[0].id} ${nueva.inicio} ${nueva.fin}`
      if (!deEsasMesas.has(llave)) {
        const puestas = juntas('puestas')
        const en = juntas('en')
        const gasto = { quedan: PASOS_POR_MESA }
        /** Se la da a la nueva y les busca otra a quienes le estorban. */
        const darle = (m: MesaDelSalon) => {
          const estorban = en.get(m.id)!.filter(o => seCruzan(o, nueva))
          const con: PorMesa = new Map(en).set(m.id, [...en.get(m.id)!.filter(o => !estorban.includes(o)), nueva])
          const movidos = new Set([nueva, ...estorban])
          return estorban.every(o => sentar(mesas, puestas, con, o, gasto, movidos))
        }
        deEsasMesas.set(llave, iguales.some(m => libre(en, m, nueva)) || iguales.some(darle))
      }
      return deEsasMesas.get(llave)!
    }
    const puestas = juntas('puestas')
    if (sentar(mesas, puestas, juntas('en'), nueva, { quedan: PASOS })) return true
    const lugar = { puestas, sueltas: [...toca.flatMap(x => x.sueltas), nueva] }
    return !sobran(mesas, lugar, nueva) && !!acomodo(mesas, lugar, gastoDelDia)
  }
}
