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
  /** Son los que no cupieron en las mesas que su grupo ya tiene: van en otra. */
  ademasDe?: string[]
}

interface Rato {
  inicio: number
  fin: number
}
type PorMesa = Map<string, ReservaDeMesa[]>
interface Lugar {
  /** Las que ya tienen mesa, en la suya. No se mueven ni se cruzan entre sí. */
  puestas: PorMesa
  sueltas: ReservaDeMesa[]
}
interface Tramo extends Lugar, Rato {
  en: PorMesa
  /** Ratos en que ya no se ofrece ninguna mesa. */
  cerrados: Rato[]
}

/**
 * Topes para que una página de horas nunca frene al SERVIDOR: al sentar a un grupo, al acomodar a los que ya están (una vez por consulta) y al
 * preguntar por una hora (~50 veces por consulta). Medidos: casi ningún acomodo que se pasa de aquí termina saliendo.
 */
const PASOS = 300
const PASOS_DEL_TRAMO = 3_000
const PASOS_POR_HORA = 600
/** Para la lista de mesas del personal, que pregunta mesa por mesa y hora por hora. Con más casi no encuentra más (medido con 20, 40 y 60). */
const PASOS_POR_MESA = 100
const seCruzan = (a: Rato, b: Rato) => a.inicio < b.fin && b.inicio < a.fin
/** El orden en que se acomodan: nunca el que traiga la base. */
export const porHora = (a: ReservaDeMesa, b: ReservaDeMesa) => a.inicio - b.inicio || b.personas - a.personas || (a.id < b.id ? -1 : 1)
const libre = (en: PorMesa, m: MesaDelSalon, r: ReservaDeMesa) => !en.get(m.id)!.some(o => seCruzan(o, r))

/**
 * Un grupo más grande que cualquier mesa (sólo lo apunta RECEPCIÓN), o que rebasa la suya por más de una silla, tiene varias juntas: un
 * renglón por cada otra que ocupa, la más chica con la que ya caben o, si ninguna alcanza, la más grande.
 */
function porMesa(mesas: MesaDelSalon[], r: ReservaDeMesa, suya?: MesaDelSalon): ReservaDeMesa[] {
  if (r.personas <= (suya ? suya.capacity + 1 : (mesas.at(-1)?.capacity ?? 0))) return suya ? [] : [r]
  const partes: ReservaDeMesa[] = []
  const otras = mesas.filter(m => m !== suya)
  for (let faltan = r.personas - (suya?.capacity ?? 0); faltan > 0 && otras.length; ) {
    // Con -1 (ninguna alcanza), `splice` toma la última, que es la más grande
    const [m] = otras.splice(
      otras.findIndex(o => o.capacity >= faltan),
      1,
    )
    partes.push({ ...r, personas: m.capacity })
    faltan -= m.capacity
  }
  return partes
}

/** Las que ya tienen mesa, en la suya; el resto, sueltas y por hora. Va suelta la que a su hora encuentra la suya con otra gente, o ya sin existir. */
function repartir(mesas: MesaDelSalon[], reservas: ReservaDeMesa[]): Lugar {
  const puestas: PorMesa = new Map(mesas.map(m => [m.id, []]))
  const sueltas: ReservaDeMesa[] = []
  for (const r of [...reservas].sort(porHora)) {
    const suya = mesas.find(m => m.id === r.mesa && libre(puestas, m, r))
    if (suya) puestas.get(suya.id)!.push(r)
    sueltas.push(...porMesa(r.ademasDe ? mesas.filter(m => !r.ademasDe!.includes(m.id)) : mesas, r, suya))
  }
  return { puestas, sueltas: sueltas.sort(porHora) }
}

/** Sienta a `r` en la mesa libre más chica; si no hay, pasa a otra mesa a quienes le estorban y tampoco tienen mesa puesta. Cada quien se mueve una vez. */
function sentar(
  mesas: MesaDelSalon[],
  puestas: PorMesa,
  en: PorMesa,
  r: ReservaDeMesa,
  gasto: { quedan: number },
  movidos = new Set([r]),
): boolean {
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

/**
 * Sienta en `en` a los de `fuera`. Al que ni moviendo gente le toca se le da la mesa de quienes menos veces se han quedado sin una, y ésos
 * buscan otra. `false`: en esos pasos no salió, que no prueba que no quepan.
 */
function acomodar(mesas: MesaDelSalon[], puestas: PorMesa, en: PorMesa, fuera: ReservaDeMesa[], pasos: number): boolean {
  const porSentar = [...fuera]
  const veces = new Map<ReservaDeMesa, number>()
  while (porSentar.length) {
    const r = porSentar.shift()!
    const gasto = { quedan: Math.min(PASOS, pasos) }
    pasos -= gasto.quedan
    const cabe = sentar(mesas, puestas, en, r, gasto)
    pasos += Math.max(0, gasto.quedan) // los que no usó
    if (cabe) continue
    if (pasos <= 0) return false
    veces.set(r, (veces.get(r) ?? 0) + 1)
    const opciones = mesas
      .filter(m => m.capacity >= r.personas && libre(puestas, m, r))
      .map(m => ({ m, estorban: en.get(m.id)!.filter(o => seCruzan(o, r)) }))
    if (!opciones.length) return false
    const costo = (o: { estorban: ReservaDeMesa[] }) => o.estorban.reduce((suma, x) => suma + 1 + (veces.get(x) ?? 0), 0)
    const { m, estorban } = opciones.reduce((mejor, o) => (costo(o) < costo(mejor) ? o : mejor))
    en.set(m.id, [...en.get(m.id)!.filter(o => !estorban.includes(o)), r])
    porSentar.push(...estorban)
  }
  return true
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

/**
 * Alguien no cabe en este tramo (RECEPCIÓN apuntó de más, o quien ya está sentado se va a cruzar con una reserva): espera la primera mesa donde
 * quepa que se desocupe, sin mover a nadie. Mientras espera no se ofrece ninguna: hay más grupos que mesas.
 */
function conEspera(mesas: MesaDelSalon[], { puestas, sueltas }: Lugar): Pick<Tramo, 'en' | 'sueltas' | 'cerrados'> {
  const en: PorMesa = new Map(puestas)
  const dentro: ReservaDeMesa[] = []
  const cerrados: Rato[] = []
  const gasto = { quedan: PASOS_DEL_TRAMO }
  for (const r of sueltas) {
    if (sentar(mesas, puestas, en, r, gasto)) {
      dentro.push(r)
      continue
    }
    const seDesocupa = (m: MesaDelSalon) =>
      Math.max(
        r.inicio,
        ...en
          .get(m.id)!
          .filter(o => seCruzan(o, r))
          .map(o => o.fin),
      )
    const [primera] = mesas
      .filter(m => m.capacity >= r.personas)
      .map(m => ({ m, inicio: seDesocupa(m) }))
      .sort((a, b) => a.inicio - b.inicio)
    // Sin pasos no se buscó mover a nadie, y puede haber una libre desde el principio
    if (primera.inicio > r.inicio) cerrados.push({ inicio: r.inicio, fin: Math.min(primera.inicio, r.fin) })
    if (primera.inicio >= r.fin) continue
    const quien = { ...r, inicio: primera.inicio }
    en.set(primera.m.id, [...en.get(primera.m.id)!, quien])
    dentro.push(quien)
  }
  return { en, sueltas: dentro, cerrados }
}

/**
 * Se arma una vez por consulta y se pregunta hora por hora: ¿cabe la nueva sin quitarle la mesa a nadie? Con `mesa`: ¿y en ésa?
 *
 * `todas`: las mesas activas con personas.
 */
export function cupoDeMesas(todas: MesaDelSalon[], reservas: ReservaDeMesa[]): (nueva: ReservaDeMesa) => boolean {
  const mesas = [...todas].sort((a, b) => a.capacity - b.capacity || (a.id < b.id ? -1 : 1))
  const dia = (mesas.length ? tramos(reservas) : []).map((x): Tramo => {
    const lugar = repartir(mesas, x.reservas)
    const rato = { inicio: x.inicio, fin: x.fin }
    const en: PorMesa = new Map(lugar.puestas)
    const caben = !sobran(mesas, lugar, rato) && acomodar(mesas, lugar.puestas, en, lugar.sueltas, PASOS_DEL_TRAMO)
    return { ...rato, ...lugar, ...(caben ? { en, cerrados: [] } : conEspera(mesas, lugar)) }
  })
  const deEsasMesas = new Map<string, boolean>()
  return nueva => {
    const toca = dia.filter(x => seCruzan(x, nueva))
    if (toca.some(x => x.cerrados.some(c => seCruzan(c, nueva)))) return false
    const juntas = (cual: 'puestas' | 'en'): PorMesa => new Map(mesas.map(m => [m.id, toca.flatMap(x => x[cual].get(m.id)!)]))
    if (nueva.mesa) {
      const suya = mesas.find(m => m.id === nueva.mesa)
      if (!suya || !libre(juntas('puestas'), suya, nueva)) return false
      // Las mesas iguales que nadie tiene puestas se cambian una por otra: si se le puede dar una, se le puede dar cualquiera.
      const sinPuestas = (m: MesaDelSalon) => toca.every(x => x.puestas.get(m.id)!.length === 0)
      const iguales = sinPuestas(suya) ? mesas.filter(m => m.capacity === suya.capacity && sinPuestas(m)) : [suya]
      const llave = `${iguales[0].id} ${nueva.inicio} ${nueva.fin} ${nueva.personas}`
      if (!deEsasMesas.has(llave)) {
        const puestas = juntas('puestas')
        const en = juntas('en')
        const gasto = { quedan: PASOS_POR_MESA }
        /** Se la da a la nueva, con las otras que necesite si ahí no caben, y les busca otra a quienes le estorban. */
        const darle = (m: MesaDelSalon) => {
          const estorban = en.get(m.id)!.filter(o => seCruzan(o, nueva))
          const con: PorMesa = new Map(en).set(m.id, [...en.get(m.id)!.filter(o => !estorban.includes(o)), nueva])
          const movidos = new Set([nueva, ...estorban])
          return [...porMesa(mesas, nueva, m), ...estorban].every(o => sentar(mesas, puestas, con, o, gasto, movidos))
        }
        // Primero las que ya están libres
        const orden = [...iguales].sort((a, b) => +libre(en, b, nueva) - +libre(en, a, nueva))
        deEsasMesas.set(llave, orden.some(darle))
      }
      return deEsasMesas.get(llave)!
    }
    const puestas = juntas('puestas')
    const en = juntas('en')
    if (sentar(mesas, puestas, en, nueva, { quedan: PASOS })) return true
    const conElla = { puestas, sueltas: [...toca.flatMap(x => x.sueltas), nueva] }
    return !sobran(mesas, conElla, nueva) && acomodar(mesas, puestas, en, [nueva], PASOS_POR_HORA)
  }
}
