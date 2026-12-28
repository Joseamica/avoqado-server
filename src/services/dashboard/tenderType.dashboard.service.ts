import { WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT } from '../exchanges/exchangeMarks'
// src/services/dashboard/tenderType.dashboard.service.ts

/**
 * VenueTenderType catalog (custom payment types) — slice A1.
 *
 * A tender type is a reporting/settlement LABEL layered on top of the fiscal
 * `PaymentMethod` enum ("Uber Eats", "Vale de despensa"), Square/Alegra-style.
 * Invariants enforced here (each one was an adversarial-audit finding — don't relax
 * them without re-auditing):
 *
 * - Custom rows ALWAYS resolve to `baseMethod = OTHER`. The caller cannot pick it.
 * - `normalizedName` is server-computed; it is the per-venue uniqueness key.
 * - Money/fiscal-semantic edits (name, countsAsPhysicalCash, captureTip,
 *   commissionPercent, satFormaPago) bump `revision` and append an immutable
 *   VenueTenderTypeRevision row IN THE SAME TRANSACTION. Presentation edits
 *   (posSection, displayOrder, showOnPos, active) are last-write-wins and do NOT bump.
 * - System rows (Efectivo/Tarjetas/Transferencia) are seeded per venue and their
 *   money semantics are immutable; only presentation fields can change.
 * - `satFormaPago` must be a real SAT c_FormaPago code — '99' is forbidden by design
 *   (a PUE invoice needs the actual forma; NULL simply means "not individually
 *   invoiceable", which the UI explains).
 * - Rows are soft-disabled, never hard-deleted (Payment FKs here with Restrict, and
 *   offline replays must always resolve their reference).
 */

import { DeliveryProvider, OrderSource, PaymentFundsFlow, PaymentMethod, Prisma, TenderSection } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { logAction } from './activity-log.service'
import { esMedioDeSaldoAFavor } from '../fiscal/fiscalScope'
import { claveSatDelTipo } from '../fiscal/formaDePagoGanadora'
import { parseDbDateRange } from '../../utils/datetime'
import { HORA_DE_CORTE } from '../../utils/diaDeNegocio'
import { GiftCardError } from '../giftCards/giftCardErrors'
import { isExchangeCreditTenderKind } from '../exchanges/exchangePredicates'
import { deliveryTenderLabel } from '../delivery-channels/core/deliveryTenderLabels'
import {
  RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED,
  isReservationPrepaymentTenderKind,
} from '../reservation/reservationPrepaymentPredicates'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '../reservation/reservationPrepaymentMarks'

/** SAT c_FormaPago codes accepted for a tender type. '99 Por definir' is excluded on purpose. */
const VALID_SAT_FORMA_PAGO = new Set([
  '01', // Efectivo
  '02', // Cheque nominativo
  '03', // Transferencia electrónica de fondos
  '04', // Tarjeta de crédito
  '05', // Monedero electrónico (vale en tarjeta)
  '06', // Dinero electrónico
  '08', // Vales de despensa (papel)
  '12', // Dación en pago
  '13', // Pago por subrogación
  '14', // Pago por consignación
  '15', // Condonación
  '17', // Compensación
  '23', // Novación
  '24', // Confusión
  '25', // Remisión de deuda
  '26', // Prescripción o caducidad
  '27', // A satisfacción del acreedor
  '28', // Tarjeta de débito
  '29', // Tarjeta de servicios
  '30', // Aplicación de anticipos
  '31', // Intermediario pagos
])

/** Fields whose edit changes how money/fiscal history must be interpreted → revision bump. */
const MONEY_SEMANTIC_FIELDS = ['name', 'countsAsPhysicalCash', 'captureTip', 'commissionPercent', 'satFormaPago'] as const

export interface CreateTenderTypeInput {
  name: string
  countsAsPhysicalCash?: boolean
  captureTip?: boolean
  showOnPos?: boolean
  posSection?: TenderSection
  commissionPercent?: number | null
  satFormaPago?: string | null
  linkedOrderSource?: OrderSource | null
}

export interface UpdateTenderTypeInput {
  name?: string
  countsAsPhysicalCash?: boolean
  captureTip?: boolean
  showOnPos?: boolean
  posSection?: TenderSection
  displayOrder?: number
  commissionPercent?: number | null
  satFormaPago?: string | null
  linkedOrderSource?: OrderSource | null
  active?: boolean
}

/** System tenders seeded per venue — they mirror the built-in PaymentMethod values 1:1. */
export const SYSTEM_TENDER_SEEDS = [
  { name: 'Efectivo', baseMethod: 'CASH', countsAsPhysicalCash: true, satFormaPago: '01', posSection: 'PRIMARY', displayOrder: 0 },
  {
    name: 'Tarjeta de crédito',
    baseMethod: 'CREDIT_CARD',
    countsAsPhysicalCash: false,
    satFormaPago: '04',
    posSection: 'PRIMARY',
    displayOrder: 1,
  },
  {
    name: 'Tarjeta de débito',
    baseMethod: 'DEBIT_CARD',
    countsAsPhysicalCash: false,
    satFormaPago: '28',
    posSection: 'PRIMARY',
    displayOrder: 2,
  },
  {
    name: 'Transferencia',
    baseMethod: 'BANK_TRANSFER',
    countsAsPhysicalCash: false,
    satFormaPago: '03',
    posSection: 'MORE',
    displayOrder: 3,
  },
] as const

/** Lowercase, trim, strip accents, collapse inner whitespace — the uniqueness key per venue. */
export function normalizeTenderName(name: string): string {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, ' ')
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
}

function validateSatFormaPago(code: string | null | undefined): void {
  if (code == null) return
  if (code === '99') {
    throw new BadRequestError(
      "La forma SAT '99 (Por definir)' no se puede asignar a un tipo de pago: el SAT exige la forma real en facturas PUE. Déjala vacía si este tipo no se factura individualmente.",
    )
  }
  if (!VALID_SAT_FORMA_PAGO.has(code)) {
    throw new BadRequestError(`'${code}' no es una forma de pago válida del catálogo del SAT.`)
  }
}

/** hz:e1c9f36f:D4: con la 31 el cliente le pagó a un intermediario; lo que entra al cajón lo cobró el negocio y se factura con otra forma. */
function validateIntermediario(countsAsPhysicalCash: boolean | undefined, satFormaPago: string | null | undefined): void {
  if (countsAsPhysicalCash && satFormaPago === '31')
    throw new BadRequestError(
      '«31 — Intermediario de pagos» es para lo que tu cliente le paga a la app. Si ese dinero entra a tu cajón, elige «01 — Efectivo» u otra forma del SAT.',
    )
}

function validateCommission(percent: number | null | undefined): void {
  if (percent == null) return
  if (typeof percent !== 'number' || Number.isNaN(percent) || percent < 0 || percent > 100) {
    throw new BadRequestError('La comisión debe ser un porcentaje entre 0 y 100.')
  }
}

function toCommissionDecimal(percent: number | null | undefined): Prisma.Decimal | null {
  return percent == null ? null : new Prisma.Decimal(percent.toFixed(2))
}

/**
 * Idempotent per-venue seed of the system tender rows (parent + revision 1 each).
 * Fast-path on count so calling it on every catalog read costs one indexed COUNT.
 * A concurrent seeder winning the unique-constraint race is tolerated silently.
 */
export async function ensureSystemTenderTypes(venueId: string): Promise<void> {
  // Sólo las cuatro semillas (systemKind nulo): el tender «Tarjeta de regalo» también es isSystem y, si contara, una
  // semilla faltante nunca se volvería a crear.
  const existing = await prisma.venueTenderType.count({ where: { venueId, isSystem: true, systemKind: null } })
  if (existing >= SYSTEM_TENDER_SEEDS.length) return

  for (const seed of SYSTEM_TENDER_SEEDS) {
    try {
      await prisma.$transaction(async tx => {
        const already = await tx.venueTenderType.findFirst({
          where: { venueId, normalizedName: normalizeTenderName(seed.name) },
          select: { id: true },
        })
        if (already) return
        const created = await tx.venueTenderType.create({
          data: {
            venueId,
            name: seed.name,
            normalizedName: normalizeTenderName(seed.name),
            baseMethod: seed.baseMethod,
            isSystem: true,
            countsAsPhysicalCash: seed.countsAsPhysicalCash,
            captureTip: true,
            showOnPos: true,
            posSection: seed.posSection,
            displayOrder: seed.displayOrder,
            satFormaPago: seed.satFormaPago,
            revision: 1,
          },
        })
        await tx.venueTenderTypeRevision.create({
          data: {
            venueId,
            tenderTypeId: created.id,
            revision: 1,
            name: seed.name,
            countsAsPhysicalCash: seed.countsAsPhysicalCash,
            captureTip: true,
            commissionPercent: null,
            satFormaPago: seed.satFormaPago,
            createdBy: null,
          },
        })
      })
    } catch (error) {
      if (isUniqueViolation(error)) continue // concurrent seeder won — same outcome
      throw error
    }
  }
}

/** Venue catalog, lazily seeded. Stable order: section → displayOrder → createdAt → id. */
export async function listTenderTypes(venueId: string) {
  await ensureSystemTenderTypes(venueId)
  const tipos = await prisma.venueTenderType.findMany({
    where: { venueId },
    orderBy: [{ posSection: 'asc' }, { displayOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  return tipos.map(t => ({ ...t, satFormaPago: claveSatDelTipo(t) }))
}

export async function createTenderType(venueId: string, input: CreateTenderTypeInput, performedBy?: string) {
  const name = input.name?.trim().replace(/\s+/g, ' ')
  if (!name) throw new BadRequestError('El nombre de la forma de pago es requerido.')
  if (name.length > 80) throw new BadRequestError('El nombre de la forma de pago no puede exceder 80 caracteres.')
  validateSatFormaPago(input.satFormaPago)
  validateIntermediario(input.countsAsPhysicalCash, input.satFormaPago)
  validateCommission(input.commissionPercent)

  const normalizedName = normalizeTenderName(name)
  const commission = toCommissionDecimal(input.commissionPercent)

  let created
  try {
    created = await prisma.$transaction(async tx => {
      const tender = await tx.venueTenderType.create({
        data: {
          venueId,
          name,
          normalizedName,
          // 🔴 Invariant: custom rows are ALWAYS OTHER — the fiscal spine (`PaymentMethod`)
          // is never client-selectable. Square-parity: the name is a reporting layer.
          baseMethod: 'OTHER',
          isSystem: false,
          countsAsPhysicalCash: input.countsAsPhysicalCash ?? false,
          captureTip: input.captureTip ?? true,
          showOnPos: input.showOnPos ?? true,
          posSection: input.posSection ?? 'MORE',
          commissionPercent: commission,
          satFormaPago: input.satFormaPago ?? null,
          linkedOrderSource: input.linkedOrderSource ?? null,
          revision: 1,
        },
      })
      await tx.venueTenderTypeRevision.create({
        data: {
          venueId,
          tenderTypeId: tender.id,
          revision: 1,
          name,
          countsAsPhysicalCash: input.countsAsPhysicalCash ?? false,
          captureTip: input.captureTip ?? true,
          commissionPercent: commission,
          satFormaPago: input.satFormaPago ?? null,
          createdBy: performedBy ?? null,
        },
      })
      return tender
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ConflictError(`Ya existe una forma de pago llamada "${name}" en este negocio.`)
    }
    throw error
  }

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'TENDER_TYPE_CREATED',
    entity: 'VenueTenderType',
    entityId: created.id,
    data: {
      name,
      countsAsPhysicalCash: input.countsAsPhysicalCash ?? false,
      commissionPercent: input.commissionPercent ?? null,
      satFormaPago: input.satFormaPago ?? null,
    },
  })
  return created
}

/**
 * Optimistic update: `expectedRevision` is the money-semantic version the editor was
 * looking at. Money edits use it as a hard precondition (409 on mismatch) and bump it;
 * presentation edits share the precondition but are last-write-wins (no bump, no row).
 */
export async function updateTenderType(
  venueId: string,
  tenderTypeId: string,
  expectedRevision: number,
  input: UpdateTenderTypeInput,
  performedBy?: string,
) {
  const existing = await prisma.venueTenderType.findFirst({ where: { id: tenderTypeId, venueId } })
  if (!existing) throw new NotFoundError('Forma de pago no encontrada.')
  // Cambio de producto (spec 2026-10-20 §6.2): el «Crédito de cambio» tampoco; su rama va antes para dejar intacta la de regalo.
  if (isExchangeCreditTenderKind(existing.systemKind)) {
    throw new BadRequestError(
      'La forma de pago «Crédito de cambio» la administra Avoqado: no se puede editar ni apagar.',
      'EXCHANGE_CREDIT_TENDER_NOT_ALLOWED',
    )
  }
  // Saldo a favor (spec 2026-10-30 §5.3; S8b): el destino de las devoluciones a saldo, con su propio texto (no el de tarjetas).
  if (esMedioDeSaldoAFavor(existing.systemKind)) {
    throw new BadRequestError(
      'La forma de pago «Saldo a favor» la administra Avoqado: no se puede editar ni apagar. Sólo lo usan los reembolsos que se abonan al saldo de un cliente.',
      'STORE_CREDIT_TENDER_NOT_ALLOWED',
    )
  }
  // hz:fa9494ad:D14: «Pagado en línea» (el anticipo de una reserva aplicado a su cuenta), con su propio texto.
  if (isReservationPrepaymentTenderKind(existing.systemKind)) {
    throw new BadRequestError(
      'El tipo de pago «Pagado en línea» lo administra Avoqado: no se puede editar ni apagar. Sólo lo usa la cuenta de una reservación que ya se pagó en línea.',
      RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED,
    )
  }
  // R4: un tender que administra Avoqado (systemKind) no se edita, no se apaga y no se muestra en el POS por decisión
  // del negocio: ni dinero, ni presentación, ni `active`.
  if (existing.systemKind != null) {
    throw new GiftCardError(
      'GIFT_CARD_TENDER_NOT_ALLOWED',
      'La forma de pago «Tarjeta de regalo» la administra Avoqado: no se puede editar ni apagar. Para dejar de vender tarjetas, apaga la función en Ajustes › Tarjetas de regalo.',
      400,
    )
  }

  const touchesMoney = MONEY_SEMANTIC_FIELDS.some(field => input[field] !== undefined)
  if (existing.isSystem && touchesMoney) {
    throw new BadRequestError(
      'Las formas de pago del sistema (Efectivo, Tarjetas, Transferencia) no se pueden renombrar ni cambiar su semántica de dinero. Crea una forma de pago personalizada si necesitas otro comportamiento.',
    )
  }
  // hz:9509ef76:D3: la ingesta de un canal de delivery y el efectivo de Rappi en el POS encuentran su forma de pago
  // por el NOMBRE. Renombrarla haría que el siguiente pedido cree otra «Rappi» sin comisión ni clave del SAT. Cuenta
  // también una conexión pendiente o desconectada: al confirmarse o al reconectar se vuelve a buscar por el nombre, y una
  // desconectada sigue recibiendo los pedidos ya aceptados.
  if (input.name !== undefined && normalizeTenderName(input.name) !== existing.normalizedName) {
    const canal = Object.values(DeliveryProvider).find(p => normalizeTenderName(deliveryTenderLabel(p)) === existing.normalizedName)
    if (canal && (await prisma.deliveryChannelLink.findFirst({ where: { venueId, provider: canal }, select: { id: true } }))) {
      throw new BadRequestError(
        `«${existing.name}» es la forma de pago de tu conexión con ${deliveryTenderLabel(canal)}: con ella se registran sus pedidos, aunque la conexión esté pendiente o desconectada. Su nombre no se puede cambiar; su comisión y su clave del SAT sí.`,
        'DELIVERY_TENDER_RENAME_NOT_ALLOWED',
      )
    }
  }

  if (input.name !== undefined) {
    const name = input.name?.trim()
    if (!name) throw new BadRequestError('El nombre de la forma de pago es requerido.')
    if (name.length > 80) throw new BadRequestError('El nombre de la forma de pago no puede exceder 80 caracteres.')
  }
  validateSatFormaPago(input.satFormaPago)
  if (input.countsAsPhysicalCash !== undefined || input.satFormaPago !== undefined)
    validateIntermediario(
      input.countsAsPhysicalCash ?? existing.countsAsPhysicalCash,
      input.satFormaPago === undefined ? existing.satFormaPago : input.satFormaPago,
    )
  validateCommission(input.commissionPercent)

  const data: Prisma.VenueTenderTypeUpdateManyMutationInput = {}
  if (input.name !== undefined) {
    data.name = input.name.trim()
    ;(data as Record<string, unknown>).normalizedName = normalizeTenderName(input.name)
  }
  if (input.countsAsPhysicalCash !== undefined) data.countsAsPhysicalCash = input.countsAsPhysicalCash
  if (input.captureTip !== undefined) data.captureTip = input.captureTip
  if (input.showOnPos !== undefined) data.showOnPos = input.showOnPos
  if (input.posSection !== undefined) data.posSection = input.posSection
  if (input.displayOrder !== undefined) data.displayOrder = input.displayOrder
  if (input.commissionPercent !== undefined) data.commissionPercent = toCommissionDecimal(input.commissionPercent)
  if (input.satFormaPago !== undefined) data.satFormaPago = input.satFormaPago
  if (input.linkedOrderSource !== undefined) data.linkedOrderSource = input.linkedOrderSource
  if (input.active !== undefined) data.active = input.active
  if (Object.keys(data).length === 0) return existing
  if (touchesMoney) data.revision = { increment: 1 }

  const updated = await prisma.$transaction(async tx => {
    const result = await tx.venueTenderType.updateMany({
      // venueId in the WHERE is tenant isolation at the effect boundary, not just the read.
      where: { id: tenderTypeId, venueId, revision: expectedRevision },
      data,
    })
    if (result.count === 0) {
      throw new ConflictError('La forma de pago cambió mientras la editabas. Recarga la lista e intenta de nuevo.')
    }
    const fresh = await tx.venueTenderType.findFirst({ where: { id: tenderTypeId, venueId } })
    if (touchesMoney && fresh) {
      await tx.venueTenderTypeRevision.create({
        data: {
          venueId,
          tenderTypeId,
          revision: fresh.revision,
          name: fresh.name,
          countsAsPhysicalCash: fresh.countsAsPhysicalCash,
          captureTip: fresh.captureTip,
          commissionPercent: fresh.commissionPercent,
          satFormaPago: fresh.satFormaPago,
          createdBy: performedBy ?? null,
        },
      })
    }
    return fresh
  })

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'TENDER_TYPE_UPDATED',
    entity: 'VenueTenderType',
    entityId: tenderTypeId,
    data: { changes: JSON.parse(JSON.stringify(input)), touchesMoney },
  })
  return updated
}

/** Lo que el SERVIDOR resuelve al cobrar con un tender. El cliente no manda nada de esto. */
export interface ResolvedTenderCharge {
  tenderTypeId: string
  tenderRevision: number
  method: PaymentMethod
  tenderLabel: string
  tenderCountsAsCash: boolean
  tenderCaptureTip: boolean
  tenderSatFormaPago: string | null
  tenderCommissionPercent: Prisma.Decimal | null
  fundsFlow: PaymentFundsFlow
}

/**
 * Resuelve la semántica de dinero de un cobro a partir de `{tenderTypeId, revision}`.
 *
 * 🔴 Invariante P0 de la auditoría v4: **el cliente NUNCA manda comisión, "entra al
 * cajón" ni forma SAT**. Un POS con bug o alterado podría reportar comisión cero y
 * descuadrar los reportes sin que nadie lo note. El POS sólo dice CUÁL tender y en
 * QUÉ versión lo vio; todo lo demás sale de `VenueTenderTypeRevision`, que es
 * append-only, así que editar el catálogo mañana no reinterpreta este cobro.
 *
 * La revisión se lee POR SU NÚMERO, no "la vigente": un cobro encolado sin red se
 * registra con la semántica que regía CUANDO se cobró, no con la de hoy.
 *
 * @param expectedRevision revisión que el POS tenía a la vista. Si ya no existe, el
 *   cobro se rechaza (referencia fabricada) en vez de adivinar.
 */
export async function resolveTenderForCharge(
  venueId: string,
  tenderTypeId: string,
  expectedRevision: number,
  tx: Prisma.TransactionClient | typeof prisma = prisma,
  /**
   * `'online'` (default) — cobro EN VIVO: se exige el tender activo y en su revisión
   * VIGENTE. Si el catálogo cambió, el POS refresca y reintenta; nadie cobra con la
   * comisión de ayer.
   *
   * `'replay'` — venta que YA OCURRIÓ y viene de la cola offline. **El dinero ya se
   * cobró: rechazarla sería perder una venta legítima.** Se honra la revisión que el
   * cajero tenía enfrente al cobrar, aunque hoy exista una más nueva o el tipo se haya
   * apagado después. Misma lección que el 409: un desenlace ya ocurrido es un hecho,
   * no se re-litiga. Lo único que se sigue exigiendo es que esa revisión EXISTA — una
   * referencia inventada se rechaza y cae en cuarentena visible.
   */
  mode: 'online' | 'replay' = 'online',
): Promise<ResolvedTenderCharge> {
  // La FK compuesta hace imposible cruzar venues, pero el filtro explícito mantiene
  // el aislamiento en la FRONTERA del efecto, no sólo en el esquema.
  const tender = await tx.venueTenderType.findFirst({
    where: { id: tenderTypeId, venueId },
    select: { id: true, baseMethod: true, active: true, showOnPos: true, revision: true, name: true, systemKind: true },
  })
  if (!tender) throw new NotFoundError('Forma de pago no encontrada en este negocio.')
  // Cambio de producto (spec 2026-10-20 §6.2): el crédito de cambio nunca es un medio de cobro; la operación de Cambio lo resuelve
  // aparte (`resolveExchangeCreditTenderInTx`). Ningún cobro manual —en vivo o reproducido de la cola— lo puede usar.
  if (isExchangeCreditTenderKind(tender.systemKind)) {
    throw new BadRequestError('El crédito de cambio sólo lo aplica la operación de Cambio.', 'EXCHANGE_CREDIT_TENDER_NOT_ALLOWED')
  }
  // Saldo a favor (S8b): el medio STORE_CREDIT sólo es el destino de una devolución; la clienta gasta su saldo con «Pagar con saldo».
  if (esMedioDeSaldoAFavor(tender.systemKind)) {
    throw new BadRequestError(
      'El saldo a favor no es una forma de pago: el cliente lo gasta con «Pagar con saldo» y el código que le llega a su teléfono.',
      'STORE_CREDIT_TENDER_NOT_ALLOWED',
    )
  }
  // hz:fa9494ad:D14: «Pagado en línea» sólo lo aplica el sistema al abrir la cuenta de la llegada de una reserva ya pagada.
  if (isReservationPrepaymentTenderKind(tender.systemKind)) {
    throw new BadRequestError(
      '«Pagado en línea» no es un tipo de pago que se escoja: el sistema lo pone solo cuando el cliente ya pagó al reservar.',
      RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED,
    )
  }
  // R4 / Review Focus 2: el saldo de una tarjeta de regalo sólo se cobra por «Pagar con saldo» (prueba de posesión,
  // descuento condicionado de la libreta). Ningún cobro manual —en vivo o reproducido de la cola— lo puede usar.
  if (tender.systemKind != null) {
    throw new GiftCardError(
      'GIFT_CARD_TENDER_NOT_ALLOWED',
      'El saldo de tarjeta de regalo sólo se cobra con «Pagar con saldo», escaneando o tecleando el código de la tarjeta.',
      400,
    )
  }

  // 🔴 Se consultaba `active` y nunca se evaluaba: un POS con la lista vieja seguía
  // cobrando con un tipo apagado indefinidamente. Apagar un tipo tiene que surtir
  // efecto en el siguiente cobro, no cuando al POS se le ocurra refrescar.
  if (mode === 'online' && !tender.active) {
    throw new BadRequestError(`La forma de pago "${tender.name}" está desactivada. Refresca las formas de pago en el punto de venta.`)
  }
  // hz:8ad87344:D2 (founder: «a»): esconderlo del punto de venta no sube la revisión, así que un POS con la lista vieja lo seguía
  // registrando. Todo cobro en vivo que llega aquí lo manda el POS (Cobrar, el Cambio; la terminal no acepta tipos y el panel no
  // pasa por aquí); la venta sin red ya ocurrió y se honra, como con `active`.
  if (mode === 'online' && tender.showOnPos === false) {
    throw new BadRequestError(
      `La forma de pago "${tender.name}" ya no está disponible en el punto de venta. Refresca las formas de pago y elige otra.`,
    )
  }

  // 🔴 Y aceptaba CUALQUIER revisión existente: un POS rancio (o alterado) podía cobrar
  // para siempre con la revisión que tenía comisión 0% antes de que se subiera a 30%.
  // ONLINE se exige la revisión VIGENTE — si el catálogo cambió, el POS refresca y
  // reintenta. (El replay OFFLINE necesita su propia política verificable; hasta que
  // exista, el reducer no acepta tenders — ver sync.mobile.service.)
  if (mode === 'online' && tender.revision !== expectedRevision) {
    throw new BadRequestError(
      `La forma de pago "${tender.name}" cambió (versión ${expectedRevision} → ${tender.revision}). Refresca las formas de pago en el punto de venta e intenta de nuevo.`,
    )
  }

  const revision = await tx.venueTenderTypeRevision.findFirst({
    where: { tenderTypeId, venueId, revision: expectedRevision },
  })
  if (!revision) {
    // Referencia fabricada o de otro venue: NO se adivina con la revisión vigente,
    // porque eso aplicaría una comisión que el cajero nunca vio.
    throw new BadRequestError(
      `La forma de pago cambió o no existe la versión ${expectedRevision}. Refresca las formas de pago en el punto de venta e intenta de nuevo.`,
    )
  }

  return {
    tenderTypeId: tender.id,
    tenderRevision: revision.revision,
    // El método fiscal lo decide el CATÁLOGO, nunca el cliente.
    method: tender.baseMethod,
    tenderLabel: revision.name,
    tenderCountsAsCash: revision.countsAsPhysicalCash,
    tenderCaptureTip: revision.captureTip,
    tenderSatFormaPago: revision.satFormaPago,
    tenderCommissionPercent: revision.commissionPercent,
    // Un tender que entra al cajón es efectivo físico; el resto es dinero que
    // Avoqado NO procesó (terminal ajena, plataforma de delivery, vale).
    fundsFlow: revision.countsAsPhysicalCash ? PaymentFundsFlow.CASH_DRAWER : PaymentFundsFlow.EXTERNAL_RECORDED,
  }
}

/** Comisión comercial del tender sobre la VENTA (sin propina), 2 decimales. */
export function computeTenderCommission(percent: Prisma.Decimal | null, amount: Prisma.Decimal): Prisma.Decimal | null {
  if (percent == null) return null
  return amount.mul(percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
}

// ============================================================================
// REPORTE DE COMISIONES POR TIPO DE PAGO
// ============================================================================

export interface TenderCommissionRow {
  tenderTypeId: string
  tenderLabel: string
  /** Cobros con este tipo en el rango. */
  count: number
  /** Venta bruta (sin propina) cobrada con este tipo. */
  gross: number
  /** Comisión que el negocio pagó — la CONGELADA en cada cobro, sumada. */
  commission: number
  /** Lo que le queda al negocio: bruto − comisión. */
  net: number
}

export interface TenderCommissionsReport {
  from: Date
  to: Date
  rows: TenderCommissionRow[]
  totalGross: number
  totalCommission: number
  totalNet: number
}

/**
 * "¿Cuánto me cobró Uber Eats este mes?" — la pregunta que el dueño no podía contestar
 * desde ningún lado.
 *
 * 🔴 SUMA la comisión CONGELADA en cada cobro (`tenderCommissionAmount`), nunca la recalcula
 * con el porcentaje de HOY. Si el negocio sube su comisión de 30% a 35% el martes, el costo
 * del mes pasado NO puede reescribirse — por eso el monto se congela al cobrar y aquí sólo
 * se suma.
 *
 * Cuenta TODO cobro completado que no sea reembolso — incluida la **venta rápida** (`FAST`),
 * que es donde el mostrador más usa estos tipos. Un reembolso MANUAL queda fuera porque NO
 * hereda comisión a propósito (no sabemos si la plataforma la devuelve al cancelar), así que
 * restarlo inventaría un ahorro que quizá no ocurrió.
 *
 * La excepción es la compensación del PROVEEDOR de reparto (`processorData.provenance =
 * 'PROVIDER_ADJUSTMENT'`, spec KDS Uber [N-9]): ahí el proveedor SÍ devolvió su comisión
 * proporcional, y la fila la lleva en negativo — suma con signo a venta y comisión. El conteo
 * sigue siendo de COBROS: una compensación no es un cobro.
 */
export async function getTenderCommissionsReport(
  venueId: string,
  // `diaDeNegocio` (hz:117e7d39:D6): cada día va de las 4:00 a las 3:59:59.999; el panel lo pide con `diaDeNegocio=1`, el MCP siempre.
  filters: { from?: string; to?: string; diaDeNegocio?: boolean },
): Promise<TenderCommissionsReport> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  // El rango es del día LOCAL del negocio: con el host en UTC (prod), parsear "2026-08-01" a
  // secas daría jul-31 18:00 en México y el reporte arrancaría un día antes.
  const { from, to } = parseDbDateRange(filters.from, filters.to, venue?.timezone, 30, filters.diaDeNegocio ? HORA_DE_CORTE : undefined)

  const base = {
    venueId,
    tenderTypeId: { not: null },
    status: 'COMPLETED' as const,
    createdAt: { gte: from, lte: to },
    // hz:fa9494ad:D14: «Pagado en línea» y su reverso tampoco son un tipo de pago del día: lo pagó la clienta al reservar.
    AND: [WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT, WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT],
  }
  // 🔴 `{ not: 'REFUND' }`, NO `'REGULAR'`: la venta rápida del mostrador se guarda como
  // `FAST`, y es justo donde más se usan los tipos propios. Filtrar por REGULAR mostraba
  // CERO en el caso más común (encontrado validando contra datos reales, no con mocks).
  const cobros = { type: { not: 'REFUND' as const } }
  // Un renglón por TIPO, con su nombre de HOY, como el Resumen de ventas (D12.3): lo pagado dentro de Rappi/Uber guarda el cobro sin
  // `tenderLabel` y el efectivo de Rappi sí lo guarda, así que agrupar por ese texto daba «Sin nombre» y partía el tipo (hz:9509ef76:D5).
  const conteos = await prisma.payment.groupBy({
    by: ['tenderTypeId'],
    where: { ...base, ...cobros },
    _count: { _all: true },
  })
  const grouped = await prisma.payment.groupBy({
    by: ['tenderTypeId'],
    where: {
      ...base,
      OR: [cobros, { type: 'REFUND', processorData: { path: ['provenance'], equals: 'PROVIDER_ADJUSTMENT' } }],
    },
    _sum: { tenderCommissionAmount: true, amount: true, tipAmount: true },
  })
  const ids = grouped.map(g => g.tenderTypeId as string)
  const tipos = ids.length
    ? await prisma.venueTenderType.findMany({
        where: { venueId, id: { in: ids } },
        select: { id: true, name: true },
        take: ids.length,
      })
    : []
  const nombrePorTipo = new Map(tipos.map(t => [t.id, t.name]))
  const cobrosPorTipo = new Map(conteos.map(c => [c.tenderTypeId, c._count._all]))

  const rows: TenderCommissionRow[] = grouped.map(g => {
    const commission = Number(g._sum.tenderCommissionAmount ?? 0)
    const gross = Number(g._sum.amount ?? 0)
    return {
      tenderTypeId: g.tenderTypeId as string,
      tenderLabel: nombrePorTipo.get(g.tenderTypeId as string) ?? 'Sin nombre',
      count: cobrosPorTipo.get(g.tenderTypeId) ?? 0,
      gross,
      commission,
      net: Number((gross - commission).toFixed(2)),
    }
  })

  // Lo que más cuesta va primero: es la lectura que el dueño busca al abrir el reporte.
  rows.sort((a, b) => b.commission - a.commission)

  const sum = (pick: (r: TenderCommissionRow) => number) => Number(rows.reduce((acc, r) => acc + pick(r), 0).toFixed(2))

  return {
    from,
    to,
    rows,
    totalGross: sum(r => r.gross),
    totalCommission: sum(r => r.commission),
    totalNet: sum(r => r.net),
  }
}
