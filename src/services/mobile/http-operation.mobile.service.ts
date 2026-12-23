import { createHash } from 'crypto'
import { Prisma, OrderType, type PosSyncIntent } from '@prisma/client'
import { z } from 'zod'
import { llaveDeSepararSchema } from './separarCuenta/desenlaceDeLaLlave'
import { RECHAZOS_DE_DESHACER } from './separarCuenta/unirPartes'
import AppError, { BadRequestError, NotFoundError, ForbiddenError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { isDeadlockError, withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { resolveUserRoleForVenue } from '@/middlewares/checkPermission.middleware'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL, filaConcede } from '@/lib/permisosDelRol'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { tryDrainCancelledOrderEffects, type CancellationEffects } from './cancelOrderEffects.service'
import { esperadoDeAnularSchema, esperadoDeUnirSchema } from '@/services/shared/lugarEsperado'

export const HTTP_TYPE = 'HTTP_OP_V1' as const
export const HTTP_PREFIX = 'http:v1:' as const
export const HTTP_MAX_BYTES = 1_048_576

const tokenSchema = z
  .object({
    version: z.literal(1),
    id: z
      .string()
      .uuid('Identidad de operación inválida')
      .transform(x => x.toLowerCase()),
    deviceId: z
      .string()
      .uuid('Identidad de dispositivo inválida')
      .transform(x => x.toLowerCase()),
  })
  .strict()
export type HttpOperation = z.infer<typeof tokenSchema>

const idSchema = z.string().min(1, 'Referencia requerida')
const orderRefs = z.object({ orderId: idSchema }).strict()
const removeChargeRefs = orderRefs.extend({ orderServiceChargeId: idSchema })
const emptyPayload = z.object({}).strict()
const compPayload = z.object({ reason: z.string().trim().min(1, 'El motivo es requerido') }).strict()
const detailsPayload = z
  .object({
    name: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    covers: z.number().finite().min(1).max(200).nullable().optional(),
    customerId: z.string().nullable().optional(),
    orderType: z.enum(['DINE_IN', 'TAKEOUT', 'DELIVERY', 'PICKUP', '']).nullable().optional(),
  })
  .strict()
  .transform(p => ({
    ...(p.name != null ? { name: p.name.trim() } : {}),
    ...(p.notes != null ? { notes: p.notes.trim() } : {}),
    ...(p.covers != null ? { covers: p.covers } : {}),
    ...(p.customerId != null ? { customerId: p.customerId } : {}),
    ...(p.orderType ? { orderType: p.orderType } : {}),
  }))
const manifestShape = <A extends string, R extends z.ZodTypeAny, P extends z.ZodTypeAny>(action: A, refs: R, payload: P) =>
  z.object({ action: z.literal(action), refs, payload }).strict()
export const manifestSchema = z.discriminatedUnion('action', [
  manifestShape('moveOrder', orderRefs.extend({ targetTableId: idSchema }), emptyPayload),
  manifestShape('assignOrder', orderRefs.extend({ staffId: idSchema }), emptyPayload),
  manifestShape('applyServiceCharge', orderRefs.extend({ serviceChargeId: idSchema }), emptyPayload),
  // Ola 5 (r9 #7): `porCuenta` y `esperado` van en la huella: el reenvío idéntico recibe el mismo recibo, otro cuerpo no.
  manifestShape(
    'mergeOrders',
    orderRefs.extend({ sourceOrderId: idSchema }),
    z
      .object({
        porCuenta: z.literal(true).optional(),
        esperado: esperadoDeUnirSchema.optional(),
        // T-S, «Deshacer separación»: otra petición que «Juntar», aunque lleve la misma llave.
        deshacerSeparacion: z.literal(true).optional(),
      })
      .strict(),
  ),
  manifestShape('splitOrderBySeat', orderRefs, emptyPayload),
  manifestShape('applyOrderDiscount', orderRefs.extend({ discountId: idSchema }), emptyPayload),
  manifestShape('compWholeOrder', orderRefs, compPayload),
  manifestShape('updateOrderDetails', orderRefs, detailsPayload),
  manifestShape(
    'cancelOrder',
    orderRefs,
    z
      .object({
        reason: z
          .string()
          .nullable()
          .optional()
          .transform(r => r ?? null),
        // Ola 5 (r9 #7): dónde vio la cuenta el POS, en la huella.
        esperado: esperadoDeAnularSchema.optional(),
      })
      .strict(),
  ),
  manifestShape('clearTable', z.object({ tableId: idSchema }).strict(), emptyPayload),
  manifestShape(
    'splitOrder',
    orderRefs,
    // T-S (hz:cf2c4372:D4): la llave del aparato, opcional; con ella hay un desenlace por llave.
    z.object({ itemIds: z.array(idSchema).min(1, 'Selecciona productos'), newLocalOrderId: llaveDeSepararSchema.optional() }).strict(),
  ),
  manifestShape('removeServiceCharge', removeChargeRefs, emptyPayload),
  manifestShape(
    'redeemLoyaltyPoints',
    orderRefs.extend({ customerId: idSchema }),
    // D18: `expectedDiscountAmount` opcional (candado de la oferta); sin él, el canje recorta como siempre. D39 r10: `expectedVersion`
    // opcional (la versión de la cuenta que enseñó la caja); va en la llave para que el reenvío idéntico reciba el mismo recibo.
    z
      .object({
        points: z.number().finite().int().positive(),
        expectedDiscountAmount: z.number().finite().nonnegative().optional(),
        expectedVersion: z.number().finite().int().nonnegative().optional(),
      })
      .strict(),
  ),
  manifestShape('removeOrderDiscount', orderRefs.extend({ orderDiscountId: idSchema }), emptyPayload),
  manifestShape('compItem', orderRefs.extend({ itemId: idSchema }), compPayload),
])
export type HttpManifest = z.infer<typeof manifestSchema>

const totalsSchema = z
  .object({
    subtotal: z.number().finite(),
    discountAmount: z.number().finite(),
    serviceChargeAmount: z.number().finite(),
    total: z.number().finite(),
    version: z.number().int(),
  })
  .strict()
const n = z.number().finite()
const text = z.string()
const responseWith = <S extends z.ZodTypeAny>(data: S) =>
  z
    .object({
      status: z.literal(200),
      body: z.object({ success: z.literal(true), data }).strict(),
    })
    .strict()
const bareResponse = z.object({ status: z.literal(200), body: z.object({ success: z.literal(true) }).strict() }).strict()
const messageResponse = <M extends string>(message: M) =>
  z
    .object({
      status: z.literal(200),
      body: z.object({ success: z.literal(true), message: z.literal(message) }).strict(),
    })
    .strict()
const checkResult = z.object({ id: idSchema, orderNumber: text, total: n, version: z.number().int() }).strict()
const seatResult = z.object({ id: idSchema, orderNumber: text, total: n, seat: z.number().int() }).strict()
const responses = {
  moveOrder: bareResponse,
  assignOrder: responseWith(z.object({ staffName: text }).strict()),
  applyServiceCharge: responseWith(totalsSchema),
  mergeOrders: responseWith(
    z
      .object({
        target: checkResult,
        merged: z.object({ id: idSchema, orderNumber: text, items: z.number().int() }).strict(),
        tableFreed: z.boolean(),
      })
      .strict(),
  ),
  splitOrderBySeat: responseWith(z.object({ source: seatResult, created: z.array(seatResult) }).strict()),
  // D13: una cortesía del catálogo sin tope regala los platillos y no deja fila (`orderDiscountId: null`; las apps no leen el cuerpo).
  applyOrderDiscount: responseWith(totalsSchema.extend({ orderDiscountId: idSchema.nullable(), name: text, amount: n })),
  compWholeOrder: responseWith(totalsSchema.extend({ itemsComped: z.number().int(), compedAmount: n, reason: text })),
  updateOrderDetails: responseWith(
    z
      .object({
        name: text.nullable(),
        notes: text.nullable(),
        covers: n.nullable(),
        customerId: text.nullable(),
        orderType: z.nativeEnum(OrderType),
      })
      .strict(),
  ),
  cancelOrder: messageResponse('Orden cancelada exitosamente'),
  clearTable: messageResponse('Mesa liberada'),
  splitOrder: responseWith(z.object({ source: checkResult, created: checkResult }).strict()),
  removeServiceCharge: responseWith(totalsSchema),
  redeemLoyaltyPoints: responseWith(
    z.object({ pointsRedeemed: z.number().int(), discountAmount: n, newBalance: z.number().int(), order: totalsSchema }).strict(),
  ),
  removeOrderDiscount: responseWith(totalsSchema),
  compItem: responseWith(totalsSchema.extend({ itemId: idSchema, reason: text })),
} satisfies Record<HttpManifest['action'], z.ZodTypeAny>
const affectedRefsSchema = z.array(
  z
    .object({
      kind: z.enum([
        'Order',
        'OrderItem',
        'Table',
        'Staff',
        'ServiceCharge',
        'OrderServiceCharge',
        'Discount',
        'OrderDiscount',
        'Customer',
        'LoyaltyTransaction',
        'StampReward',
        'OrderPromotion',
        'KdsOrder',
        'KdsOrderItem',
      ]),
      id: idSchema,
    })
    .strict(),
)
const receiptFor = <A extends HttpManifest['action'], R extends z.ZodTypeAny, S extends z.ZodTypeAny>(action: A, refs: R, response: S) => {
  const common = z.object({
    protocol: z.literal(HTTP_TYPE),
    action: z.literal(action),
    request: z
      .object({ originalActorId: text.nullable(), deviceId: text.uuid(), refs, payloadHash: text.regex(/^[a-f0-9]{64}$/) })
      .strict(),
    affectedRefs: affectedRefsSchema,
  })
  return z.discriminatedUnion('outcome', [
    common.extend({ outcome: z.literal('APPLIED'), originalResponse: response }).strict(),
    common
      .extend({
        outcome: z.literal('REJECTED'),
        fencedByStaffId: text.optional(),
        rejection: z
          .object({
            status: z.number().int().min(400).max(499),
            code: text,
            message: text,
            // Ola 5 (r9 #7): el 409 ORDER_MOVED guarda sus cuentas, para que el reenvío diga lo mismo.
            details: z
              .object({ orderIds: z.array(idSchema) })
              .strict()
              .optional(),
          })
          .strict(),
      })
      .strict(),
  ])
}
const loyaltyRefundSchema = z.object({ pointsRefunded: z.number().int(), customerId: idSchema, transactionId: idSchema }).strict()
const stampRefundSchema = z.object({ rewardId: idSchema, customerId: idSchema, rewardLabel: text }).strict()
const discountBenefitSchema = z
  .object({ orderDiscountId: idSchema, loyaltyRefund: loyaltyRefundSchema.nullable(), stampRefund: stampRefundSchema.nullable() })
  .strict()
const compItemBase = receiptFor('compItem', orderRefs.extend({ itemId: idSchema }), responses.compItem)
const compItemEnvelope = z.discriminatedUnion('outcome', [
  compItemBase.options[0].extend({ effects: z.object({ discountBenefits: z.array(discountBenefitSchema) }).strict() }),
  compItemBase.options[1],
])
const compWholeBase = receiptFor('compWholeOrder', orderRefs, responses.compWholeOrder)
const compWholeEnvelope = z.discriminatedUnion('outcome', [
  compWholeBase.options[0].extend({ effects: z.object({ discountBenefits: z.array(discountBenefitSchema) }).strict() }),
  compWholeBase.options[1],
])
// D13 (Codex plan-b r1 #9): la cortesía del catálogo sin tope guarda lo que regresó al regalar (como «Cortesía en la cuenta»); los
// recibos de un descuento normal (y los viejos) no traen efectos.
const applyDiscountBase = receiptFor('applyOrderDiscount', orderRefs.extend({ discountId: idSchema }), responses.applyOrderDiscount)
const applyDiscountEnvelope = z.discriminatedUnion('outcome', [
  applyDiscountBase.options[0].extend({
    effects: z
      .object({ discountBenefits: z.array(discountBenefitSchema) })
      .strict()
      .optional(),
  }),
  applyDiscountBase.options[1],
])
const removalBase = receiptFor('removeOrderDiscount', orderRefs.extend({ orderDiscountId: idSchema }), responses.removeOrderDiscount)
const removalEnvelope = z.discriminatedUnion('outcome', [
  removalBase.options[0].extend({
    effects: z.object({ loyaltyRefund: loyaltyRefundSchema.nullable(), stampRefund: stampRefundSchema.nullable() }).strict(),
  }),
  removalBase.options[1],
])
// Collapse only Zod's builder representation; preserve exact input/output types without casts.
const schemaOf = <S extends z.ZodTypeAny>(schema: S): z.ZodType<z.output<S>, z.ZodTypeDef, z.input<S>> => schema
export const envelopeSchema = z.union([
  schemaOf(receiptFor('moveOrder', orderRefs.extend({ targetTableId: idSchema }), responses.moveOrder)),
  schemaOf(receiptFor('assignOrder', orderRefs.extend({ staffId: idSchema }), responses.assignOrder)),
  schemaOf(receiptFor('applyServiceCharge', orderRefs.extend({ serviceChargeId: idSchema }), responses.applyServiceCharge)),
  schemaOf(receiptFor('mergeOrders', orderRefs.extend({ sourceOrderId: idSchema }), responses.mergeOrders)),
  schemaOf(receiptFor('splitOrderBySeat', orderRefs, responses.splitOrderBySeat)),
  schemaOf(applyDiscountEnvelope),
  schemaOf(compWholeEnvelope),
  schemaOf(receiptFor('updateOrderDetails', orderRefs, responses.updateOrderDetails)),
  schemaOf(receiptFor('cancelOrder', orderRefs, responses.cancelOrder)),
  schemaOf(receiptFor('clearTable', z.object({ tableId: idSchema }).strict(), responses.clearTable)),
  schemaOf(receiptFor('splitOrder', orderRefs, responses.splitOrder)),
  schemaOf(receiptFor('removeServiceCharge', removeChargeRefs, responses.removeServiceCharge)),
  schemaOf(receiptFor('redeemLoyaltyPoints', orderRefs.extend({ customerId: idSchema }), responses.redeemLoyaltyPoints)),
  schemaOf(removalEnvelope),
  schemaOf(compItemEnvelope),
])
export type HttpEnvelope = z.infer<typeof envelopeSchema>

type Action = HttpManifest['action']
type Applied<A extends Action> = Extract<HttpEnvelope, { action: A; outcome: 'APPLIED' }>
export type OperationInput<A extends Action = Action> = {
  venueId: string
  actorId: string
  operation: HttpOperation
  manifest: Extract<HttpManifest, { action: A }>
  /**
   * hz:6d7988af:D4 · Codex r13 #1: lo pone SÓLO el servidor, cuando la cola reenvía el toque con la llave que el aparato creó. Ese
   * reenvío puede llegar con la sesión de otra persona (cambio de usuario en la terminal): el recibo del mismo aparato, cuenta y
   * cargo es de ese toque y se le entrega tal cual. Un POST nunca lo trae: la llave sigue siendo de quien tocó.
   */
  deLaCola?: true
}
export type DomainResult<A extends Action = Action> = A extends Action
  ? {
      response: Applied<A>['originalResponse']
      affectedRefs: HttpEnvelope['affectedRefs']
      cancelEffects?: CancellationEffects
      /** R65 b: lo que el manejador antes asignaba afuera (la bitácora); sale en el retorno del intento ganador y NO se guarda en el sobre. */
      audit?: unknown
    } & (Applied<A> extends { effects: infer E } ? { effects: E } : {})
  : never
export type OriginalResponse = z.infer<typeof responses.removeServiceCharge>
export type OperationReply =
  | { kind: 'TERMINAL'; envelope: HttpEnvelope; appliedNow: boolean; audit?: unknown }
  | { kind: 'RETRY'; code: 'OPERATION_OUTCOME_PENDING' }

type HttpRejection = { status: number; code: string; message: string; details?: { orderIds: string[] } }
export class DomainRejected extends Error {
  constructor(readonly rejection: HttpRejection) {
    super(rejection.code)
  }
}

export function parseHttpOperation(body: unknown): HttpOperation | undefined {
  if (body === null || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'httpOperation')) return undefined
  const parsed = tokenSchema.safeParse((body as Record<string, unknown>).httpOperation)
  if (!parsed.success) throw new BadRequestError('Identidad de operación inválida', 'HTTP_OPERATION_INVALID')
  return parsed.data
}

function parseManifest(input: HttpManifest): HttpManifest {
  const parsed = manifestSchema.safeParse(input)
  if (!parsed.success) throw new BadRequestError('Manifiesto de operación inválido', 'HTTP_OPERATION_INVALID')
  return parsed.data
}

export function fingerprint(input: HttpManifest): string {
  const m = manifestSchema.parse(input)
  const method = ['cancelOrder', 'removeOrderDiscount', 'removeServiceCharge'].includes(m.action) ? 'DELETE' : 'POST'
  return createHash('sha256')
    .update(JSON.stringify({ action: m.action, method, refs: m.refs, payload: m.payload }))
    .digest('hex')
}

export function serializeEnvelope(envelope: HttpEnvelope): HttpEnvelope {
  const json = JSON.stringify(envelopeSchema.parse(envelope))
  if (Buffer.byteLength(json, 'utf8') > HTTP_MAX_BYTES) {
    throw new DomainRejected({
      status: 413,
      code: 'RECEIPT_TOO_LARGE',
      message: 'El resultado de la operación excede el tamaño permitido. Relee la cuenta.',
    })
  }
  return envelopeSchema.parse(JSON.parse(json))
}

export function isReceiptKeyCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false
  const constraint = error.meta?.constraint ?? error.meta?.target
  if (constraint === 'PosSyncIntent_venueId_idempotencyKey_key') return true
  if (Array.isArray(constraint) && constraint.length === 1 && constraint[0] === 'PosSyncIntent_venueId_idempotencyKey_key') return true
  const target = error.meta?.target
  return (
    error.meta?.modelName === 'PosSyncIntent' &&
    Array.isArray(target) &&
    target.length === 2 &&
    target.includes('venueId') &&
    target.includes('idempotencyKey')
  )
}

type Stored = PosSyncIntent
const lookup = (i: OperationInput) =>
  prisma.posSyncIntent.findUnique({
    where: {
      venueId_idempotencyKey: { venueId: i.venueId, idempotencyKey: HTTP_PREFIX + i.operation.id },
    },
  })
const retry = (): OperationReply => ({ kind: 'RETRY', code: 'OPERATION_OUTCOME_PENDING' })
const recovered = (envelope: HttpEnvelope): OperationReply => ({ kind: 'TERMINAL', envelope, appliedNow: false })
async function databaseOutcome(run: () => Promise<OperationReply>): Promise<OperationReply> {
  try {
    return await run()
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError ||
      error instanceof Prisma.PrismaClientUnknownRequestError ||
      error instanceof Prisma.PrismaClientInitializationError ||
      error instanceof Prisma.PrismaClientRustPanicError
    )
      return retry()
    throw error // AppError authorization/conflict and validation are never downgraded to RETRY.
  }
}
function binding(i: OperationInput, originalActorId: string | null): HttpEnvelope['request'] {
  const common = { originalActorId, deviceId: i.operation.deviceId }
  const payloadHash = fingerprint(i.manifest)
  const manifest = i.manifest
  if (manifest.action === 'clearTable') return { ...common, refs: manifest.refs, payloadHash }
  return { ...common, refs: manifest.refs, payloadHash }
}
function decode(row: Stored, i: OperationInput, requirePostActor: boolean): HttpEnvelope {
  const p = envelopeSchema.safeParse(row.resultJson)
  if (
    !p.success ||
    row.type !== HTTP_TYPE ||
    row.seq !== null ||
    row.localRef !== null ||
    (row.status !== 'ACKED' && row.status !== 'REJECTED')
  )
    throw new ConflictError('Recibo incompatible', 'HTTP_OPERATION_CONFLICT')
  const e = p.data
  if (
    (e.outcome === 'APPLIED') !== (row.status === 'ACKED') ||
    row.deviceId !== i.operation.deviceId ||
    e.request.deviceId !== i.operation.deviceId ||
    e.action !== i.manifest.action ||
    e.request.payloadHash !== fingerprint(i.manifest) ||
    JSON.stringify(e.request.refs) !== JSON.stringify(i.manifest.refs) ||
    row.staffId !== (e.request.originalActorId ?? (e.outcome === 'REJECTED' ? e.fencedByStaffId : undefined))
  )
    throw new ConflictError('La identidad de operación ya fue utilizada', 'HTTP_OPERATION_CONFLICT')
  if (requirePostActor && !i.deLaCola && e.request.originalActorId !== null && e.request.originalActorId !== i.actorId)
    throw new ConflictError('La identidad de operación pertenece a otra persona', 'HTTP_OPERATION_CONFLICT')
  return e // Null-original tombstone fences all POST actors, but contains no APPLIED body.
}
async function readResolveAccess(i: OperationInput): Promise<{ delegated: boolean }> {
  const current = await resolveUserRoleForVenue({ userId: i.actorId, targetVenueId: i.venueId })
  if (!current.role) throw new ForbiddenError('Ya no tienes acceso a esta sucursal', 'HTTP_OPERATION_ACCESS_DENIED')
  const custom = current.permissionSet
    ? null
    : await prisma.venueRolePermission.findUnique({
        where: { venueId_role: { venueId: i.venueId, role: current.role } },
        select: SELECT_FILA_DE_ROL,
      })
  const allowed = (name: string) =>
    current.permissionSet ? evaluatePermissionList(current.permissionSet.permissions, name) : filaConcede(current.role!, custom, name)
  if (!allowed('orders:read') || (i.manifest.action === 'clearTable' && !allowed('tables:read'))) {
    throw new ForbiddenError('No tienes permiso para leer esta operación', 'HTTP_OPERATION_ACCESS_DENIED')
  }
  return { delegated: allowed('tables:manage-all') }
}
async function resolveStored(row: Stored, i: OperationInput): Promise<OperationReply> {
  const access = await readResolveAccess(i) // no request memo; refresh after any wait/unique race
  const e = decode(row, i, false)
  const owner = e.request.originalActorId ?? (e.outcome === 'REJECTED' ? e.fencedByStaffId : undefined)
  if (owner !== i.actorId && !access.delegated)
    throw new ForbiddenError('No tienes permiso para resolver esta operación', 'HTTP_OPERATION_ACCESS_DENIED')
  return recovered(e) // immutable receipt survives deleted targets; do not consult current business rows.
}
async function verifyReceiptRefs(tx: Prisma.TransactionClient, i: OperationInput): Promise<'VERIFIED' | 'UNKNOWN'> {
  const m = i.manifest
  const denied = () => new ForbiddenError('La operación no pertenece a esta sucursal o cuenta', 'HTTP_OPERATION_ACCESS_DENIED')
  if (m.action === 'clearTable') {
    if (!(await tx.table.findFirst({ where: { id: m.refs.tableId, venueId: i.venueId }, select: { id: true } }))) throw denied()
    return 'VERIFIED'
  }
  const order = await tx.order.findFirst({ where: { id: m.refs.orderId, venueId: i.venueId }, select: { id: true } })
  if (!order) throw denied()
  switch (m.action) {
    case 'removeServiceCharge': {
      const row = await tx.orderServiceCharge.findUnique({ where: { id: m.refs.orderServiceChargeId }, select: { orderId: true } })
      if (!row) return 'UNKNOWN'
      if (row.orderId !== order.id) throw denied()
      break
    }
    case 'removeOrderDiscount': {
      const row = await tx.orderDiscount.findUnique({ where: { id: m.refs.orderDiscountId }, select: { orderId: true } })
      if (!row) return 'UNKNOWN'
      if (row.orderId !== order.id) throw denied()
      break
    }
    case 'compItem': {
      const row = await tx.orderItem.findUnique({ where: { id: m.refs.itemId }, select: { orderId: true } })
      if (!row) return 'UNKNOWN'
      if (row.orderId !== order.id) throw denied()
      break
    }
    case 'splitOrder': {
      const ids = [...new Set(m.payload.itemIds)]
      for (let start = 0; start < ids.length; start += 500) {
        const part = ids.slice(start, start + 500)
        const rows = await tx.orderItem.findMany({ where: { id: { in: part } }, select: { id: true, orderId: true }, take: part.length })
        if (rows.some(row => row.orderId !== order.id)) throw denied()
        if (rows.length !== part.length) return 'UNKNOWN'
      }
      break
    }
    case 'moveOrder': {
      const row = await tx.table.findUnique({ where: { id: m.refs.targetTableId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'mergeOrders': {
      const row = await tx.order.findUnique({ where: { id: m.refs.sourceOrderId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'assignOrder': {
      const row = await tx.staffVenue.findUnique({
        where: { staffId_venueId: { staffId: m.refs.staffId, venueId: i.venueId } },
        select: { id: true },
      })
      if (!row) return 'UNKNOWN'
      break
    }
    case 'applyServiceCharge': {
      const row = await tx.serviceCharge.findUnique({ where: { id: m.refs.serviceChargeId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'applyOrderDiscount': {
      const row = await tx.discount.findUnique({ where: { id: m.refs.discountId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'redeemLoyaltyPoints': {
      const row = await tx.customer.findUnique({ where: { id: m.refs.customerId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'updateOrderDetails': {
      if (!m.payload.customerId) break
      const row = await tx.customer.findUnique({ where: { id: m.payload.customerId }, select: { venueId: true } })
      if (!row) return 'UNKNOWN'
      if (row.venueId !== i.venueId) throw denied()
      break
    }
    case 'compWholeOrder':
    case 'splitOrderBySeat':
    case 'cancelOrder':
      break
  }
  return 'VERIFIED'
}
function declaredRefs(m: HttpManifest): HttpEnvelope['affectedRefs'] {
  if (m.action === 'clearTable') return [{ kind: 'Table', id: m.refs.tableId }]
  const refs: HttpEnvelope['affectedRefs'] = [{ kind: 'Order', id: m.refs.orderId }]
  switch (m.action) {
    case 'moveOrder':
      refs.push({ kind: 'Table', id: m.refs.targetTableId })
      break
    case 'assignOrder':
      refs.push({ kind: 'Staff', id: m.refs.staffId })
      break
    case 'applyServiceCharge':
      refs.push({ kind: 'ServiceCharge', id: m.refs.serviceChargeId })
      break
    case 'removeServiceCharge':
      refs.push({ kind: 'OrderServiceCharge', id: m.refs.orderServiceChargeId })
      break
    case 'applyOrderDiscount':
      refs.push({ kind: 'Discount', id: m.refs.discountId })
      break
    case 'removeOrderDiscount':
      refs.push({ kind: 'OrderDiscount', id: m.refs.orderDiscountId })
      break
    case 'compItem':
      refs.push({ kind: 'OrderItem', id: m.refs.itemId })
      break
    case 'mergeOrders':
      refs.push({ kind: 'Order', id: m.refs.sourceOrderId })
      break
    case 'redeemLoyaltyPoints':
      refs.push({ kind: 'Customer', id: m.refs.customerId })
      break
    case 'updateOrderDetails':
      if (m.payload.customerId) refs.push({ kind: 'Customer', id: m.payload.customerId })
      break
    case 'splitOrder':
      refs.push(...[...new Set(m.payload.itemIds)].map(id => ({ kind: 'OrderItem' as const, id })))
      break
    case 'compWholeOrder':
    case 'splitOrderBySeat':
    case 'cancelOrder':
      break
  }
  return refs
}

class UnknownRefs extends Error {}
/**
 * hz:6d7988af:D4 · Codex r9–r12: dos relojes. Cada espera de candado se corta a los 15 s (`lock_timeout`, por sentencia); la transacción
 * del recibo tiene esta red de 45 s, que alcanza la espera de la llave, la de la cuenta y el guardado del desenlace. Con un solo reloj de
 * 15 s, la espera se comía el tiempo de guardar y el plazo vencía al confirmar: RETRY con la llave libre (y un APLICADO perdido).
 */
const PLAZO_DEL_RECIBO = { timeout: 45_000, maxWait: ORDER_LOCK_WAIT_BUDGET.maxWait } as const
/** Un rechazo que el dominio decidió y su transacción no alcanzó a guardar (Codex r9). */
class RejectionNotStored extends Error {
  constructor(readonly rejection: HttpRejection) {
    super('REJECTION_NOT_STORED')
  }
}
const rejectedEnvelope = (i: OperationInput, originalActorId: string | null, rejection: HttpRejection): HttpEnvelope =>
  serializeEnvelope(
    envelopeSchema.parse({
      protocol: HTTP_TYPE,
      action: i.manifest.action,
      request: binding(i, originalActorId),
      outcome: 'REJECTED',
      rejection,
      ...(originalActorId === null ? { fencedByStaffId: i.actorId } : {}),
      affectedRefs: declaredRefs(i.manifest),
    }),
  )
/** Un error del dominio que sólo es rechazo CANDIDATO: se guarda como recibo terminal si sus referencias se prueban. */
function candidateRejection(error: unknown): HttpRejection | undefined {
  if (error instanceof DomainRejected) return error.rejection
  if (error instanceof BadRequestError || error instanceof NotFoundError)
    return { status: error.statusCode, code: error.code ?? 'OPERATION_REJECTED', message: error.message }
  // Ola 5 (r9 #7): el juez de «Anular»/«Unir» es definitivo: su 409 se guarda como recibo terminal (con sus cuentas).
  if (error instanceof ConflictError && error.code === 'ORDER_MOVED')
    return { status: 409, code: 'ORDER_MOVED', message: error.message, details: error.details as { orderIds: string[] } }
  // hz:b7db38c8:D1 (Codex r4 #3): unir una ficha con dos cuentas sin `porCuenta` (la TPV) también se decide una sola vez.
  if (error instanceof ConflictError && error.code === 'TAB_SLOT_MERGE_NEEDS_UPDATE')
    return { status: 409, code: error.code, message: error.message }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // «Deshacer separación» también decide una sola vez: no era la pareja, ya se deshizo o la cuenta cambió.
  if (error instanceof ConflictError && error.code && RECHAZOS_DE_DESHACER.has(error.code))
    return { status: 409, code: error.code, message: error.message }
  // hz:ddfcd1d0:D5 (Codex r4 #6): «la sucursal no vende» (candado del código o de la base) también es definitivo.
  if (error instanceof AppError && error.statusCode === 403 && error.code === 'VENUE_SALES_DISABLED')
    return { status: 403, code: 'VENUE_SALES_DISABLED', message: error.message }
  return undefined
}
async function insertRejected(i: OperationInput, originalActorId: string | null, rejection: HttpRejection): Promise<OperationReply> {
  try {
    const e = rejectedEnvelope(i, originalActorId, rejection)
    await prisma.$transaction(async tx => {
      // Prisma puede vencer sin cancelar la consulta bloqueada; Postgres debe cortar esa espera.
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${ORDER_LOCK_WAIT_BUDGET.timeout}ms`}, true)`
      await tx.posSyncIntent.create({
        data: {
          venueId: i.venueId,
          staffId: originalActorId ?? i.actorId,
          deviceId: i.operation.deviceId,
          seq: null,
          localRef: null,
          idempotencyKey: HTTP_PREFIX + i.operation.id,
          type: HTTP_TYPE,
          status: 'REJECTED',
          errorCode: rejection.code,
          resultJson: e as Prisma.InputJsonValue,
        },
      })
      if (originalActorId === null) {
        const access = await readResolveAccess(i) // after unique wait and before fencing commit
        if (!access.delegated) throw new ForbiddenError('Solicita resolución gerencial de esta operación', 'HTTP_OPERATION_ACCESS_DENIED')
      }
      // EVERY terminal rejection, including a failed POST, must prove refs before commit.
      // Domain BadRequest/NotFound may precede the charge lookup; they do not prove binding.
      if ((await verifyReceiptRefs(tx, i)) === 'UNKNOWN') throw new UnknownRefs()
    }, PLAZO_DEL_RECIBO)
    return recovered(e)
  } catch (error) {
    if (isReceiptKeyCollision(error)) {
      const winner = await lookup(i) // tx aborted, use fresh global client
      if (!winner) return retry()
      return originalActorId === null ? resolveStored(winner, i) : recovered(decode(winner, i, true))
    }
    if (error instanceof UnknownRefs) {
      const winner = await lookup(i) // race may have committed while business target disappeared
      if (!winner) return retry()
      return originalActorId === null ? resolveStored(winner, i) : recovered(decode(winner, i, true))
    }
    if (error instanceof AppError) throw error
    return retry() // uncertain connection/transaction/commit; never assert NOT_APPLIED
  }
}
export function executeHttpOperation<A extends Action>(
  input: OperationInput<A>,
  mutate: (tx: TxConReintento) => Promise<DomainResult<A>>,
): Promise<OperationReply> {
  return databaseOutcome(async () => {
    const i: OperationInput = { ...input, manifest: parseManifest(input.manifest) }
    const prior = await lookup(i)
    if (prior) return recovered(decode(prior, i, true))
    try {
      const settled = await withDeadlockRetry(
        async tx => {
          await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${ORDER_LOCK_WAIT_BUDGET.timeout}ms`}, true)`
          const reservation = await tx.posSyncIntent.create({
            data: {
              venueId: i.venueId,
              staffId: i.actorId,
              deviceId: i.operation.deviceId,
              seq: null,
              localRef: null,
              type: HTTP_TYPE,
              idempotencyKey: HTTP_PREFIX + i.operation.id,
              status: 'PROCESSING',
            },
          })
          // hz:6d7988af:D4 (Codex r7 #1, r8 #1): el rechazo se guarda en ESTA transacción, no en otra. El SAVEPOINT deshace sólo lo
          // que escribió el dominio y la reserva sigue apartando la llave hasta el commit: ningún otro envío del mismo toque decide en
          // medio. Si algo falla cae la transacción entera y no se decidió nada (RETRY), nunca medio rechazo.
          await tx.$executeRaw`SAVEPOINT http_op_dominio`
          let result: DomainResult<A>
          let e: HttpEnvelope
          try {
            result = await mutate(tx)
            e = serializeEnvelope(
              envelopeSchema.parse({
                protocol: HTTP_TYPE,
                action: i.manifest.action,
                request: binding(i, i.actorId),
                originalResponse: result.response,
                outcome: 'APPLIED',
                affectedRefs: result.affectedRefs,
                ...('effects' in result ? { effects: result.effects } : {}),
              }),
            )
          } catch (error) {
            const rejection = candidateRejection(error)
            if (!rejection) throw error
            try {
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT http_op_dominio`
              // EVERY terminal rejection, including a failed POST, must prove refs before commit.
              // Domain BadRequest/NotFound may precede the charge lookup; they do not prove binding.
              if ((await verifyReceiptRefs(tx, i)) === 'UNKNOWN') throw new UnknownRefs()
              const rejected = rejectedEnvelope(i, i.actorId, rejection)
              await tx.posSyncIntent.update({
                where: { id: reservation.id },
                data: { status: 'REJECTED', errorCode: rejection.code, resultJson: rejected as Prisma.InputJsonValue },
              })
              return { applied: false as const, envelope: rejected }
            } catch (fault) {
              // Codex r9: si el guardado cae DESPUÉS de decidir por algo que no es negocio ni traba, el rechazo viaja en el error y se
              // guarda en una transacción nueva. Codex r10: un bloqueo mutuo no, la red por traba repite el cuerpo y vuelve a decidir.
              if (fault instanceof UnknownRefs || fault instanceof AppError || isDeadlockError(fault)) throw fault
              throw new RejectionNotStored(rejection)
            }
          }
          await tx.$executeRaw`RELEASE SAVEPOINT http_op_dominio`
          await tx.posSyncIntent.update({
            where: { id: reservation.id },
            data: {
              status: 'ACKED',
              errorCode: null,
              resultJson: e as Prisma.InputJsonValue,
              ...(i.manifest.action === 'cancelOrder' && result.cancelEffects ? { cancelEffectsJson: result.cancelEffects } : {}),
            },
          })
          return { applied: true as const, envelope: e, audit: result.audit }
        },
        { etiqueta: 'executeHttpOperation', ...PLAZO_DEL_RECIBO },
      )
      return settled.applied
        ? { kind: 'TERMINAL', envelope: settled.envelope, appliedNow: true, audit: settled.audit }
        : recovered(settled.envelope)
    } catch (error) {
      // UnknownRefs: the rejection could not prove its refs; the whole tx (and its key) rolled back.
      if (isReceiptKeyCollision(error) || error instanceof UnknownRefs) {
        const winner = await lookup(i)
        return winner ? recovered(decode(winner, i, true)) : retry()
      }
      // Como antes del SAVEPOINT: una transacción nueva vuelve a probar sus referencias; si tampoco se puede, no se decidió nada.
      if (error instanceof RejectionNotStored) return insertRejected(i, i.actorId, error.rejection)
      if (error instanceof AppError) throw error
      // Codex r13 #2 / r14: si la red de 45 s vence en los milisegundos entre el último guardado del rechazo y el COMMIT, no se decidió
      // nada (RETRY). Se deja así a propósito (huecos-extremadamente-raros.md, «D4 · Esperas largas»): recordarlo fuera del cuerpo
      // rompe la red por traba (S5b) y un intento viejo podía dejar un rechazo que no era de este intento.
      return retry()
    }
  }).then(reply => completeCancellation(input, reply))
}
export function resolveHttpOperation<A extends Action>(input: OperationInput<A>): Promise<OperationReply> {
  return databaseOutcome(async () => {
    const i: OperationInput = { ...input, manifest: parseManifest(input.manifest) }
    const access = await readResolveAccess(i)
    const existing = await lookup(i)
    if (existing) return resolveStored(existing, i)
    if (!access.delegated) throw new ForbiddenError('Solicita resolución gerencial de esta operación', 'HTTP_OPERATION_ACCESS_DENIED')
    return insertRejected(i, null, { status: 409, code: 'OPERATION_NOT_APPLIED', message: 'La operación no fue aplicada' })
  }).then(reply => completeCancellation(input, reply))
}

async function completeCancellation<A extends Action>(input: OperationInput<A>, reply: OperationReply): Promise<OperationReply> {
  if (input.manifest.action === 'cancelOrder' && reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED') {
    await tryDrainCancelledOrderEffects({ venueId: input.venueId, idempotencyKey: HTTP_PREFIX + input.operation.id })
  }
  return reply
}
