import { BadRequestError, ConflictError } from '../../errors/AppError'

export const PREPARATION_STATES = ['HELD', 'PENDING', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED'] as const
export type PreparationState = (typeof PREPARATION_STATES)[number]
export type PreparationUrgency = { requestId: string; acknowledged: boolean }
export type PreparationCounts = Record<PreparationState, number> & { urgency?: PreparationUrgency | null }
export type PreparationAction = 'RELEASE' | 'START' | 'READY' | 'DELIVER' | 'CANCEL' | 'REOPEN' | 'URGENT' | 'ACK_URGENT' | 'CLEAR_URGENT'
export const PREPARATION_VERSION = 1

export function initialPreparation(quantity: number, kind: 'IMMEDIATE' | 'STANDARD'): PreparationCounts {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new BadRequestError('Cantidad de preparación inválida')
  return {
    HELD: kind === 'STANDARD' ? quantity : 0,
    PENDING: kind === 'IMMEDIATE' ? quantity : 0,
    PREPARING: 0,
    READY: 0,
    DELIVERED: 0,
    CANCELLED: 0,
  }
}

/** Invalid persisted progress must never be guessed into ready/delivered work. */
export function parsePreparation(value: unknown, quantity: number): PreparationCounts {
  const c = value as PreparationCounts | null
  if (
    !c ||
    PREPARATION_STATES.some(s => !Number.isSafeInteger(c[s]) || c[s] < 0) ||
    PREPARATION_STATES.reduce((n, s) => n + c[s], 0) !== quantity ||
    (c.urgency != null &&
      (typeof c.urgency.requestId !== 'string' ||
        !c.urgency.requestId.trim() ||
        c.urgency.requestId.length > 200 ||
        typeof c.urgency.acknowledged !== 'boolean'))
  ) {
    throw new ConflictError('El progreso de este producto requiere revisión', 'PREPARATION_INVALID')
  }
  return { ...c }
}

const transitions: Partial<Record<PreparationAction, [PreparationState, PreparationState]>> = {
  RELEASE: ['HELD', 'PENDING'],
  START: ['PENDING', 'PREPARING'],
  READY: ['PREPARING', 'READY'],
  DELIVER: ['READY', 'DELIVERED'],
}

/** La urgencia se apaga sola cuando ya no queda nada que hacer. */
const finishPriority = (counts: PreparationCounts): PreparationCounts =>
  counts.urgency && counts.HELD + counts.PENDING + counts.PREPARING === 0 ? { ...counts, urgency: null } : counts

export function transitionPreparation(
  before: PreparationCounts,
  action: PreparationAction,
  quantity: number,
  from?: PreparationState,
  reason?: string,
  urgencyRequestId?: string,
): PreparationCounts {
  if (!Number.isSafeInteger(quantity) || quantity < 1)
    throw new BadRequestError('Selecciona una cantidad entera mayor a cero', 'PREPARATION_QUANTITY_INVALID')
  if (action === 'URGENT' || action === 'ACK_URGENT' || action === 'CLEAR_URGENT') {
    if (quantity !== 1 || from !== undefined)
      throw new BadRequestError('La prioridad se aplica al producto, sin modificar cantidades.', 'PREPARATION_PRIORITY_INVALID')
    if (action === 'CLEAR_URGENT') return { ...before, urgency: null }
    if (before.HELD + before.PENDING + before.PREPARING === 0)
      throw new ConflictError('Este producto ya está listo o terminado. Revisa su estado.', 'PREPARATION_CONFLICT')
    if (action === 'ACK_URGENT') {
      if (!before.urgency) throw new ConflictError('Este producto ya no tiene un aviso urgente.', 'PREPARATION_CONFLICT')
      return { ...before, urgency: { ...before.urgency, acknowledged: true } }
    }
    if (!urgencyRequestId?.trim() || urgencyRequestId.length > 200)
      throw new BadRequestError('Falta identificar la solicitud urgente.', 'PREPARATION_PRIORITY_INVALID')
    return { ...before, HELD: 0, PENDING: before.PENDING + before.HELD, urgency: { requestId: urgencyRequestId, acknowledged: false } }
  }
  let pair = transitions[action]
  if (action === 'CANCEL' || action === 'REOPEN') {
    if (!reason?.trim() || reason.trim().length > 500)
      throw new BadRequestError('Escribe un motivo de hasta 500 caracteres', 'PREPARATION_REASON_REQUIRED')
    const allowed: PreparationState[] =
      action === 'CANCEL' ? ['HELD', 'PENDING', 'PREPARING', 'READY'] : ['CANCELLED', 'READY', 'DELIVERED']
    if (!from) {
      if (allowed.reduce((sum, state) => sum + before[state], 0) < quantity)
        throw new ConflictError('La cantidad o el estado cambió. Revisa el producto.', 'PREPARATION_CONFLICT')
      const after = { ...before }
      let remaining = quantity
      for (const state of allowed) {
        const count = Math.min(remaining, after[state])
        after[state] -= count
        remaining -= count
      }
      after[action === 'CANCEL' ? 'CANCELLED' : 'PENDING'] += quantity
      return finishPriority(after)
    }
    if (!allowed.includes(from)) throw new BadRequestError('Este estado no admite la acción seleccionada', 'PREPARATION_TRANSITION_INVALID')
    pair = [from, action === 'CANCEL' ? 'CANCELLED' : 'PENDING']
  }
  if (!pair || (from && from !== pair[0])) throw new BadRequestError('Transición de preparación inválida', 'PREPARATION_TRANSITION_INVALID')
  const [source, destination] = pair
  if (before[source] < quantity)
    throw new ConflictError('La cantidad o el estado cambió. Revisa el producto antes de continuar.', 'PREPARATION_CONFLICT', {
      current: before,
    })
  return finishPriority({ ...before, [source]: before[source] - quantity, [destination]: before[destination] + quantity })
}

/**
 * QA del conjunto (Flautas, 20-nov-2026): la caja y la cocina liberan el MISMO tiempo (o dos pantallas marcan listo lo mismo) casi a
 * la vez. La segunda llega con la revisión vieja, pero lo que pide YA es cierto: no queda nada en el estado de origen y al menos
 * `quantity` unidades ya pasaron por el de destino (sin contar lo cancelado). Entonces se responde éxito sin cambiar nada, como el
 * resto del mercado con un reintento idempotente. Cualquier otro cambio en medio (una cancelación, una liberación parcial) sigue siendo
 * conflicto. Sólo «Liberar» y «Marcar listo».
 */
export function accionYaCumplida(action: PreparationAction, c: PreparationCounts, quantity: number): boolean {
  if (action === 'RELEASE') return c.HELD === 0 && c.PENDING + c.PREPARING + c.READY + c.DELIVERED >= quantity
  if (action === 'READY') return c.PREPARING === 0 && c.READY + c.DELIVERED >= quantity
  return false
}

/** A product is deliverable only when EVERY routed station has that many ready units. */
export function deliverableQuantity(stations: PreparationCounts[]): number {
  return stations.length ? Math.min(...stations.map(c => c.READY)) : 0
}

/** Financial close is deliberately absent: paid and held food remain operational work. */
export function preparationTicketStatus(items: PreparationCounts[]): 'NEW' | 'PREPARING' | 'READY' | 'COMPLETED' {
  if (!items.length) return 'NEW'
  if (items.every(c => c.HELD + c.PENDING + c.PREPARING + c.READY === 0)) return 'COMPLETED'
  if (items.some(c => c.PREPARING > 0)) return 'PREPARING'
  if (items.every(c => c.HELD + c.PENDING === 0)) return 'READY'
  return 'NEW'
}

/**
 * D17 (founder, 20-nov-2026): la COCINA ya terminó su parte — nada retenido, pendiente ni preparando. Desde ese momento la comanda
 * sale del tablero (aunque falte que la caja marque «Entregado») y entra a «Recientes». Sin productos no hay nada terminado.
 */
export function cocinaTermino(items: PreparationCounts[]): boolean {
  return items.length > 0 && items.every(c => c.HELD + c.PENDING + c.PREPARING === 0)
}

/**
 * Lo que se escribe en la comanda cada vez que cambian sus productos. El estado sale de `preparationTicketStatus` (igual que
 * siempre: READY = falta entregar, y de eso viven «En servicio» de la caja y el cierre de pedidos de plataforma);
 * `kitchenDoneAt` guarda la PRIMERA vez que la cocina terminó y se borra si vuelve a tener trabajo.
 */
export function recalculoDeComanda(
  items: PreparationCounts[],
  previa: { kitchenDoneAt: Date | null },
  ahora: Date = new Date(),
  /** La acción le dio trabajo NUEVO a la cocina (más pendiente o preparando que antes): una comanda archivada vuelve al tablero. */
  nuevoTrabajo = false,
): {
  status: 'NEW' | 'PREPARING' | 'READY' | 'COMPLETED'
  completedAt: Date | null
  kitchenDoneAt: Date | null
  archivedAt?: null
  cancelNoticeAt?: null
} {
  const status = preparationTicketStatus(items)
  const termino = cocinaTermino(items)
  const terminoAhora = termino && previa.kitchenDoneAt == null
  return {
    status,
    completedAt: status === 'COMPLETED' ? ahora : null,
    kitchenDoneAt: termino ? (previa.kitchenDoneAt ?? ahora) : null,
    // Vuelve a tener trabajo: ya no es una comanda que sólo avisa que se canceló (hz:0555ee15:D28).
    ...(termino ? {} : { cancelNoticeAt: null }),
    // Codex r2 #2: la caja corrige un platillo de una comanda ya archivada (o «Deshacer» le gana al archivado): la cocina lo ve.
    // Codex r8 #4: la cocina la termina justo después del archivado: entra a «Recientes» su hora (el job la vuelve a archivar).
    ...(nuevoTrabajo || terminoAhora ? { archivedAt: null } : {}),
  }
}

/** Unidades que la cocina tiene que hacer YA (pendiente o preparando). */
export function trabajoDeCocina(c: PreparationCounts): number {
  return c.PENDING + c.PREPARING
}

/** Las que caben en la casilla de la caja (tres cifras). Un producto con más se cocina igual, pero no guarda sus horas. */
const PIEZAS_CON_HORA = 999

/**
 * `hora` para cada una de `piezas`, de un producto que lleva `cantidad`: el único lugar que arma una lista por pieza (hz:nube0000:na45839e).
 * La caja manda la cantidad sin tope, y una de millones sería una lista de millones en la memoria del servidor.
 */
export const horaPorPieza = (hora: Date, piezas: number, cantidad = piezas): Date[] =>
  cantidad > PIEZAS_CON_HORA ? [] : Array<Date>(piezas).fill(hora)

const listas = (c: PreparationCounts) => c.READY + c.DELIVERED
const sueltas = (c: PreparationCounts) => c.PENDING + c.PREPARING + listas(c)

/**
 * A qué hora se soltó y a qué hora quedó lista cada pieza (hz:nube0000:na45839e): la n-ésima hora es cuándo hubo n sueltas (o n listas).
 * Lo que se deshace recorta; cancelar no es trabajo de la cocina y no mueve ninguna (sale `{}`). Va en el mismo `updateMany` del avance.
 */
export function horasDelProducto(
  horas: { releasedTimes: Date[]; readyTimes: Date[] },
  antes: PreparationCounts,
  ahora: PreparationCounts,
  hora: Date,
): { releasedTimes?: Date[]; readyTimes?: Date[] } {
  if (ahora.CANCELLED > antes.CANCELLED) return {}
  const cantidad = PREPARATION_STATES.reduce((n, s) => n + ahora[s], 0)
  const porPieza = (guardadas: Date[], habia: number, hay: number) => {
    const quedan = guardadas.slice(0, Math.min(habia, hay))
    // Si a una pieza anterior le falta su hora, la nueva tampoco se guarda: quedaría en el lugar de la que falta.
    return quedan.length < habia ? quedan : [...quedan, ...horaPorPieza(hora, hay - habia, cantidad)]
  }
  return {
    releasedTimes: porPieza(horas.releasedTimes, sueltas(antes), sueltas(ahora)),
    readyTimes: porPieza(horas.readyTimes, listas(antes), listas(ahora)),
  }
}

/** «Deshacer» desde Recientes (D17): lo Listo vuelve a Preparando. Lo entregado y lo cancelado no se mueven. */
export function regresarListoAPreparando(before: PreparationCounts): PreparationCounts {
  return { ...before, PREPARING: before.PREPARING + before.READY, READY: 0 }
}

export type PasoDeTerminar = {
  action: 'RELEASE' | 'START' | 'READY'
  quantity: number
  before: PreparationCounts
  after: PreparationCounts
}

/**
 * hz:6ee38407:D2 «Terminar comanda» (dirección del 28-nov): la cocina aprieta, en orden, los botones de siempre con la cantidad completa
 * de cada estado: Liberar lo retenido, Preparar lo pendiente y Listo lo que se prepara. Cada paso es una transición normal (la misma
 * que usa un avance por producto), así que para cualquier otra tablet es lo mismo que si otra cocina hubiera marcado producto por
 * producto. Lo entregado y lo cancelado no se mueven. `keepHeld`: un producto de varias estaciones conserva su retenido (liberarlo es
 * de la caja, en todas sus estaciones a la vez).
 */
export function pasosParaTerminar(before: PreparationCounts, opts: { keepHeld: boolean }): PasoDeTerminar[] {
  const pasos: PasoDeTerminar[] = []
  let c = before
  for (const [action, origen] of [
    ['RELEASE', 'HELD'],
    ['START', 'PENDING'],
    ['READY', 'PREPARING'],
  ] as const) {
    if ((action === 'RELEASE' && opts.keepHeld) || c[origen] === 0) continue
    const after = transitionPreparation(c, action, c[origen])
    pasos.push({ action, quantity: c[origen], before: c, after })
    c = after
  }
  return pasos
}

/** Reuses the canonical permission catalog: KITCHEN has update, floor also has create, manager has cancel. */
export function preparationPermissions(action: PreparationAction): string[] {
  if (action === 'RELEASE' || action === 'DELIVER' || action === 'URGENT' || action === 'CLEAR_URGENT')
    return ['orders:update', 'orders:create']
  if (action === 'CANCEL' || action === 'REOPEN') return ['orders:update', 'orders:cancel']
  return ['orders:update']
}
