/**
 * Los descansos salen de lo que se marcó (hz:47a60776:D7). Cada toque se guarda tal cual en `toques_de_descanso`, y con ellos se calculan los
 * renglones de `time_entry_breaks`, que es lo que lee todo lo demás. Por eso da lo mismo en qué orden suban dos aparatos sin internet.
 *
 * La regla: UN RENGLÓN POR CADA INICIO. Nada se junta, nada se esconde y nada se borra.
 * 1. Cada inicio acaba en lo siguiente que la persona marcó. Si es un regreso, ése es su fin; si es otro inicio, se queda «sin regreso»: cero
 *    minutos, a la vista. El último sigue abierto hasta que regrese, salga o lo cierre el sistema.
 * 2. Un regreso nunca queda antes del inicio que nombra: lo que tarda la red los puede voltear.
 * 3. Lo que escribe el gerente queda fijo y no mueve ningún otro renglón. Desde ahí, un inicio de ese turno que llega después, o cualquiera que
 *    él haya visto en cero, se queda en cero, y ningún descanso cuenta más de lo que él vio (salvo los segundos que la regla 2 mueve un regreso).
 * 4. El inicio de una COMIDA trae `tope` (hz:c2377907): acaba en lo primero, eso siguiente, su salida o el tope. Pasado el tope ya acabó: su
 *    regreso no termina nada más.
 * En la duda se descuenta de menos y se ve; nunca se le quitan horas a quien sí trabajó.
 *
 * Por qué así, y los días al azar con que se comprobó: workspace `docs/audit/2026-12-29-descanso-sin-internet/promesa.md`.
 */
import { randomUUID } from 'crypto'
import { Prisma, TimeEntryStatus } from '@prisma/client'

import { minutosDeLaUnion } from '../dashboard/overtime'
import { llaveReusada, MAX_HORAS, yaTieneSalida } from '../tpv/campo/checadaDeCampo.service'
import { limiteDeUnCierre } from './salidaOlvidada'

type Tx = Prisma.TransactionClient
interface Quien {
  venueId: string
  staffId: string
}

const MINUTO = 60_000
/** Lo que tarda en subir una checada, a lo más (`horaDelToque`): dentro de ella, la entrada de otro aparato pudo ganarle a la suya. */
const SEMANA = 7 * 24 * 60 * MINUTO
const POR_PAGINA = 1000
/** Cuántos turnos se miran antes de la primera hora que importa. */
const TURNOS_ANTES = 6
const delMinuto = (ms: number) => Math.floor(ms / MINUTO) * MINUTO

const DEL_TOQUE = {
  llave: true,
  tipo: true,
  hora: true,
  horaDelAparato: true,
  nombra: true,
  cuenta: true,
  createdAt: true,
  tope: true,
} as const satisfies Prisma.ToqueDeDescansoSelect
export type Toque = Prisma.ToqueDeDescansoGetPayload<{ select: typeof DEL_TOQUE }>

export interface Renglon {
  /** La de su inicio. */
  llave: string
  inicio: Date
  /** null = sigue abierto. Igual al inicio = sin regreso (o iniciado por error y terminado en ese instante, si trae `llaveFin`). */
  fin: Date | null
  llaveFin: string | null
  horaDelAparato: boolean
}

/** ¿Lo inició y nunca marcó su regreso, con otra cosa después? Está a la vista en cero minutos, y su gerente le pone la hora. */
export const sinRegreso = (b: { startTime: Date; endTime: Date | null; llaveFin: string | null; corregidoAt: Date | null }) =>
  +b.startTime === +(b.endTime ?? 0) && !b.llaveFin && !b.corregidoAt

/** ¿Esa comida llegó a su tope sin que nadie la terminara? `tope` = el de su inicio; un descanso normal no tiene. */
export const seCerroSola = (b: { endTime: Date | null; llaveFin: string | null }, tope: Date | null | undefined, ahora = new Date()) =>
  !!tope && tope <= ahora && !b.llaveFin && +(b.endTime ?? 0) === +tope

/** Cómo se enseña cada descanso: ¿es la comida del turno?, y ¿se cerró sola? Una lectura para todos; ninguna si no hay descansos con llave. */
export async function queComidaEs(db: Tx, descansos: { llaveInicio: string | null }[]) {
  const llaves = descansos.flatMap(b => b.llaveInicio ?? [])
  const comidas = llaves.length
    ? await db.toqueDeDescanso.findMany({
        where: { llave: { in: llaves }, tope: { not: null } },
        select: { llave: true, tope: true },
        take: llaves.length,
      })
    : []
  const topes = new Map(comidas.map(t => [t.llave, t.tope]))
  return (b: Pick<Descanso, 'llaveInicio' | 'llaveFin' | 'endTime' | 'corregidoAt'>) => {
    const tope = topes.get(b.llaveInicio ?? '')
    return { comida: !!tope, seCerroSola: !b.corregidoAt && seCerroSola(b, tope) }
  }
}

/** Los descansos de un turno, sin los que tocó el gerente. `hasta` = donde ya no recoge toques: su salida o la entrada siguiente. */
export function renglonesDe(toques: Toque[], desde: Date, hasta: Date | null, delGerente: ReadonlySet<string>): Renglon[] {
  const inicios = new Map(toques.filter(t => t.tipo === 'INICIO').map(t => [t.llave, t]))
  const enOrden = toques
    .filter(t => t.tipo !== 'GERENTE')
    .flatMap(t => {
      const suyo = t.tipo === 'REGRESO' && t.nombra ? inicios.get(t.nombra) : undefined
      if (suyo?.tope && t.hora >= suyo.tope) return []
      const hora = Math.max(+t.hora, +(suyo?.hora ?? 0))
      // A la misma hora: el regreso de otro, el inicio y su regreso. No depende de cuál llegó antes.
      return [{ t, hora, lugar: t.tipo === 'INICIO' ? 1 : suyo && +suyo.hora === hora ? 2 : 0 }]
    })
    .filter(x => x.hora >= +desde && (!hasta || x.hora < +hasta))
    .sort((a, b) => a.hora - b.hora || a.lugar - b.lugar || (a.t.llave < b.t.llave ? -1 : 1))
  // ¿Llegó después de que el gerente corrigiera algo de este turno, y es de antes? Se mira cada vez y no al llegar: su segunda entrada puede
  // faltar todavía, y decidido entonces daba distinto según qué aparato subiera primero (Codex, código r18 #1).
  const corrigio = toques.filter(t => t.tipo === 'GERENTE' && +t.hora >= delMinuto(+desde) && (!hasta || t.hora < hasta))
  const llegoTarde = (t: Toque) => corrigio.some(g => t.hora < g.createdAt && g.createdAt < t.createdAt)
  return enOrden.flatMap(({ t }, i): Renglon[] => {
    if (t.tipo !== 'INICIO' || delGerente.has(t.llave)) return []
    const sigue = enOrden[i + 1]
    const suyo = { llave: t.llave, inicio: t.hora, llaveFin: null, horaDelAparato: t.horaDelAparato }
    if (!t.cuenta || llegoTarde(t)) return [{ ...suyo, fin: t.hora }]
    if (t.tope && !(sigue?.t.tipo === 'REGRESO' && sigue.hora < +t.tope)) {
      return [{ ...suyo, fin: new Date(Math.min(+t.tope, sigue?.hora ?? Infinity, +(hasta ?? Infinity))) }]
    }
    if (sigue?.t.tipo === 'INICIO') return [{ ...suyo, fin: t.hora }]
    if (!sigue) return [{ ...suyo, fin: null }]
    return [{ ...suyo, fin: new Date(sigue.hora), llaveFin: sigue.t.llave, horaDelAparato: t.horaDelAparato || sigue.t.horaDelAparato }]
  })
}

const DEL_TURNO = {
  id: true,
  clockInTime: true,
  clockOutTime: true,
  autoClockOut: true,
  limiteOlvidada: true,
  editedBy: true,
  validationStatus: true,
  venue: { select: { timezone: true } },
  breaks: true,
} as const satisfies Prisma.TimeEntrySelect
type Turno = Prisma.TimeEntryGetPayload<{ select: typeof DEL_TURNO }> & {
  hasta: Date | null
  /** No trabajó aquí antes de éste. */
  esElPrimero: boolean
}
type Descanso = Turno['breaks'][number]

/** Un descanso de antes de que se guardaran los toques, o iniciado sin llave, se conoce por su id. */
const PREFIJO = 'descanso:'
const llaveDe = (b: { id: string; llaveInicio: string | null }) => b.llaveInicio ?? PREFIJO + b.id

/** Las horas que el gerente ya revisó no se mueven solas. */
const revisado = (t: Turno) => t.clockOutTime !== null && (t.editedBy !== null || t.validationStatus !== 'PENDING')

/**
 * Los turnos de la persona aquí alrededor de esas horas y todos los que hay en medio, con su fila tomada. La agregada a mano no es de ningún
 * aparato: no recoge toques.
 */
async function turnosAlrededor(tx: Tx, q: Quien, horas: Date[]): Promise<Turno[]> {
  const [primera, ultima] = [new Date(Math.min(...horas.map(Number))), new Date(Math.max(...horas.map(Number)))]
  const suyos = { ...q, agregadaAMano: false }
  const select = { id: true } as const
  const antes = await tx.timeEntry.findMany({
    where: { ...suyos, clockInTime: { lte: primera } },
    orderBy: { clockInTime: 'desc' },
    take: TURNOS_ANTES,
    select,
  })
  // Un inicio y su regreso caben en una semana: son unos cuantos.
  const enMedio = await tx.timeEntry.findMany({ where: { ...suyos, clockInTime: { gt: primera, lte: ultima } }, take: POR_PAGINA, select })
  const despues = await tx.timeEntry.findMany({
    where: { ...suyos, clockInTime: { gt: ultima } },
    orderBy: { clockInTime: 'asc' },
    take: 1,
    select,
  })
  const ids = [...antes, ...enMedio, ...despues].map(t => t.id)
  if (!ids.length) return []
  // La checada primero y el descanso después, como todos los que cierran un turno. Quien no usa el candado de la persona (iniciar un descanso
  // con internet, el cierre automático) espera aquí, y lo que se lee ya no cambia.
  await tx.$queryRaw`SELECT id FROM "time_entries" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
  const turnos = await tx.timeEntry.findMany({
    where: { id: { in: ids } },
    orderBy: { clockInTime: 'asc' },
    take: ids.length,
    select: DEL_TURNO,
  })
  return turnos.map((t, i) => {
    // El cierre del sistema no es una salida: hasta su límite, lo que suba tarde todavía es de este turno.
    const salida =
      t.clockOutTime &&
      (t.autoClockOut ? limiteDeUnCierre(t.clockInTime, t.venue.timezone, t.clockOutTime, t.limiteOlvidada) : t.clockOutTime)
    const siguiente = turnos[i + 1]?.clockInTime ?? null
    const hasta = salida && siguiente ? (salida < siguiente ? salida : siguiente) : (salida ?? siguiente)
    return { ...t, hasta, esElPrimero: i === 0 && antes.length < TURNOS_ANTES }
  })
}

const ultimoAntesDe = (turnos: Turno[], hora: number) => turnos.filter(t => +t.clockInTime <= hora).at(-1) ?? null
const contiene = (t: Turno, hora: number) => hora >= +t.clockInTime && (!t.hasta || hora < +t.hasta)

/**
 * Dónde se enseña, en cero, un inicio que no es de ningún turno: en el más cercano a su hora. Sin una entrada después, en ninguno: todavía puede
 * llegar la suya. Con ella, la suya ya no puede entrar, y sin enseñarlo el gerente no sabría que lo marcó (hz:47a60776:D7, código r12 #1).
 * Tampoco si es de antes de los que se miran: ahí puede tener el suyo.
 */
function elMasCercano(turnos: Turno[], hora: number): Turno | null {
  const despues = turnos.find(t => +t.clockInTime > hora)
  if (!despues) return null
  const antes = ultimoAntesDe(turnos, hora)
  const falta = +despues.clockInTime - hora
  if (!antes && !despues.esElPrimero) return null
  return antes && hora - +antes.hasta! <= falta ? antes : despues
}

/**
 * Lo que dicen los renglones que escribió otro (`break/start` y `break/end`, un SERVIDOR anterior, los de antes) y no está en los toques. El fin
 * que puso el sistema o la salida al cerrar no es un regreso, y el del gerente no es de nadie que marcó: sólo deja el hecho de su corrección.
 */
function toquesQueFaltan(t: Turno, hay: ReadonlyMap<string, Toque>): Toque[] {
  const base = { horaDelAparato: false, nombra: null, cuenta: true, tope: null }
  return t.breaks
    .flatMap((b): Toque[] => {
      if (b.corregidoAt) {
        return [{ ...base, tipo: 'GERENTE', llave: `gerente:${b.id}:${+b.corregidoAt}`, hora: b.startTime, createdAt: b.corregidoAt }]
      }
      const llave = llaveDe(b)
      // Una comida sin `llaveFin` acabó en su tope, en su salida o en lo siguiente que marcó: nadie marcó ese fin.
      if (hay.get(llave)?.tope && !b.llaveFin) return []
      // En cero y sin que lo cerrara el sistema: un SERVIDOR anterior lo recortó, y ya no se sabe a qué hora regresó. No se vuelve a abrir.
      const cuenta = t.autoClockOut || !sinRegreso(b)
      // Se inició con internet: llegó a su hora.
      const inicio: Toque = { ...base, tipo: 'INICIO', llave, hora: b.startTime, cuenta, createdAt: b.startTime }
      const loMarco = b.endTime && (b.llaveFin || (b.endTime > b.startTime && +b.endTime !== +(t.clockOutTime ?? 0)))
      if (!loMarco) return [inicio]
      const regreso = { llave: b.llaveFin ?? `regreso:${b.id}`, hora: b.endTime!, horaDelAparato: b.horaDelAparato }
      return [inicio, { ...base, ...regreso, tipo: 'REGRESO', nombra: llave, createdAt: b.updatedAt }]
    })
    .filter(x => !hay.has(x.llave))
}

/**
 * Los toques de esos turnos, con lo que falte ya guardado. El turno `yaGuardados` no se vuelve a leer: con su salida recién cambiada, el fin que
 * puso el cierre parecería un regreso (`guardarLoQueDicen` ya guardó lo suyo antes de cambiarla).
 */
async function toquesDe(tx: Tx, q: Quien, turnos: Turno[], horas: Date[], yaGuardados?: string): Promise<Toque[]> {
  // Desde una semana antes: también los que esperaban una entrada que ya no llegó.
  const desde = new Date(Math.min(...turnos.map(t => +t.clockInTime), ...horas.map(Number)) - SEMANA)
  // Por páginas: si se dejara fuera un regreso, su descanso se alargaría hasta la salida.
  const toques: Toque[] = []
  for (let cursor: string | undefined; ; ) {
    const pagina = await tx.toqueDeDescanso.findMany({
      where: { ...q, hora: { gte: desde } },
      orderBy: [{ hora: 'asc' }, { llave: 'asc' }, { id: 'asc' }],
      take: POR_PAGINA,
      ...(cursor ? { cursor: { llave: cursor }, skip: 1 } : {}),
      select: DEL_TOQUE,
    })
    toques.push(...pagina)
    if (pagina.length < POR_PAGINA) break
    cursor = pagina[pagina.length - 1].llave
  }
  const hay = new Map(toques.map(t => [t.llave, t]))
  const faltan = turnos.filter(t => t.id !== yaGuardados).flatMap(t => toquesQueFaltan(t, hay))
  if (faltan.length) await tx.toqueDeDescanso.createMany({ data: faltan.map(t => ({ ...q, ...t })), skipDuplicates: true })
  return [...toques, ...faltan]
}

/** De esos inicios, los que ya corrigió el gerente. Se busca por su llave: al irse con la hora que él le puso, pudo quedar varios turnos después. */
async function delGerente(tx: Tx, toques: Toque[]): Promise<Set<string>> {
  const llaves = toques.filter(t => t.tipo === 'INICIO').map(t => t.llave)
  const ids = llaves.filter(l => l.startsWith(PREFIJO)).map(l => l.slice(PREFIJO.length))
  const suyos = await tx.timeEntryBreak.findMany({
    where: { corregidoAt: { not: null }, OR: [{ llaveInicio: { in: llaves } }, { id: { in: ids } }] },
    select: { id: true, llaveInicio: true },
    take: llaves.length,
  })
  return new Set(suyos.map(llaveDe))
}

export interface ToqueNuevo {
  tipo: 'INICIO' | 'REGRESO'
  llave: string
  hora: Date
  horaDelAparato: boolean
  /** En un regreso, el descanso que la caja conoce: la llave de su inicio o el id de su renglón. */
  nombra: string | null
  /** Sólo el inicio de una comida. */
  tope?: Date
  latitude?: number
  longitude?: number
  accuracy?: number
  ubicacionFalsa?: boolean
}

/**
 * Guarda lo que ella marcó y rehace lo que cambia. El mismo toque otra vez no cambia nada. Sin `turno`, su entrada no ha llegado: queda guardado
 * y la espera. Con el candado de la persona ya tomado.
 */
export async function registrarToque(tx: Tx, q: Quien, v: ToqueNuevo) {
  const ya = await yaGuardado(tx, v.llave)
  if (ya) {
    if (ya.staffId !== q.staffId || ya.venueId !== q.venueId) throw llaveReusada()
    const ultimo = ultimoAntesDe(await turnosAlrededor(tx, q, [ya.hora]), +ya.hora)
    const turno = ultimo && contiene(ultimo, +ya.hora) ? ultimo : null
    return { repetida: true, hora: ya.hora, turno, ultimo, renglones: [], nombra: null, inicioEnCamino: false }
  }
  const fila = v.nombra
    ? await tx.timeEntryBreak.findFirst({
        where: { timeEntry: q, OR: [{ id: v.nombra }, { llaveInicio: v.nombra }] },
        select: { id: true, llaveInicio: true, startTime: true, corregidoAt: true },
      })
    : null
  const nombra = fila ? llaveDe(fila) : v.nombra
  // El inicio que nombra, o los regresos que ya lo nombraban y lo estaban esperando: también cambian de lugar.
  const ligados = await tx.toqueDeDescanso.findMany({
    where: { ...q, OR: [{ nombra: v.llave }, ...(nombra ? [{ llave: nombra }] : [])] },
    orderBy: { hora: 'asc' },
    take: 100,
    select: { llave: true, hora: true },
  })
  // Un regreso sólo cuenta en un lugar: a su hora, o a la del inicio que nombra si es después. La que le puso el gerente a ese inicio no es la que
  // ella marcó: con ella se buscaría en otro turno.
  const suInicio = ligados.find(t => t.llave === nombra)?.hora ?? (fila && !fila.corregidoAt ? fila.startTime : v.hora)
  const horas = v.tipo === 'REGRESO' ? [suInicio > v.hora ? suInicio : v.hora] : [v.hora, ...ligados.map(t => t.hora)]
  const r = await rehacerDescansos(tx, q, horas, { nuevo: { ...v, nombra } })
  return { ...r, repetida: false, hora: v.hora, nombra, inicioEnCamino: !!nombra && !fila && !ligados.some(t => t.llave === nombra) }
}

async function yaGuardado(tx: Tx, llave: string) {
  const t = await tx.toqueDeDescanso.findUnique({ where: { llave }, select: { staffId: true, venueId: true, hora: true } })
  if (t) return t
  // Lo escribió un SERVIDOR anterior, o entró por `break/start` y se perdió la respuesta: vive en su renglón.
  const b = await tx.timeEntryBreak.findFirst({
    where: { OR: [{ llaveInicio: llave }, { llaveFin: llave }] },
    select: { llaveInicio: true, startTime: true, endTime: true, timeEntry: { select: { staffId: true, venueId: true } } },
  })
  return b && { ...b.timeEntry, hora: b.llaveInicio === llave ? b.startTime : b.endTime! }
}

/**
 * Vuelve a calcular los descansos de los turnos de esas horas y deja sus renglones como dice la regla: es el único que escribe los que no tocó
 * el gerente. Con el candado de la persona ya tomado, y DESPUÉS de escribir la entrada o la salida que cambió.
 *
 * Con `nuevo` guarda antes ese toque. Si movería horas que el gerente ya revisó, YA_TIENE_SALIDA (y no se guarda). `deSuSalida` es el turno cuya
 * salida se acaba de escribir: sus horas se cuentan siempre, aunque ya esté revisado.
 */
export async function rehacerDescansos(
  tx: Tx,
  q: Quien,
  horas: Date[],
  { nuevo, deSuSalida }: { nuevo?: ToqueNuevo; deSuSalida?: string } = {},
) {
  const turnos = await turnosAlrededor(tx, q, horas)
  const afectados = new Set([...turnos.filter(t => t.id === deSuSalida), ...horas.flatMap(h => ultimoAntesDe(turnos, +h) ?? [])])
  // Un renglón que ya no cae en su turno se va con el turno en que sí.
  for (const t of [...afectados]) {
    for (const b of t.breaks) {
      const suyo = contiene(t, +b.startTime) ? null : ultimoAntesDe(turnos, +b.startTime)
      if (suyo) afectados.add(suyo)
    }
  }
  const toques = await toquesDe(tx, q, [...afectados], horas, deSuSalida)

  let hora = 0
  if (nuevo) {
    const toque: Toque = { tope: null, ...nuevo, cuenta: true, createdAt: new Date() }
    await tx.toqueDeDescanso.create({ data: { ...q, ...toque } })
    toques.push(toque)
    hora = Math.max(+nuevo.hora, ...toques.filter(t => t.tipo === 'INICIO' && t.llave === nuevo.nombra).map(t => +t.hora))
  }
  const ultimo = nuevo ? ultimoAntesDe(turnos, hora) : null
  const turno = ultimo && contiene(ultimo, hora) ? ultimo : null
  const intocable = (t: Turno) => t.id !== deSuSalida && revisado(t)
  /** Lo que empieza fuera de ese turno no suma en él: ponerlo o llevárselo no mueve las horas que ya se revisaron. */
  const fijo = (t: Turno, inicio: Date) => intocable(t) && inicio >= t.clockInTime && inicio < t.clockOutTime!

  const deCual = new Map(turnos.flatMap(t => t.breaks.map(b => [llaveDe(b), { b, t }] as const)))
  const cambios: { t: Turno; de?: { b: Descanso; t: Turno }; r: Renglon; fin: Date | null }[] = []
  const dejar = (t: Turno, r: Renglon) => {
    const de = deCual.get(r.llave)
    // El que sigue abierto acaba con el turno, aunque lo haya cerrado el sistema.
    const fin = r.fin ?? (t.clockOutTime && new Date(Math.max(+r.inicio, +t.clockOutTime)))
    const igual =
      de?.t === t &&
      +de.b.startTime === +r.inicio &&
      +(de.b.endTime ?? 0) === +(fin ?? 0) &&
      de.b.horaDelAparato === r.horaDelAparato &&
      // Los de antes no dicen qué toque los terminó, y así se quedan; uno en cero sí tiene que decirlo: si no, es «sin regreso».
      (de.b.llaveFin === r.llaveFin || (de.b.llaveFin === null && +fin! !== +r.inicio))
    if (igual) return
    if (t === turno && intocable(t)) throw yaTieneSalida(t)
    if (!fijo(t, r.inicio) && !(de && fijo(de.t, de.b.startTime))) cambios.push({ t, de, r, fin })
  }
  const suyos = await delGerente(tx, toques)
  const quedan = new Map([...afectados].map(t => [t, renglonesDe(toques, t.clockInTime, t.hasta, suyos)]))
  for (const [t, renglones] of quedan) for (const r of renglones) dejar(t, r)
  // El que no es de ningún turno queda a la vista, en cero. Mientras espera su entrada, sólo se queda donde ya estaba.
  for (const x of toques) {
    if (x.tipo !== 'INICIO' || suyos.has(x.llave) || turnos.some(t => contiene(t, +x.hora))) continue
    const t = elMasCercano(turnos, +x.hora) ?? deCual.get(x.llave)?.t
    if (t) dejar(t, { llave: x.llave, inicio: x.hora, fin: x.hora, llaveFin: null, horaDelAparato: x.horaDelAparato })
  }

  const porContar = new Set(turnos.filter(t => t.id === deSuSalida))
  // Lo que escribió el gerente también es del turno de su hora: si la segunda entrada subió después, se va con ella tal como él lo dejó.
  for (const t of afectados) {
    for (const b of t.breaks) {
      if (!b.corregidoAt || fijo(t, b.startTime)) continue
      const suyo = turnos.filter(u => delMinuto(+u.clockInTime) <= +b.startTime).at(-1)
      if (!suyo || suyo === t || intocable(suyo) || (suyo.hasta && b.startTime >= suyo.hasta)) continue
      await tx.timeEntryBreak.update({ where: { id: b.id }, data: { timeEntryId: suyo.id } })
      porContar.add(t).add(suyo)
    }
  }
  // `llaveFin` es única: primero la suelta quien la tenía.
  const fines = cambios.flatMap(c => c.r.llaveFin ?? [])
  if (fines.length) await tx.timeEntryBreak.updateMany({ where: { llaveFin: { in: fines } }, data: { llaveFin: null } })
  for (const { t, de, r, fin } of cambios) {
    const data = { timeEntryId: t.id, startTime: r.inicio, endTime: fin, llaveFin: r.llaveFin, horaDelAparato: r.horaDelAparato }
    if (de) await tx.timeEntryBreak.update({ where: { id: de.b.id }, data })
    else await tx.timeEntryBreak.create({ data: { ...data, llaveInicio: r.llave } })
    porContar.add(t).add(de?.t ?? t)
  }
  for (const t of porContar) if (!intocable(t)) await contarLaChecada(tx, t)
  return { turno, ultimo, renglones: (ultimo && quedan.get(ultimo)) ?? [] }
}

/**
 * Va en TODA entrada que marca la persona, en el aparato que sea y después de crearla: los descansos que subieron antes la estaban esperando, y el
 * turno anterior acaba aquí. Con el candado de la persona ya tomado.
 */
export const alEntrar = (tx: Tx, q: Quien, entrada: Date) => rehacerDescansos(tx, q, [new Date(+entrada - 1), entrada])

/**
 * Lo que se descuenta al cerrar un turno, y sus horas: la ÚNICA cuenta. De cada descanso, sólo lo que cae dentro del turno; uno sin terminar llega
 * a la salida. Lo que dos comparten se descuenta una vez: el que puso el gerente no lo mueve nada, y el de ella puede acabar unos segundos dentro
 * de él. Las horas nunca son negativas (un celular de campo puede mandar su entrada un poco adelantada) ni más de lo que cabe en la columna.
 */
export function cuentaDelTurno(descansos: { startTime: Date; endTime: Date | null }[], entrada: Date, salida: Date) {
  const tramos = descansos.map((b): [number, number] => [Math.max(+b.startTime, +entrada), Math.min(+(b.endTime ?? salida), +salida)])
  // En milisegundos enteros y con una sola división: sumando minutos con decimales, las mismas horas salían 7.20 o 7.21 según el orden.
  const ms = Math.round(minutosDeLaUnion(tramos.filter(([de, a]) => a > de)) * MINUTO)
  const horas = Number(((+salida - +entrada - ms) / (60 * MINUTO)).toFixed(2))
  return { breakMinutes: Math.round(ms / MINUTO), totalHours: Math.min(Math.max(0, horas), MAX_HORAS) }
}

/** El turno abierto dice si está en descanso; el que ya se cerró recalcula sus horas. */
export async function contarLaChecada(tx: Tx, t: { id: string; clockInTime: Date; clockOutTime: Date | null }) {
  const descansos: { id: string; startTime: Date; endTime: Date | null }[] = []
  // Por páginas: ninguno se pierde en silencio.
  for (let cursor: string | undefined; ; ) {
    const pagina = await tx.timeEntryBreak.findMany({
      where: { timeEntryId: t.id },
      select: { id: true, startTime: true, endTime: true },
      orderBy: { id: 'asc' },
      take: POR_PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    descansos.push(...pagina)
    if (pagina.length < POR_PAGINA) break
    cursor = pagina[pagina.length - 1].id
  }
  const data = t.clockOutTime
    ? cuentaDelTurno(descansos, t.clockInTime, t.clockOutTime)
    : { status: descansos.some(b => !b.endTime) ? TimeEntryStatus.ON_BREAK : TimeEntryStatus.CLOCKED_IN }
  await tx.timeEntry.update({ where: { id: t.id }, data })
}

/**
 * Guarda como toques lo que AHORA dicen los renglones de ese turno. Va antes de cambiarle la salida (con la nueva ya no se sabría que un fin lo
 * puso el cierre, y no la persona) y antes de que el gerente mueva uno.
 */
export async function guardarLoQueDicen(tx: Tx, q: Quien, turno: { id: string; clockInTime: Date }) {
  const t = (await turnosAlrededor(tx, q, [turno.clockInTime])).find(x => x.id === turno.id)
  if (t) await toquesDe(tx, q, [t], []) // la agregada a mano no tiene
}

/**
 * Justo antes de que el gerente corrija, quite o agregue un descanso. Guarda el hecho con la hora que tenía el que va a cambiar (el de la hora
 * que le puso sale solo, de su renglón) y deja fijos en cero los que él ve en cero: nada los estira después. También los que sólo se enseñan en
 * ese turno mientras llega su entrada.
 */
export async function antesDeCorregir(
  tx: Tx,
  q: Quien,
  turno: { id: string; clockInTime: Date; breaks: Pick<Descanso, 'id' | 'llaveInicio' | 'startTime' | 'endTime' | 'corregidoAt'>[] },
  cambia: { id: string; startTime: Date } | null,
  cuando: Date,
) {
  await guardarLoQueDicen(tx, q, turno)
  const enCero = turno.breaks.filter(b => !b.corregidoAt && +b.startTime === +(b.endTime ?? 0)).map(llaveDe)
  if (enCero.length) await tx.toqueDeDescanso.updateMany({ where: { llave: { in: enCero } }, data: { cuenta: false } })
  if (cambia) {
    const llave = `gerente:${cambia.id}:${randomUUID()}`
    await tx.toqueDeDescanso.create({ data: { ...q, tipo: 'GERENTE', llave, hora: cambia.startTime, createdAt: cuando } })
  }
}
