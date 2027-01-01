import { fraseDelCandado } from '@/mcp/planGate'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { tomarCandadoDeComandas } from './kitchenTicketAuthoring.service'
import { horaDeLaMarca } from '../shared/horaRealDelAparato'
import { KITCHEN_STALENESS_MS, LLAVE_DE_RONDA } from './kitchenTicketPlanning'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import {
  accionYaCumplida,
  horasDelProducto,
  pasosParaTerminar,
  type PasoDeTerminar,
  parsePreparation,
  type PreparationAction,
  type PreparationCounts,
  type PreparationState,
  recalculoDeComanda,
  regresarListoAPreparando,
  trabajoDeCocina,
  transitionPreparation,
  PREPARATION_VERSION,
  PREPARATION_STATES,
} from './kitchenPreparation'
import { textoDeCuentaAnulada } from '@/services/shared/cuentaCancelada'

export const preparationActionSchema = z.enum(
  ['RELEASE', 'START', 'READY', 'DELIVER', 'CANCEL', 'REOPEN', 'URGENT', 'ACK_URGENT', 'CLEAR_URGENT'],
  {
    errorMap: () => ({ message: 'Selecciona una acción de preparación válida' }),
  },
)
export const preparationCommandSchema = z
  .object({
    action: preparationActionSchema,
    reason: z.string().trim().max(500, 'El motivo admite hasta 500 caracteres').optional(),
    items: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128).optional(),
            externalId: z.string().min(1).max(256).optional(),
            sourceKey: z.string().min(1).max(256).optional(),
            stationId: z.string().min(1).max(128).nullable().optional(),
            expectedRevision: z.number().int().nonnegative(),
            quantity: z.number().int().positive(),
            from: z.enum(PREPARATION_STATES).optional(),
          })
          .strict()
          .refine(i => Boolean(i.id || (i.externalId && i.sourceKey)), 'Identifica cada producto por su comanda y renglón'),
      )
      .min(1, 'Selecciona al menos un producto')
      .max(100, 'Selecciona hasta 100 productos por operación'),
  })
  .strict()

export async function preparationCapabilities(venueId: string) {
  const [enabled, kitchenCanRelease] = await Promise.all([venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'), laCocinaPuedeLiberar(venueId)])
  return {
    version: PREPARATION_VERSION,
    intentType: 'KDS_ITEM_PROGRESS',
    replayLaneVersion: 1,
    urgencyVersion: 1,
    enabled,
    maxItems: 100,
    /** D17: la pantalla de cocina ofrece «Liberar» (campo nuevo; las apps viejas lo ignoran). */
    kitchenCanRelease,
    /**
     * D17: este servidor saca del tablero lo que la cocina terminó, lo enseña en «Recientes» y lo regresa con «Deshacer»
     * (`expectedDoneAt`). Sólo con esto la tablet nueva lo esconde también sin red (Codex r1 #7: contra un servidor viejo,
     * esconderlo dejaba la comanda sin «Deshacer»).
     */
    kitchenDoneVersion: 1,
    /** hz:6ee38407:D2: este servidor termina la comanda entera (`POST …/kds/orders/:id/finish`); sin esto la tablet no enseña el botón. */
    finishVersion: 1,
  }
}

/**
 * D17 (founder, 20-nov-2026): «La cocina puede liberar tiempos desde su pantalla», por negocio y apagado de fábrica. Vale lo que
 * diga AL REPRODUCIR la acción (Codex r4 simplificó: un historial con ventanas abría más casos de los que cerraba). Si el negocio lo
 * apagó mientras una tablet de cocina estaba sin red, lo que esa tablet liberó se rechaza visible en la cola.
 */
export async function laCocinaPuedeLiberar(venueId: string): Promise<boolean> {
  const settings = await prisma.venueSettings.findUnique({ where: { venueId }, select: { kitchenCanReleaseCourses: true } })
  return settings?.kitchenCanReleaseCourses === true
}

async function assertEnabled(venueId: string) {
  if (!(await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))) {
    // Planes libres B2-S2 (Codex b3 r2 #3): el plan que trae la pantalla de cocina; apagado o con la v1, «Pro» como siempre.
    const mensaje = await fraseDelCandado('KITCHEN_DISPLAY', venueId, {
      conPlan: plan => `El seguimiento de preparación requiere ${plan} y Pantalla de cocina.`,
      retirada: 'El seguimiento de preparación ya no se incluye en los planes.',
      escribenos: 'El seguimiento de preparación no viene en tu plan. Escríbenos para agregarlo.',
    })
    throw new ForbiddenError(mensaje, 'FEATURE_ACCESS_REQUIRED')
  }
}

/**
 * QA del conjunto (Flautas, 20-nov-2026): la caja y la cocina liberan el MISMO tiempo (o dos pantallas marcan listo lo mismo) casi a
 * la vez; la segunda llega con la revisión vieja. Es la MISMA petición, y se contesta como éxito sin cambiar nada, sólo si (Codex r4):
 * - es «Liberar» o «Marcar listo» y lo pedido ya se cumple entero (`accionYaCumplida`: nada retenido, o nada preparando);
 * - la revisión actual es justo la siguiente a la esperada (nadie más tocó la fila después; un ACK con otra revisión podía sacar otro
 *   papel «LIBERAR» en la caja);
 * - y esa revisión la escribió la MISMA acción, aplicada desde el mismo estado con la misma cantidad y el mismo origen (su bitácora):
 *   así una cancelación en medio o una transición inválida siguen siendo conflicto.
 * Cualquier otro caso es el conflicto de siempre.
 */
async function yaLaHizoOtroAparato(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    cuentas: string[]
    row: { id: string; quantity: number; preparation: Prisma.JsonValue; preparationRevision: number }
    action: PreparationAction
    item: { quantity: number; expectedRevision: number; from?: PreparationState }
  },
): Promise<boolean> {
  const { row, action, item } = a
  if ((action !== 'RELEASE' && action !== 'READY') || row.preparationRevision !== item.expectedRevision + 1) return false
  // Progreso ilegible o transición inválida: el conflicto de siempre. Un error de la base (desconexión) NO se atrapa: sube y la cola
  // lo reintenta como cualquier error transitorio, en vez de volverse un rechazo definitivo (Codex r5 #5).
  const sinError = <T>(f: () => T): T | null => {
    try {
      return f()
    } catch {
      return null
    }
  }
  if (!sinError(() => accionYaCumplida(action, parsePreparation(row.preparation, row.quantity), item.quantity))) return false
  const bitacora = await tx.activityLog.findFirst({
    where: {
      venueId: a.venueId,
      entity: 'KdsOrderItem',
      entityId: { in: a.cuentas },
      action: `KITCHEN_${action}`,
      data: { path: ['items'], array_contains: [{ id: row.id, revision: row.preparationRevision }] },
    },
    select: { data: true },
    orderBy: { createdAt: 'desc' },
  })
  const anterior = (
    (bitacora?.data as { items?: Array<{ id: string; revision: number; before: PreparationCounts; after: PreparationCounts }> })?.items ??
    []
  ).find(i => i.id === row.id && i.revision === row.preparationRevision)
  if (!anterior?.before || !anterior.after) return false
  const misma = sinError(() => transitionPreparation(anterior.before, action, item.quantity, item.from))
  return misma != null && PREPARATION_STATES.every(s => misma[s] === anterior.after[s])
}

export const TEXTO_COMANDA_VENCIDA =
  'Este producto llegó más de 12 horas después de pedirse: ya no salió en la pantalla de cocina y su marca no se aplicó.'
const CUENTA_POR_SINCRONIZAR = 'La cuenta y su comanda todavía están por sincronizar. La preparación sigue pendiente.'

/**
 * hz:f9598584:D1: lo pedido todavía no tiene comanda. Casi siempre su ronda viene en camino («reintenta»). Pero si la cola ya RECHAZÓ esa
 * ronda y su renglón no está en ninguna cuenta (la ruta con red guarda la venta antes que la comanda), esa comanda nunca va a existir: el
 * «reintenta» detenía para siempre los avances de cocina de las demás mesas del aparato. Basta un producto así: la acción va entera o no va.
 */
async function esperarSuComanda(
  db: Prisma.TransactionClient,
  venueId: string,
  faltantes: ReadonlyArray<{ externalId?: string; sourceKey?: string }>,
  mensaje: string,
): Promise<never> {
  const porRonda = new Map<string, string[]>()
  for (const { externalId, sourceKey } of faltantes) {
    const ronda = externalId ? LLAVE_DE_RONDA.exec(externalId)?.[1] : undefined
    if (ronda && sourceKey?.startsWith(`round:${ronda}:`)) porRonda.set(ronda, [...(porRonda.get(ronda) ?? []), externalId!])
  }
  const rechazadas = porRonda.size
    ? await db.posSyncIntent.findMany({
        where: { venueId, idempotencyKey: { in: [...porRonda.keys()] }, type: 'ADD_ITEMS', status: 'REJECTED' },
        select: { idempotencyKey: true },
        take: porRonda.size,
      })
    : []
  if (rechazadas.length > 0) {
    const renglones = [...new Set(rechazadas.flatMap(r => porRonda.get(r.idempotencyKey) ?? []))]
    const guardados = await db.orderItem.findMany({
      where: { externalId: { in: renglones }, order: { venueId } },
      select: { externalId: true },
      take: renglones.length,
    })
    if (new Set(guardados.map(g => g.externalId)).size < renglones.length) {
      throw new ConflictError(
        'El pedido de este producto no entró a la cuenta: ya no se prepara. Avisa a cocina y vuelve a mandarlo si todavía lo quieren.',
        'PREPARATION_ROUND_REJECTED',
      )
    }
  }
  // Auditoría r3 #2: a lo que se vendió hace más de 12 h no se le arma comanda (`planKitchenTickets`, misma hora): ésa tampoco va a existir.
  const limite = new Date(Date.now() - KITCHEN_STALENESS_MS)
  const pedidos = faltantes.flatMap(f => (f.externalId ? [f.externalId] : []))
  const vencido = await db.orderItem.findFirst({
    where: {
      externalId: { in: pedidos },
      order: { venueId },
      OR: [{ sentToKitchenAt: { lt: limite } }, { sentToKitchenAt: null, createdAt: { lt: limite } }],
    },
    select: { id: true },
  })
  if (vencido) throw new ConflictError(TEXTO_COMANDA_VENCIDA, 'PREPARATION_TICKET_TOO_OLD')
  throw new ConflictError(mensaje, 'PREPARATION_DEPENDENCY_PENDING')
}

/** Same reducer for every client. Exact selections, revision CAS, and audit are one atomic operation. */
export async function applyKitchenPreparation(
  venueId: string,
  orderId: string,
  value: unknown,
  staffId: string,
  intentId?: string,
  /** D17: el RELEASE pasó SÓLO por el interruptor de la cocina; se vuelve a medir aquí, con la fila de ajustes bloqueada. */
  liberacionDeCocina?: true,
) {
  const parsed = preparationCommandSchema.safeParse(value)
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message, 'PREPARATION_PAYLOAD_INVALID')
  const command = parsed.data
  await assertEnabled(venueId)
  if (!orderId) {
    if (intentId && command.items.every(item => !item.id && item.externalId && item.sourceKey)) {
      await esperarSuComanda(prisma, venueId, command.items, CUENTA_POR_SINCRONIZAR)
    }
    throw new NotFoundError('No encontramos esta cuenta')
  }
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Venue" WHERE id=${venueId} FOR KEY SHARE`
    if (liberacionDeCocina) {
      // Codex r1 #9: apagarlo mientras esta acción esperaba el candado no puede dejarla pasar con el permiso ya retirado.
      const [ajustes] = await tx.$queryRaw<Array<{ kitchenCanReleaseCourses: boolean }>>`
        SELECT "kitchenCanReleaseCourses" FROM "VenueSettings" WHERE "venueId" = ${venueId} FOR SHARE`
      if (ajustes?.kitchenCanReleaseCourses !== true) {
        throw new ForbiddenError('Este negocio ya no deja liberar tiempos desde la cocina. Lo libera la caja.', 'KITCHEN_RELEASE_DISABLED')
      }
    }
    const selectors = command.items.map(i =>
      i.id
        ? { id: i.id }
        : {
            externalLineId: i.externalId!,
            kdsOrder: { sourceKey: i.sourceKey!, ...(i.stationId !== undefined ? { printStationId: i.stationId } : {}) },
          },
    )
    // hz:9a3fa1e1:D3: tras separar la cuenta, el producto vive en una y su comanda sigue siendo de la otra. Se toman los candados de las
    // dos, en orden (como al unir y anular); si la comanda cambió de cuenta mientras se esperaba, la cola lo reintenta.
    // Por llaves de sin internet, `sourceKey` también va arriba: así entra por su índice y no recorre las comandas del negocio.
    const llaves = command.items.flatMap(i => (i.id ? [] : i.sourceKey!))
    const delNegocio = { venueId, ...(llaves.length === command.items.length ? { sourceKey: { in: llaves } } : {}) }
    const pedidas = await tx.kdsOrderItem.findMany({
      where: { kdsOrder: delNegocio, OR: selectors },
      select: { orderItemId: true, kdsOrder: { select: { orderId: true } } },
      take: 101,
    })
    const conCandado = new Set([orderId, ...pedidas.flatMap(p => p.kdsOrder.orderId ?? [])])
    for (const id of [...conCandado].sort()) await tomarCandadoDeComandas(tx, id)
    const order = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { id: true, status: true, mergedIntoOrderId: true } })
    if (!order) {
      if (intentId && command.items.every(item => !item.id && item.externalId && item.sourceKey)) {
        await esperarSuComanda(tx, venueId, command.items, CUENTA_POR_SINCRONIZAR)
      }
      throw new NotFoundError('No encontramos esta cuenta')
    }
    if (order.status === 'CANCELLED' || order.status === 'DELETED') {
      throw new ConflictError(
        textoDeCuentaAnulada(order.mergedIntoOrderId, 'La cuenta fue cancelada. Revisa la reposición antes de continuar.'),
        'PREPARATION_ORDER_CANCELLED',
      )
    }
    // Vale la cuenta donde vive hoy el producto (la hoja de la caja) y la de su comanda (la pantalla de cocina, y lo que se guardó sin
    // internet antes de separar). Ninguna otra.
    const renglones = await tx.orderItem.findMany({
      where: { id: { in: pedidas.flatMap(p => p.orderItemId ?? []) }, order: { venueId } },
      select: { id: true, orderId: true },
      take: 101,
    })
    const vivenAqui = renglones.filter(r => r.orderId === orderId).map(r => r.id)
    const deLaCuenta: Prisma.KdsOrderItemWhereInput = {
      OR: [{ kdsOrder: { orderId } }, { orderItemId: { in: vivenAqui } }],
    }
    const selected = await tx.kdsOrderItem.findMany({
      where: { kdsOrder: delNegocio, OR: selectors, AND: [deLaCuenta] },
      include: { kdsOrder: true },
      orderBy: { id: 'asc' },
      take: 101,
    })
    if (selected.some(r => r.kdsOrder.orderId && !conCandado.has(r.kdsOrder.orderId))) {
      throw new ConflictError('La comanda de cocina cambió de cuenta. Vuelve a intentar.', 'KDS_ORDER_OWNER_CHANGED')
    }
    // Lo pendiente de una cuenta que se unió o se anuló ya se mudó; lo terminado se queda con ella. Reabrirlo desde la cuenta nueva lo
    // regresaba a la cocina, que manda la cuenta de la comanda (cancelada) y ya no lo podía avanzar (auditoría r1 #1).
    const deOtraCuenta = [...new Set(selected.flatMap(r => r.kdsOrder.orderId ?? []))].filter(id => id !== orderId)
    const anulada =
      deOtraCuenta.length > 0 &&
      (await tx.order.findFirst({
        where: { id: { in: deOtraCuenta }, venueId, status: { in: ['CANCELLED', 'DELETED'] } },
        select: { mergedIntoOrderId: true },
      }))
    if (anulada) {
      throw new ConflictError(
        textoDeCuentaAnulada(anulada.mergedIntoOrderId, 'La cuenta fue cancelada. Revisa la reposición antes de continuar.'),
        'PREPARATION_ORDER_CANCELLED',
      )
    }
    const matches = command.items.map(i =>
      selected.filter(r =>
        i.id
          ? r.id === i.id
          : r.externalLineId === i.externalId &&
            r.kdsOrder.sourceKey === i.sourceKey &&
            (i.stationId === undefined || r.kdsOrder.printStationId === i.stationId),
      ),
    )
    const ids = matches.flatMap(m => m.map(r => r.id))
    if (selected.length !== command.items.length || matches.some(m => m.length !== 1) || new Set(ids).size !== ids.length) {
      const waitingForAuthoring =
        intentId &&
        matches.some(m => m.length === 0) &&
        matches.every((m, index) => m.length === 1 || (m.length === 0 && !command.items[index].id)) &&
        new Set(ids).size === ids.length
      if (waitingForAuthoring) {
        const missingExternalIds = [
          ...new Set(command.items.filter((_, index) => matches[index].length === 0).map(item => item.externalId!)),
        ]
        const alreadyAuthored = await tx.kdsOrderItem.count({
          where: { externalLineId: { in: missingExternalIds }, kdsOrder: { venueId, orderId } },
        })
        if (alreadyAuthored === 0) {
          await esperarSuComanda(
            tx,
            venueId,
            command.items.filter((_, index) => matches[index].length === 0),
            'La comanda todavía está por sincronizar. La acción de preparación sigue pendiente.',
          )
        }
      }
      throw new ConflictError('Los productos de la selección cambiaron. Recarga la comanda.', 'PREPARATION_ITEMS_CHANGED')
    }
    // D15 (Codex r1 #2): lo anulado en la caja no regresa a la cocina por ningún botón («Reabrir», «Liberar», «Preparar») ni por la
    // cola: ya no está en la cuenta. Permanente (la cola lo rechaza visible, no lo reintenta).
    if (selected.some(r => r.removedAt != null)) {
      throw new ConflictError('Este producto se canceló en la caja: ya no se prepara.', 'PREPARATION_ITEM_REMOVED')
    }
    if (selected.some(r => r.kdsOrder.preparationVersion !== PREPARATION_VERSION || r.preparation == null)) {
      throw new ConflictError(
        'Esta comanda usa el flujo anterior. Actualiza las apps antes de operar por producto.',
        'PREPARATION_VERSION_REQUIRED',
      )
    }
    // Priority targets only selected unfinished stations. A station that already
    // completed its work must not be released again to prioritize another station.
    const priority = ['URGENT', 'ACK_URGENT', 'CLEAR_URGENT'].includes(command.action)
    // D17 (Codex r6 #1): liberar es del producto entero, también desde la cocina (la caja necesita liberar todas sus estaciones
    // juntas); la pantalla de cocina no ofrece «Liberar» en un producto de varias estaciones (`stationCount` del tablero).
    const allStations = !priority && command.action !== 'START' && command.action !== 'READY'
    if (allStations) {
      const amounts = new Map<string, string>()
      matches.forEach(([row], index) => {
        const item = command.items[index]
        const key = row.orderItemId ?? row.id
        const selection = `${item.quantity}:${command.action === 'CANCEL' || command.action === 'REOPEN' ? '' : (item.from ?? '')}`
        if (amounts.has(key) && amounts.get(key) !== selection) {
          throw new ConflictError('Usa la misma cantidad y estado en todas las estaciones del producto.', 'PREPARATION_STATION_QUANTITY')
        }
        amounts.set(key, selection)
      })
      const sourceIds = [...new Set(selected.map(r => r.orderItemId).filter((id): id is string => Boolean(id)))]
      // Bounded exact-id batch, max 100 products × 50 stations. No venue-wide preload.
      const related = await tx.kdsOrderItem.findMany({
        where: {
          orderItemId: { in: sourceIds },
          kdsOrder: { venueId, preparationVersion: PREPARATION_VERSION },
          AND: [deLaCuenta],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 5001,
      })
      const chosen = new Set(ids)
      if (related.some(r => !chosen.has(r.id))) {
        throw new ConflictError(
          'Selecciona todas las estaciones del producto para liberar, entregar o corregir su preparación.',
          'PREPARATION_STATIONS_REQUIRED',
        )
      }
    }
    // La bitácora queda con la cuenta desde la que se hizo: la del producto o la de su comanda.
    const cuentas = [...new Set([...conCandado, ...renglones.map(r => r.orderId)])]
    // Validate the ENTIRE selection before the first write. Future rounds never enter this set.
    const urgencyRequestId = command.action === 'URGENT' ? (intentId ?? randomUUID()) : undefined
    // Las filas donde otro aparato ya hizo exactamente lo mismo (`accionYaCumplida`): no se escriben y se contestan como están.
    const yaCumplidas: (typeof selected)[number][] = []
    const updates: Array<{ row: (typeof selected)[number]; before: PreparationCounts; after: PreparationCounts }> = []
    for (const [index, [row]] of matches.entries()) {
      const item = command.items[index]
      if (row.preparationRevision !== item.expectedRevision) {
        if (intentId && row.preparationRevision < item.expectedRevision) {
          throw new ConflictError('Una acción anterior de este producto todavía está por sincronizar.', 'PREPARATION_REVISION_PENDING')
        }
        if (await yaLaHizoOtroAparato(tx, { venueId, cuentas, row, action: command.action, item })) {
          yaCumplidas.push(row)
          continue
        }
        throw new ConflictError('Otro compañero cambió este producto. Revisa su estado.', 'PREPARATION_CONFLICT', {
          id: row.id,
          preparationRevision: row.preparationRevision,
          preparation: row.preparation,
        })
      }
      const before = parsePreparation(row.preparation, row.quantity)
      updates.push({
        row,
        before,
        after: transitionPreparation(before, command.action, item.quantity, item.from, command.reason, urgencyRequestId),
      })
    }
    for (const { row, before, after } of updates) {
      const cas = await tx.kdsOrderItem.updateMany({
        // D15: `removedAt: null` también aquí (además de la guarda de arriba): lo anulado nunca vuelve a cocina.
        where: {
          id: row.id,
          preparationRevision: row.preparationRevision,
          removedAt: null,
          kdsOrder: { venueId, orderId: row.kdsOrder.orderId },
        },
        data: {
          preparation: after as Prisma.InputJsonValue,
          preparationRevision: { increment: 1 },
          ...horasDelProducto(row, before, after, horaDeLaMarca(row.kdsOrder.sentAt)),
        },
      })
      if (cas.count !== 1) throw new ConflictError('Otro compañero cambió el producto. Revisa su estado.', 'PREPARATION_CONFLICT')
    }
    // Sólo las comandas que de verdad cambiaron se recalculan y van a la bitácora.
    const ticketIds = [...new Set(updates.map(u => u.row.kdsOrderId))]
    const current = await tx.kdsOrderItem.findMany({
      where: { kdsOrderId: { in: ticketIds }, kdsOrder: { venueId } },
      select: { id: true, kdsOrderId: true, quantity: true, preparation: true },
      orderBy: { id: 'asc' },
      take: 5001,
    })
    if (current.length > 5000)
      throw new ConflictError('Divide esta comanda antes de actualizar su preparación.', 'PREPARATION_TICKET_TOO_LARGE')
    const afterById = new Map(updates.map(u => [u.row.id, u.after]))
    const previaById = new Map(selected.map(r => [r.kdsOrderId, r.kdsOrder]))
    for (const ticketId of ticketIds) {
      const counts = current
        .filter(r => r.kdsOrderId === ticketId)
        .map(r => afterById.get(r.id) ?? parsePreparation(r.preparation, r.quantity))
      const previa = previaById.get(ticketId)
      const suyas = updates.filter(u => u.row.kdsOrderId === ticketId)
      const nuevoTrabajo =
        suyas.reduce((n, u) => n + trabajoDeCocina(u.after), 0) > suyas.reduce((n, u) => n + trabajoDeCocina(u.before), 0)
      const ahora = new Date()
      const recalculo = recalculoDeComanda(counts, { kitchenDoneAt: previa?.kitchenDoneAt ?? null }, ahora, nuevoTrabajo)
      // hz:0555ee15:D28: «Cancelar preparación» desde la caja también puede dejar a la cocina sin nada: espera su «Enterado».
      const seQuedoSinNada = command.action === 'CANCEL' && recalculo.kitchenDoneAt != null && previa?.kitchenDoneAt == null
      await tx.kdsOrder.updateMany({
        where: { id: ticketId, venueId, preparationVersion: PREPARATION_VERSION },
        data: { ...recalculo, ...(seQuedoSinNada ? { cancelNoticeAt: ahora } : {}) },
      })
    }
    if (updates.length > 0)
      await tx.activityLog.create({
        data: {
          venueId,
          staffId,
          action: `KITCHEN_${command.action}`,
          entity: 'KdsOrderItem',
          entityId: orderId,
          data: {
            orderId,
            reason: command.reason ?? null,
            ...(liberacionDeCocina ? { liberadoDesdeLaCocina: true } : {}),
            items: updates.map(u => ({
              id: u.row.id,
              orderItemId: u.row.orderItemId,
              stationId: u.row.kdsOrder.printStationId,
              revision: u.row.preparationRevision + 1,
              before: u.before,
              after: u.after,
            })),
          },
        },
      })
    const hechas = new Map<string, { preparation: PreparationCounts; preparationRevision: number; yaAplicada?: true }>(
      updates.map(u => [u.row.id, { preparation: u.after, preparationRevision: u.row.preparationRevision + 1 }]),
    )
    // `yaAplicada`: otro aparato ya lo había hecho (nada cambió). Campo nuevo y opcional: el cliente que imprime el papel «LIBERAR»
    // puede no imprimirlo otra vez (Codex r5 #4; lo consume ANDROID en su servicio de entrega).
    for (const r of yaCumplidas)
      hechas.set(r.id, { preparation: r.preparation as PreparationCounts, preparationRevision: r.preparationRevision, yaAplicada: true })
    // El mismo cuerpo que un éxito normal, en el orden pedido: lo que se cambió con su estado nuevo y lo ya cumplido como está.
    const result = {
      orderId,
      items: matches.map(([row]) => ({ id: row.id, ...hechas.get(row.id)! })),
    }
    if (intentId) {
      // A lost response or a killed server after COMMIT must return the original outcome,
      // not leave PROCESSING while the kitchen quantities already changed.
      const confirmed = await tx.posSyncIntent.updateMany({
        where: { venueId, idempotencyKey: intentId, staffId, type: 'KDS_ITEM_PROGRESS', status: 'PROCESSING' },
        data: { status: 'ACKED', errorCode: null, resultJson: result as Prisma.InputJsonValue },
      })
      if (confirmed.count !== 1)
        throw new ConflictError('No se pudo confirmar esta acción. Actualiza su estado.', 'PREPARATION_INTENT_MISSING')
    }
    return result
  }, ORDER_LOCK_WAIT_BUDGET)
}

/**
 * «Deshacer» de una comanda con tiempos desde «Recientes» (D17). La cocina la quitó al dejar todo en Listo; si se equivocó, la
 * regresa: lo Listo de ESTA comanda vuelve a Preparando (lo entregado o cancelado no se toca), con el mismo candado de la cuenta,
 * el mismo CAS por revisión y su renglón en la bitácora que cualquier acción de cocina. Una acción encolada con la revisión vieja
 * choca después como cualquier conflicto de preparación (nunca se aplica encima). Sólo en línea, como el «Deshacer» de siempre.
 */
/** La ventana de «Recientes» (la misma de `listRecentKdsOrders`). */
export const RECIENTES_VENTANA_MS = 60 * 60 * 1000

export async function recallPreparationTicket(
  venueId: string,
  kdsOrderId: string,
  staffId: string | null,
  /** La hora en que la cocina terminó, tal como la vio la tablet en «Recientes» (Codex r1 #4: un «Deshacer» viejo no deshace un Listo nuevo). */
  expectedDoneAt: string | null,
) {
  const visto = expectedDoneAt ? new Date(expectedDoneAt) : null
  if (!visto || Number.isNaN(visto.getTime())) {
    throw new ConflictError('Actualiza la app de la pantalla de cocina para regresar una comanda con tiempos.', 'KDS_RECALL_NEEDS_UPDATE')
  }
  await assertEnabled(venueId)
  const cabeza = await prisma.kdsOrder.findFirst({
    where: { id: kdsOrderId, venueId, preparationVersion: PREPARATION_VERSION },
    select: { orderId: true },
  })
  if (!cabeza?.orderId) throw new NotFoundError('No hay una comanda terminada con ese id para regresar')
  const orderId = cabeza.orderId
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Venue" WHERE id=${venueId} FOR KEY SHARE`
    await tomarCandadoDeComandas(tx, orderId)
    const ticket = await tx.kdsOrder.findFirst({
      where: { id: kdsOrderId, venueId, orderId, preparationVersion: PREPARATION_VERSION },
      select: { id: true, status: true, kitchenDoneAt: true, archivedAt: true, sentAt: true },
    })
    if (!ticket || ticket.archivedAt) throw new NotFoundError('No hay una comanda terminada con ese id para regresar')
    if (ticket.status !== 'READY' && ticket.status !== 'COMPLETED') {
      throw new ConflictError('Esta comanda sigue en la pantalla de cocina: no hay que regresarla.', 'KDS_RECALL_NOT_DONE')
    }
    if (ticket.kitchenDoneAt?.getTime() !== visto.getTime()) {
      throw new ConflictError('Esta comanda cambió desde que abriste «Recientes». Vuelve a abrirlo.', 'KDS_RECALL_STALE')
    }
    // Codex r5 #6: «Recientes» es la última hora; una hoja que se quedó abierta no regresa comida que ya salió de esa ventana.
    if (Date.now() - visto.getTime() > RECIENTES_VENTANA_MS) {
      throw new ConflictError(
        'Pasó más de una hora desde que la cocina la terminó: ya no se regresa desde «Recientes».',
        'KDS_RECALL_EXPIRED',
      )
    }
    const order = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { status: true, mergedIntoOrderId: true } })
    if (!order || order.status === 'CANCELLED' || order.status === 'DELETED') {
      throw new ConflictError(
        textoDeCuentaAnulada(order?.mergedIntoOrderId, 'La cuenta fue cancelada. Ya no hay nada que regresar a la cocina.'),
        'PREPARATION_ORDER_CANCELLED',
      )
    }
    const rows = await tx.kdsOrderItem.findMany({
      where: { kdsOrderId: ticket.id, kdsOrder: { venueId, orderId } },
      select: {
        id: true,
        orderItemId: true,
        quantity: true,
        preparation: true,
        preparationRevision: true,
        releasedTimes: true,
        readyTimes: true,
      },
      orderBy: { id: 'asc' },
      take: 5001,
    })
    if (rows.length > 5000) throw new ConflictError('Divide esta comanda antes de regresarla.', 'PREPARATION_TICKET_TOO_LARGE')
    const antes = rows.map(r => ({ row: r, before: parsePreparation(r.preparation, r.quantity) }))
    const cambios = antes.filter(a => a.before.READY > 0).map(a => ({ ...a, after: regresarListoAPreparando(a.before) }))
    if (cambios.length === 0) {
      throw new ConflictError(
        'Ya no queda nada listo en esta comanda: se entregó o se canceló. No hay qué regresar a la cocina.',
        'KDS_RECALL_NOTHING_READY',
      )
    }
    for (const { row, before, after } of cambios) {
      const cas = await tx.kdsOrderItem.updateMany({
        where: { id: row.id, preparationRevision: row.preparationRevision, kdsOrder: { venueId, orderId } },
        data: {
          preparation: after as Prisma.InputJsonValue,
          preparationRevision: { increment: 1 },
          ...horasDelProducto(row, before, after, horaDeLaMarca(ticket.sentAt)),
        },
      })
      if (cas.count !== 1) throw new ConflictError('Otro compañero cambió el producto. Revisa su estado.', 'PREPARATION_CONFLICT')
    }
    const despues = new Map(cambios.map(c => [c.row.id, c.after]))
    await tx.kdsOrder.updateMany({
      where: { id: ticket.id, venueId, preparationVersion: PREPARATION_VERSION },
      // «Deshacer» siempre le devuelve trabajo a la cocina: si el archivado le ganó por un instante, la comanda vuelve al tablero.
      data: recalculoDeComanda(
        antes.map(a => despues.get(a.row.id) ?? a.before),
        { kitchenDoneAt: ticket.kitchenDoneAt },
        new Date(),
        true,
      ),
    })
    await tx.activityLog.create({
      data: {
        venueId,
        staffId,
        action: 'KITCHEN_RECALL',
        entity: 'KdsOrderItem',
        entityId: orderId,
        data: {
          orderId,
          kdsOrderId: ticket.id,
          items: cambios.map(c => ({
            id: c.row.id,
            orderItemId: c.row.orderItemId,
            revision: c.row.preparationRevision + 1,
            before: c.before,
            after: c.after,
          })),
        } as Prisma.InputJsonValue,
      },
    })
    return { kdsOrderId: ticket.id, orderId, items: cambios.length }
  }, ORDER_LOCK_WAIT_BUDGET)
}

/**
 * hz:6ee38407:D2 «Terminar comanda» (founder, 27-nov-2026: un toque, sin PIN, sólo con internet; como «Complete Ticket» de Square).
 * Llamada directa, no pasa por la cola: en UNA transacción, con el mismo esqueleto que «Deshacer» (candado del venue y de la cuenta,
 * sólo v1, cuenta anulada → error, CAS por revisión), todo lo retenido, pendiente o preparando de la comanda queda Listo apretando
 * los botones de siempre (`pasosParaTerminar`: Liberar → Preparar → Listo, cada uno con su revisión y su bitácora). Lo anulado
 * en la caja se salta. Un producto de varias estaciones conserva su retenido (regla F: lo libera la caja en todas; las hermanas se
 * cuentan aquí, no con el conteo recortado del tablero) y lo dice en `pendientesDeLiberar`. `vistas` es la revisión que vio la
 * cocina de cada fila: si algo cambió (otro «Deshacer» en medio), 409 sin escribir (regla B). Sin nada que terminar contesta como
 * está, sin escribir ni comparar `vistas` (repetirlo no hace nada). Si no queda nada porque la caja lo canceló, es el «Enterado» de la
 * cocina: quita `cancelNoticeAt` (hz:0555ee15:D28).
 */
export async function finishPreparationTicket(
  venueId: string,
  kdsOrderId: string,
  staffId: string | null,
  vistas: Array<{ id: string; preparationRevision: number }>,
): Promise<{
  kdsOrderId: string
  orderId: string
  terminada: boolean
  pendientesDeLiberar: string[]
  items: Array<{ id: string; preparation: PreparationCounts; preparationRevision: number }>
}> {
  await assertEnabled(venueId)
  const cabeza = await prisma.kdsOrder.findFirst({
    where: { id: kdsOrderId, venueId, preparationVersion: PREPARATION_VERSION },
    select: { orderId: true },
  })
  if (!cabeza?.orderId) throw new NotFoundError('No hay una comanda con tiempos con ese id')
  const orderId = cabeza.orderId
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Venue" WHERE id=${venueId} FOR KEY SHARE`
    await tomarCandadoDeComandas(tx, orderId)
    const ticket = await tx.kdsOrder.findFirst({
      where: { id: kdsOrderId, venueId, orderId, preparationVersion: PREPARATION_VERSION },
      select: { id: true, kitchenDoneAt: true, cancelNoticeAt: true, printStationId: true, sentAt: true },
    })
    if (!ticket) throw new NotFoundError('No hay una comanda con tiempos con ese id')
    const rows = await tx.kdsOrderItem.findMany({
      where: { kdsOrderId: ticket.id, kdsOrder: { venueId, orderId } },
      select: {
        id: true,
        orderItemId: true,
        productName: true,
        quantity: true,
        preparation: true,
        preparationRevision: true,
        removedAt: true,
        releasedTimes: true,
        readyTimes: true,
      },
      orderBy: { id: 'asc' },
      take: 5001,
    })
    if (rows.length > 5000) throw new ConflictError('Divide esta comanda antes de terminarla.', 'PREPARATION_TICKET_TOO_LARGE')
    const visto = new Map(vistas.map(v => [v.id, v.preparationRevision]))
    // hz:0555ee15:D28 «Enterado»: a la cocina no le queda nada porque la caja lo canceló. Va antes que la cuenta, que puede estar cancelada.
    const avances = rows.map(r => {
      try {
        return parsePreparation(r.preparation, r.quantity)
      } catch (error) {
        // Uno ya cancelado con el avance ilegible no frena la comanda: la anulación también lo tolera.
        if (r.removedAt == null) throw error
        return { HELD: 0, PENDING: 0, PREPARING: 0, READY: 0, DELIVERED: 0, CANCELLED: r.quantity }
      }
    })
    if (rows.length > 0 && !avances.some(c => c.HELD + c.PENDING + c.PREPARING > 0)) {
      const vioTodo = rows.every(r => visto.get(r.id) === r.preparationRevision)
      if (ticket.cancelNoticeAt) {
        // Un «Terminar» que iba en camino cuando se canceló trae las revisiones de antes: no quita un aviso que nadie vio.
        if (!vioTodo) throw new ConflictError('La comanda cambió. Revisa el tablero.', 'KDS_FINISH_STALE')
        await tx.kdsOrder.updateMany({ where: { id: ticket.id, venueId }, data: { cancelNoticeAt: null } })
        await tx.activityLog.create({
          data: { venueId, staffId, action: 'KITCHEN_CANCEL_ACK', entity: 'KdsOrder', entityId: ticket.id, data: { orderId } },
        })
      }
      // Sin aviso, otra pantalla ya lo quitó (o se perdió la respuesta): se contesta igual, sin escribir.
      if (vioTodo) {
        return {
          kdsOrderId: ticket.id,
          orderId,
          terminada: true,
          pendientesDeLiberar: [],
          items: rows.map((r, i) => ({ id: r.id, preparation: avances[i], preparationRevision: r.preparationRevision })),
        }
      }
    }
    const order = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { status: true, mergedIntoOrderId: true } })
    if (!order || order.status === 'CANCELLED' || order.status === 'DELETED') {
      throw new ConflictError(
        textoDeCuentaAnulada(order?.mergedIntoOrderId, 'La cuenta fue cancelada. Revisa la reposición antes de continuar.'),
        'PREPARATION_ORDER_CANCELLED',
      )
    }
    const vigentes = rows.filter(r => r.removedAt == null)
    const productos = [...new Set(vigentes.map(r => r.orderItemId).filter((id): id is string => Boolean(id)))]
    // Regla F: el mismo conteo que `estacionesPorProducto` del tablero, pero completo y dentro de la transacción.
    const grupos = productos.length
      ? await tx.kdsOrderItem.groupBy({
          by: ['orderItemId'],
          where: { orderItemId: { in: productos }, kdsOrder: { venueId, preparationVersion: PREPARATION_VERSION } },
          _count: { _all: true },
          orderBy: { orderItemId: 'asc' },
          take: productos.length,
        })
      : []
    const estaciones = new Map(grupos.map(g => [g.orderItemId, g._count._all]))
    const filas = vigentes.map(row => {
      const before = parsePreparation(row.preparation, row.quantity)
      const keepHeld = (row.orderItemId ? (estaciones.get(row.orderItemId) ?? 1) : 1) > 1
      const pasos = pasosParaTerminar(before, { keepHeld })
      return { row, before, pasos, after: pasos.length ? pasos[pasos.length - 1].after : before }
    })
    const cambios = filas.filter(f => f.pasos.length > 0)
    const respuesta = {
      kdsOrderId: ticket.id,
      orderId,
      terminada: filas.every(f => f.after.HELD + f.after.PENDING + f.after.PREPARING === 0),
      pendientesDeLiberar: [...new Set(filas.filter(f => f.after.HELD > 0).map(f => f.row.productName))],
      items: filas.map(f => ({ id: f.row.id, preparation: f.after, preparationRevision: f.row.preparationRevision + f.pasos.length })),
    }
    if (cambios.length === 0) return respuesta
    // Regla B: lo anulado no cuenta (su anulación cambia la revisión y se salta de todos modos).
    const existentes = new Set(rows.map(r => r.id))
    if (vigentes.some(r => visto.get(r.id) !== r.preparationRevision) || vistas.some(v => !existentes.has(v.id))) {
      throw new ConflictError('La comanda cambió. Revisa el tablero.', 'KDS_FINISH_STALE')
    }
    // Una escritura por fila con el estado final; la revisión sube un paso por cada botón (lo intermedio vive en la bitácora).
    for (const { row, before, after, pasos } of cambios) {
      const cas = await tx.kdsOrderItem.updateMany({
        where: { id: row.id, preparationRevision: row.preparationRevision, removedAt: null, kdsOrder: { venueId, orderId } },
        data: {
          preparation: after as Prisma.InputJsonValue,
          preparationRevision: { increment: pasos.length },
          ...horasDelProducto(row, before, after, horaDeLaMarca(ticket.sentAt)),
        },
      })
      if (cas.count !== 1) throw new ConflictError('Otro compañero cambió el producto. Revisa su estado.', 'PREPARATION_CONFLICT')
    }
    await tx.kdsOrder.updateMany({
      where: { id: ticket.id, venueId, preparationVersion: PREPARATION_VERSION },
      data: recalculoDeComanda(
        filas.map(f => f.after),
        { kitchenDoneAt: ticket.kitchenDoneAt },
      ),
    })
    // La bitácora de siempre, un renglón por botón y en su orden, con la misma forma que un avance normal: así una tablet atrasada
    // encuentra su paso idéntico (`yaLaHizoOtroAparato`) como si otra cocina lo hubiera marcado.
    for (const action of ['RELEASE', 'START', 'READY'] as const) {
      const items = cambios.flatMap(({ row, pasos }) =>
        pasos
          .map((paso: PasoDeTerminar, i) => ({ paso, revision: row.preparationRevision + i + 1 }))
          .filter(({ paso }) => paso.action === action)
          .map(({ paso, revision }) => ({
            id: row.id,
            orderItemId: row.orderItemId,
            stationId: ticket.printStationId,
            revision,
            before: paso.before,
            after: paso.after,
          })),
      )
      if (items.length === 0) continue
      await tx.activityLog.create({
        data: {
          venueId,
          staffId,
          action: `KITCHEN_${action}`,
          entity: 'KdsOrderItem',
          entityId: orderId,
          data: { orderId, kdsOrderId: ticket.id, reason: null, desdeTerminar: true, items } as Prisma.InputJsonValue,
        },
      })
    }
    return respuesta
  }, ORDER_LOCK_WAIT_BUDGET)
}

function modifierNames(value: string | null): string[] | null {
  if (value == null) return null
  try {
    const names: unknown = JSON.parse(value)
    if (Array.isArray(names) && names.every(name => typeof name === 'string')) return names
  } catch {
    /* Kept visible below instead of presenting an incomplete kitchen ticket. */
  }
  throw new ConflictError('Los modificadores de esta comanda requieren revisión.', 'PREPARATION_MODIFIERS_INVALID')
}

/**
 * hz:9a3fa1e1:D3: separar la cuenta mueve el producto y deja su comanda como está (la cocina no pierde su folio). La hoja de `orderId`
 * lleva los renglones de sus comandas, menos los que viven hoy en otra cuenta, más los que viven en ella con la comanda de otra. Sólo
 * cuenta una cuenta que sigue abierta: si ya se pagó con algo sin liberar, ese renglón regresa a la hoja de su comanda, donde el mesero
 * todavía lo puede liberar. Lo terminado de una cuenta que se unió o se anuló no sale: ya no se puede operar (`applyKitchenPreparation`).
 */
async function renglonesDeLaHoja(venueId: string, orderId: string): Promise<string[]> {
  const filas = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT ki.id
        FROM "KdsOrder" k
        JOIN "KdsOrderItem" ki ON ki."kdsOrderId" = k.id
       WHERE k."orderId" = ${orderId} AND k."venueId" = ${venueId} AND k."preparationVersion" = ${PREPARATION_VERSION}
         AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
                          WHERE oi.id = ki."orderItemId" AND o.id <> ${orderId} AND ${SIGUE_ABIERTA})
      UNION ALL
      SELECT ki.id
        FROM "Order" o
        JOIN "OrderItem" oi ON oi."orderId" = o.id
        JOIN "KdsOrderItem" ki ON ki."orderItemId" = oi.id
        JOIN "KdsOrder" k ON k.id = ki."kdsOrderId"
        LEFT JOIN "Order" duena ON duena.id = k."orderId"
       WHERE o.id = ${orderId} AND ${SIGUE_ABIERTA} AND k."venueId" = ${venueId} AND k."preparationVersion" = ${PREPARATION_VERSION}
         AND k."orderId" IS DISTINCT FROM ${orderId} AND (duena.id IS NULL OR duena.status NOT IN ('CANCELLED', 'DELETED'))`
  return filas.map(f => f.id)
}
const SIGUE_ABIERTA = Prisma.sql`o.status NOT IN ('COMPLETED', 'CANCELLED', 'DELETED') AND o."paymentStatus" NOT IN ('PAID', 'REFUNDED')`

export async function listKitchenPreparation(
  venueId: string,
  options: { orderId?: string; limit?: number; cursor?: string; history?: boolean } = {},
) {
  await assertEnabled(venueId)
  const limit = Math.min(100, Math.max(1, Number.isFinite(options.limit) ? Math.floor(options.limit!) : 50))
  const where: Prisma.KdsOrderItemWhereInput = {
    ...(options.orderId ? { id: { in: await renglonesDeLaHoja(venueId, options.orderId) } } : {}),
    kdsOrder: {
      venueId,
      preparationVersion: PREPARATION_VERSION,
      ...(options.orderId ? {} : { status: options.history ? 'COMPLETED' : { not: 'COMPLETED' } }),
    },
  }
  const [rows, total] = await Promise.all([
    prisma.kdsOrderItem.findMany({
      where,
      include: { kdsOrder: true },
      orderBy: { id: 'asc' },
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    }),
    prisma.kdsOrderItem.count({ where }),
  ])
  const productIds = [
    ...new Set(
      rows
        .slice(0, limit)
        .map(r => r.orderItemId)
        .filter((id): id is string => Boolean(id)),
    ),
  ]
  const stations = productIds.length
    ? await prisma.kdsOrderItem.groupBy({
        by: ['orderItemId'],
        where: { orderItemId: { in: productIds }, kdsOrder: { venueId, preparationVersion: PREPARATION_VERSION } },
        _count: { _all: true },
        orderBy: { orderItemId: 'asc' },
        take: 101,
      })
    : []
  const stationCounts = new Map(stations.map(r => [r.orderItemId, r._count._all]))
  // En la lista de toda la sucursal, cada renglón dice la cuenta donde vive hoy, con la misma regla que la hoja de una cuenta.
  const cuentaDeHoy = new Map(
    options.orderId || productIds.length === 0
      ? []
      : (
          await prisma.$queryRaw<Array<{ id: string; orderId: string }>>`
            SELECT oi.id, o.id AS "orderId" FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
             WHERE oi.id IN (${Prisma.join(productIds)}) AND o."venueId" = ${venueId} AND ${SIGUE_ABIERTA}`
        ).map(r => [r.id, r.orderId] as const),
  )
  const items = rows.slice(0, limit).map(r => ({
    id: r.id,
    orderId: options.orderId ?? cuentaDeHoy.get(r.orderItemId ?? '') ?? r.kdsOrder.orderId,
    orderItemId: r.orderItemId,
    externalId: r.externalLineId,
    sourceKey: r.kdsOrder.sourceKey,
    stationId: r.kdsOrder.printStationId,
    stationCount: r.orderItemId ? (stationCounts.get(r.orderItemId) ?? 1) : 1,
    orderNumber: r.kdsOrder.orderNumber,
    productName: r.productName,
    quantity: r.quantity,
    modifiers: modifierNames(r.modifiers ?? null),
    notes: r.notes,
    serviceCourse: r.serviceCourse,
    orderPromotionId: r.orderPromotionId,
    preparation: r.preparation,
    preparationRevision: r.preparationRevision,
    // D15: anulado en la caja (el nombre ya trae «ANULADO · »): la caja no ofrece acciones sobre él.
    removedAt: r.removedAt?.toISOString() ?? null,
  }))
  return {
    version: PREPARATION_VERSION,
    items,
    total,
    limit,
    hasMore: rows.length > limit,
    nextCursor: rows.length > limit ? items[items.length - 1].id : null,
  }
}
