import { Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'
import { fromZonedTime } from 'date-fns-tz'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { serializedInventoryService } from '../serialized-inventory/serializedInventory.service'
import { logAction } from './activity-log.service'
import { loVistoCambio } from '../shared/loVistoCambio'
import {
  resolveIccid,
  resolveVenue,
  resolveStaffByCode,
  resolveCategory,
  mapPaymentForm,
  mapSaleStatus,
  parseAmount,
} from './manualSale.resolvers'
import type { ManualSaleOutcome } from './manualSale.resolvers'
import { manualSaleRowSchema, type ManualSaleRowInput } from '../../schemas/dashboard/manualSale.schema'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import AppError from '@/errors/AppError'
import { normalizeLinkingNumber, isValidTerminalNumber } from '../playtelecom/linkingNumber.rules'
import { findDuplicatesForSales, type NumberMatchSummary } from '../playtelecom/linkingNumber.duplicates'

/**
 * Creates ONE complete, already-approved external SIM sale in a single atomic
 * transaction — the money-critical core of "Subir ventas fuera de TPV"
 * (PlayTelecom / Walmart SIM sales recorded outside the TPV, after the fact).
 *
 * Unlike a normal TPV sale (which lands as a PENDING SaleVerification awaiting
 * back-office documentation review), a manual upload represents a sale whose
 * outcome ya se decidió fuera del sistema, así que la SaleVerification se crea
 * directamente en su estado FINAL, con el actor que sube el archivo estampado
 * como revisor:
 *
 *   - "Aprobada" (default) → COMPLETED, la documentación se revisó offline.
 *   - "Rechazada"          → REJECTED, venta perdida: el SIM salió pero la línea
 *                            no se pudo vincular/portar y el cliente ya se fue.
 *
 * En AMBOS casos el SIM se marca SOLD. Ésa es la decisión de producto detrás de
 * la columna "Estatus de Venta" (Isaac / founder, 2026-08-17): una venta rechazada
 * SÍ sacó el SIM del inventario físico, así que dejarlo en custodia del supervisor
 * es exactamente la mentira que la columna vino a arreglar. El resultado es idéntico
 * al de una venta del TPV que el back-office rechazó — mismo par (SOLD, REJECTED),
 * ningún estado inventado aparte.
 *
 * All 6 opaque row values are resolved to real org-scoped records first
 * (`manualSale.resolvers.ts`). On ANY resolver error nothing has been written
 * yet, so returning `{ ok:false }` from inside the `$transaction` rolls back
 * cleanly. The one shared `SerializedItem` (org-level) is flipped to SOLD via
 * `markAsSold`, which sets `sellingVenueId` to the resolved STORE venue.
 *
 * Reuses existing enum values (`Order.type='MANUAL_ENTRY'`,
 * `source='DASHBOARD_MANUAL'`) — no migration. `posRawData.manualSerializedSale`
 * tags the row so reports can distinguish these from real TPV sales.
 *
 * Audit is dual-written AFTER the tx, fire-and-forget (`void`, never throws,
 * outside `$transaction`): an `ActivityLog` (MANUAL_SALE_CREATED) for the owner
 * audit screen + a `SerializedItemCustodyEvent` (MARKED_SOLD) for the custody
 * timeline — mirroring `scripts/temp-mark-sim-sold.ts`.
 */

const VENUE_TIMEZONE_DEFAULT = 'America/Mexico_City'

export type CreateOneManualSaleResult =
  | { ok: true; orderId: string; verificationId: string; venueId: string; saleStatus: ManualSaleOutcome }
  | { ok: false; error: string; code?: string }

interface ManualSaleAuditPayload {
  serializedItemId: string
  serialNumber: string
  fromCustodyState: string | null
  fromStaffId: string | null
  sellerStaffId: string
  storeName: string
  amount: string
}

/** Narrows a resolver return to its error branch. */
function isError<T extends object>(v: T | { error: string }): v is { error: string } {
  return (v as { error?: string }).error !== undefined
}

/**
 * Internal tx result: on success it carries the audit payload back OUT of the
 * transaction so the post-tx fire-and-forget audit can run without mutating a
 * closure variable (which TS can't narrow across the callback boundary).
 */
type TxResult =
  | {
      ok: true
      orderId: string
      verificationId: string
      venueId: string
      saleStatus: ManualSaleOutcome
      audit: ManualSaleAuditPayload
    }
  | { ok: false; error: string }

/** `requireLinkingNumber` = el interruptor del número de vinculación de la organización (`isLinkingNumberEnabledForOrg`). */
export interface ManualSaleOptions {
  requireLinkingNumber: boolean
  /** Lo que se dijo que se vendería, dónde y por quién. Si al vender es otra cosa (cambió un nombre, un código o la ficha), no se registra. */
  visto?: { ficha: string; tienda: string; vendedor: string }
}

interface RowNumbers {
  linkingNumber: string | null
  portedNumber: string | null
}
/** Una fila de «crear» de la vista previa con sus números ya normalizados (para marcar repetidos al final). */
type NumberedRow = RowNumbers & { result: RowResult; iccid: string }

export const isPortabilidadSale = (saleType: string): boolean => /portabilidad/i.test(saleType)

/** Sólo dígitos (quita espacios, guiones, puntos y paréntesis) y 9 o 10 de ellos, como en la terminal (Ruling A8-1). */
function readNumber(raw: string | undefined, missing: string, invalid: string): string | { error: string } {
  const digits = normalizeLinkingNumber(raw ?? '')
  if (!digits) return { error: missing }
  return isValidTerminalNumber(digits) ? digits : { error: invalid }
}

/**
 * Los números de la fila. Prendido: el de vinculación es obligatorio, y el portado también si la fila es de
 * portabilidad; un portado en una venta que no es de portabilidad es error (nunca se tira un dato en silencio,
 * Ruling A8-4). Apagado: se ignoran por completo, sin validar ni guardar ni buscar repetidos — la plantilla vieja, el
 * MCP y cualquier otro negocio siguen igual que antes. Puro: no toca la base.
 */
export function resolveRowNumbers(row: ManualSaleRowInput, requireLinkingNumber: boolean): RowNumbers | { error: string } {
  if (!requireLinkingNumber) return { linkingNumber: null, portedNumber: null }
  const linking = readNumber(row.linkingNumber, 'Falta el número de vinculación', 'Número de vinculación inválido')
  const ported = isPortabilidadSale(row.saleType)
    ? readNumber(row.portedNumber, 'Falta el número portado', 'Número portado inválido')
    : normalizeLinkingNumber(row.portedNumber ?? '') // un «-» o «( )» de relleno no tiene dígitos: cuenta como vacío
      ? {
          // Dice qué columna corregir y qué se leyó, para que se arregle en el Excel sin adivinar (hz:0b19f986:D2).
          error: `«Número portado»: la venta no es de portabilidad («Tipo de Venta»: ${row.saleType.trim()}). Déjalo vacío, o escribe Portabilidad en «Tipo de Venta»`,
        }
      : null
  if (typeof linking !== 'string' || (ported !== null && typeof ported !== 'string')) {
    return { error: [linking, ported].flatMap(r => (r !== null && typeof r !== 'string' ? [r.error] : [])).join('; ') }
  }
  return { linkingNumber: linking, portedNumber: ported }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** P2028: la base tardó y no se sabe si la venta quedó guardada (el COMMIT pudo pasar). Ver `isTransientDbError`. */
const SIN_CONFIRMAR_ERROR = 'La base tardó y no se pudo confirmar si se guardó'

/**
 * A transient DB error is one where a retry can succeed unchanged — a dropped
 * connection or a database that is briefly restarting/in-recovery (Render's small
 * Postgres instances OOM-restart and take a few seconds to come back). NOT retried:
 * resolver failures (bad ICCID, unknown seller) which are returned, never thrown.
 *
 *
 * 🔴 P2028 (la transacción pasó de su tiempo) NO se reintenta: el reloj de Prisma también corre durante el COMMIT, así que
 * la venta puede haber quedado guardada aunque llegue el P2028. Reintentar la duplicaría o la contaría como «omitida»
 * (Codex, hz:0b19f986:D6 r1). La fila sólo lo dice: no manda a reenviarla ni a buscarla (r2 y r3), porque
 * mientras no exista el candado «una SIM, una venta» (hz:0b19f986:D5) reenviar puede duplicarla.
 */
function isTransientDbError(err: unknown): boolean {
  const message = (err as Error)?.message ?? ''
  const code = (err as { code?: string })?.code
  return (
    /closed the connection|recovery mode|not yet accepting connections|Connection terminated|Can't reach database server|the database system is starting up|ECONNREFUSED|ECONNRESET/i.test(
      message,
    ) || ['P1001', 'P1002', 'P1008', 'P1017'].includes(code ?? '')
  )
}

/**
 * Runs `fn` (the sale transaction), retrying up to `attempts` times ONLY on a
 * transient DB error, with exponential backoff (300ms/600ms/1200ms). The tx rolls
 * back fully on throw and `resolveIccid` re-checks AVAILABLE, so a retry is safe and
 * can't double-sell. This stops a ~5s DB blip mid-upload from dropping sales (prod
 * 2026-07-21: the DB OOM-restarted and 9 rows were lost — infra, not logic).
 */
async function runTxWithRetry<T>(fn: () => Promise<T>, iccid: string, attempts = 3): Promise<T> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (attempt < attempts && isTransientDbError(err)) {
        const backoffMs = 300 * 2 ** (attempt - 1)
        logger.warn(
          `[MANUAL SALE] transient DB error on iccid=${iccid} (attempt ${attempt}/${attempts}), retrying in ${backoffMs}ms: ${(err as Error).message}`,
        )
        await sleep(backoffMs)
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export async function createOneManualSale(
  orgId: string,
  actorStaffId: string,
  row: ManualSaleRowInput,
  opts: ManualSaleOptions,
): Promise<CreateOneManualSaleResult> {
  // Mismo orden que la vista previa (Ruling A8-3): estatus → resolvers (omitir/error) → números → escribir.
  // Resultado declarado de la venta ("Estatus de Venta"). Es puro: un estatus no reconocido
  // devuelve error sin abrir la transacción.
  const saleStatusResult = mapSaleStatus(row.saleStatus)
  if (isError(saleStatusResult)) return { ok: false, error: saleStatusResult.error }
  const { outcome } = saleStatusResult
  // El motivo solo tiene sentido en una venta rechazada; en una aprobada se ignora.
  const rejectionNote = outcome === 'REJECTED' ? row.rejectionNote?.trim() || null : null
  // 10 caracteres al azar (el folio es único por sucursal): con 4, dos cargas en el mismo milisegundo podían chocar.
  const orderNumber = `ORD-EXT-${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`
  // Lo que dejó escrito el último intento que llegó al final (su resultado, su bitácora y el id de su renglón). Si su COMMIT
  // se guardó y sólo se perdió la respuesta, el reintento encuentra la SIM ligada a ESE renglón —un id único en la base, que
  // otra carga no puede tener— y devuelve esta venta tal cual, con la custodia que ya no se puede leer (Codex r1 #4 y #5, r2).
  let intentoQueEscribio: (Extract<TxResult, { ok: true }> & { orderItemId: string }) | null = null
  try {
    const result: TxResult = await runTxWithRetry<TxResult>(
      () =>
        prisma.$transaction(async (tx): Promise<TxResult> => {
          // 1. Una SIM, una venta (hz:0b19f986:D5). Antes de leer nada se toma el candado de ESTA SIM en la organización: la
          //    otra carga de la misma SIM espera aquí y, al seguir, cada lectura de abajo ya ve lo que esa guardó, también una
          //    ficha de sucursal creada mientras esperaba (un `FOR UPDATE` sobre las fichas no la veía: Codex r1, #2). Luego
          //    se leen TODAS sus fichas: la de organización y las de sus sucursales (la carga de stock por sucursal crea la
          //    segunda). Sin esto, dos subidas a la vez vendían dos veces, y una SIM vendida por su ficha de sucursal se volvía
          //    a vender por la de organización. Va antes de la primera escritura: perder la carrera no deja nada («omitir»).
          await apartarLaSim(tx, orgId, row.iccid)
          const fichas = await fichasDeLaSim(tx, orgId, row.iccid)
          // Vendida = SOLD o todavía ligada a su venta: marcar dañada una ficha vendida no le quita su renglón (la devolución
          // sí), y sigue siendo esa venta (Codex r1, #3).
          const vendida = fichas.find(f => f.status === 'SOLD' || f.orderItemId !== null)
          if (vendida) {
            // Un reintento tras una conexión perdida: si una ficha quedó ligada al renglón que creó el intento anterior, su
            // COMMIT sí se guardó y es esta venta. Si no, la vendió otra carga.
            const previo = intentoQueEscribio
            if (previo && fichas.some(f => f.orderItemId === previo.orderItemId)) {
              const { orderItemId: _renglon, ...estaVenta } = previo
              return estaVenta
            }
            return { ok: false as const, error: ICCID_ALREADY_SOLD_ERROR }
          }

          // 1b. Resolve the SIM (org-level; markAsSold sets sellingVenueId later) — ya con el candado de la SIM.
          const iccidResult = await resolveIccid(orgId, row.iccid, tx)
          if (isError(iccidResult)) return { ok: false as const, error: iccidResult.error }
          const { item } = iccidResult

          // 2. Resolve the rest. On any error → return (tx rolls back; nothing created).
          const venueResult = await resolveVenue(orgId, row.storeName, row.storeId, tx)
          if (isError(venueResult)) return { ok: false as const, error: venueResult.error }
          const { venue } = venueResult
          await assertVenueSalesEnabled(venue.id, tx)

          const staffResult = await resolveStaffByCode(orgId, row.promoterCode, row.promoterName, tx)
          if (isError(staffResult)) return { ok: false as const, error: staffResult.error }
          const sellerStaffId = staffResult.staff.id
          // El mismo nombre o código ya es de otra tienda o de otra persona: la venta quedaría donde nadie confirmó.
          if (opts.visto && (venue.id !== opts.visto.tienda || sellerStaffId !== opts.visto.vendedor)) throw loVistoCambio()

          // resolveCategory falls back to the SIM's own categoryId when the sheet's
          // "Tipo de SIM" column is empty (the controller-approved 4th arg).
          const categoryResult = await resolveCategory(orgId, row.simType, tx, item.categoryId ?? undefined)
          if (isError(categoryResult)) return { ok: false as const, error: categoryResult.error }

          // Los números, después de los resolvers (un SIM ya vendido sigue siendo «omitir» aunque no traiga número) y
          // ANTES de la primera escritura: un número que falta o está mal regresa con la tx intacta.
          const numbers = resolveRowNumbers(row, opts.requireLinkingNumber)
          if (isError(numbers)) return { ok: false as const, error: numbers.error }

          const { method, amountApplies } = mapPaymentForm(row.paymentForm)
          const amount = parseAmount(row.amount, amountApplies)

          // 3. Venue-local calendar day → UTC. STRING + noon anchor (host-tz-safe).
          const venueTz = (venue as { timezone?: string | null }).timezone ?? VENUE_TIMEZONE_DEFAULT
          const soldAt = fromZonedTime(`${row.saleDate}T12:00:00`, venueTz)

          const zero = new Prisma.Decimal(0)

          // 4. Order (shadow MANUAL_ENTRY). taxAmount is required on the model.
          //
          // 🔴 NO se estampa `shiftId`, y es DELIBERADO — no lo "arregles" copiando lo que hacen
          // el mostrador o la venta rápida. Esto es una carga masiva de ventas PASADAS desde el
          // Excel del cliente: `createdAt: soldAt` es la fecha de la HOJA, de otros días.
          // Estampar «el turno abierto ahora» metería ventas de la semana pasada —de OTRA
          // tienda, porque el venue se resuelve por renglón— dentro del corte de hoy, y ese
          // corte lo firma una persona. Un `shiftId` nulo sólo deja el renglón fuera de un
          // conteo; uno equivocado mete dinero ajeno en la caja de alguien.
          // Guardado por `tests/unit/services/dashboard/manualSale.sinTurno.test.ts`.
          const order = await tx.order.create({
            data: {
              venueId: venue.id,
              orderNumber,
              type: 'MANUAL_ENTRY',
              source: 'DASHBOARD_MANUAL',
              status: 'COMPLETED',
              paymentStatus: 'PAID',
              // Fuente = hoja de Excel del cliente: no se sabe si el precio ya
              // incluía IVA o no, así que no se adivina.
              contratoDePrecio: 'DESCONOCIDO',
              subtotal: amount,
              taxAmount: zero,
              total: amount,
              paidAmount: amount,
              remainingBalance: zero,
              createdAt: soldAt,
              completedAt: soldAt,
              createdById: actorStaffId,
              servedById: sellerStaffId,
              posRawData: {
                manualSerializedSale: true,
                // Permite separar en reportes las ventas externas rechazadas de las buenas
                // sin volver a cruzar contra SaleVerification.
                manualSaleStatus: outcome,
                recordedByStaffId: actorStaffId,
                iccid: item.serialNumber,
                storeName: row.storeName,
              },
            },
          })

          // 5. OrderItem for the SIM. productName from category label; productSku
          //    carries the serial (matches the TPV serialized sell path).
          const orderItem = await tx.orderItem.create({
            data: {
              orderId: order.id,
              productName: row.simType?.trim() || 'SIM',
              quantity: 1,
              unitPrice: amount,
              taxAmount: zero,
              total: amount,
              productSku: item.serialNumber,
            },
          })

          // 6. Flip the SIM to SOLD (org-level → sets sellingVenueId = store venue).
          //    Pass the STORE venueId as where-it-was-sold + the seller as staffId.
          //    `skipCustodyCheck`: a manual back-office sale bypasses the TPV custody precheck.
          //    These SIMs were sold outside the TPV (promoter without a terminal), so they're
          //    still SUPERVISOR_HELD/ADMIN_HELD and never PROMOTER_HELD — under ENFORCE mode the
          //    precheck would throw SIM_NOT_ACCEPTED and roll back the whole row. Step 1 (the SIM's
          //    lock, then no record of the ICCID sold) still blocks re-selling an already-sold SIM.
          const { item: vendido } = await serializedInventoryService.markAsSold(venue.id, item.serialNumber, orderItem.id, tx, {
            staffId: sellerStaffId,
            skipCustodyCheck: true,
            // Backdate the SIM's soldAt to the real sale day (not the upload day).
            soldAt,
          })
          if (opts.visto && vendido.id !== opts.visto.ficha) throw loVistoCambio()

          // 7. Payment (COMPLETED, pesos 1:1, no processor fees, net == amount).
          //    NOTE: `PaymentSource` has no DASHBOARD_MANUAL value (that lives on
          //    OrderSource, set on the Order above). Mirroring manualPayment.service,
          //    a dashboard-entered payment uses `OTHER` with the provenance carried
          //    in `externalSource` + `processorData.manualSerializedSale`.
          const payment = await tx.payment.create({
            data: {
              venueId: venue.id,
              orderId: order.id,
              amount,
              method,
              source: 'OTHER',
              externalSource: 'DASHBOARD_MANUAL',
              status: 'COMPLETED',
              processedById: actorStaffId,
              feePercentage: zero,
              feeAmount: zero,
              netAmount: amount,
              processorData: { manualSerializedSale: true },
              // Backdate to the real sale day so payment-dated reports agree with the sale.
              createdAt: soldAt,
            },
          })

          // 8. SaleVerification created directly COMPLETED (NOT createPendingSaleVerification,
          //    which hardcodes PENDING). Reviewer = the uploading actor, at soldAt.
          const normalizedIccid = item.serialNumber
          const numberSetAt = new Date()
          const verification = await tx.saleVerification.create({
            data: {
              venueId: venue.id,
              paymentId: payment.id,
              staffId: sellerStaffId,
              photos: [],
              scannedProducts: [],
              status: outcome,
              inventoryDeducted: false,
              isPortabilidad: isPortabilidadSale(row.saleType),
              serialNumbers: [normalizedIccid],
              // Backdate to the real sale day (row.saleDate). The org sales list + weekly/monthly
              // reports GROUP BY SaleVerification.createdAt, so leaving it at now() files a May
              // sale under July — the bug Isaac reported. Mirrors Order.createdAt above.
              createdAt: soldAt,
              reviewedById: actorStaffId,
              reviewedAt: soldAt,
              // Texto libre del operador. `rejectionReasons` se queda vacío a propósito:
              // ese catálogo describe fallas de DOCUMENTACIÓN (falta la foto de vinculación,
              // imágenes ilegibles…), no "no se pudo vincular la línea", y el propio flujo de
              // revisión tampoco exige motivos cuando el rechazo es final.
              reviewNotes: rejectionNote,
              // Número de la línea (sólo con el interruptor prendido). Fuente EXTERNAL_SALE: la terminal no lo pisa.
              ...(numbers.linkingNumber
                ? { linkingNumber: numbers.linkingNumber, linkingNumberSource: 'EXTERNAL_SALE' as const, linkingNumberSetAt: numberSetAt }
                : {}),
              ...(numbers.portedNumber
                ? { portedNumber: numbers.portedNumber, portedNumberSource: 'EXTERNAL_SALE' as const, portedNumberSetAt: numberSetAt }
                : {}),
            },
          })

          // 9. Return success + the audit payload. Audit itself runs OUTSIDE the tx
          //    (below) so an audit failure can't roll back the sale.
          const audit: ManualSaleAuditPayload = {
            serializedItemId: item.id,
            serialNumber: item.serialNumber,
            fromCustodyState: (item as { custodyState?: string | null }).custodyState ?? null,
            fromStaffId: (item as { assignedSupervisorId?: string | null }).assignedSupervisorId ?? null,
            sellerStaffId,
            storeName: row.storeName,
            amount: amount.toString(),
          }

          const estaVenta = {
            ok: true as const,
            orderId: order.id,
            verificationId: verification.id,
            venueId: venue.id,
            saleStatus: outcome,
            audit,
          }
          intentoQueEscribio = { ...estaVenta, orderItemId: orderItem.id }
          return estaVenta
        }),
      row.iccid,
    )

    if (!result.ok) return { ok: false, error: result.error }

    // Post-tx, fire-and-forget audit dual-write (never blocks/rolls back). Only
    // reached when the tx committed with a successful sale.
    // Acción distinta para la venta rechazada: es la anomalía que un owner audita
    // (un SIM que salió sin venta cobrable), y compartir acción con las aprobadas
    // la escondería entre cientos de filas normales.
    void logAction({
      action: result.saleStatus === 'REJECTED' ? 'MANUAL_SALE_REJECTED_CREATED' : 'MANUAL_SALE_CREATED',
      entity: 'Order',
      entityId: result.orderId,
      staffId: actorStaffId,
      venueId: result.venueId,
      data: {
        iccid: result.audit.serialNumber,
        sellerStaffId: result.audit.sellerStaffId,
        storeName: result.audit.storeName,
        amount: result.audit.amount,
        saleStatus: result.saleStatus,
      },
    })
    void writeCustodyEvent(result.audit, actorStaffId)

    return {
      ok: true,
      orderId: result.orderId,
      verificationId: result.verificationId,
      venueId: result.venueId,
      saleStatus: result.saleStatus,
    }
  } catch (err) {
    logger.error(`[MANUAL SALE] createOneManualSale failed for iccid=${row.iccid}: ${(err as Error).message}`)
    // Un error operativo ya viene escrito para el operador (p. ej. la tienda con las ventas apagadas): la fila dice POR QUÉ
    // no se creó. Lo inesperado se queda con el texto genérico, sin detalles internos (hz:0b19f986:D6).
    if (err instanceof AppError && err.isOperational && err.statusCode < 500) return { ok: false, error: err.message, code: err.code }
    if ((err as { code?: string })?.code === 'P2028') return { ok: false, error: SIN_CONFIRMAR_ERROR }
    return { ok: false, error: 'No se pudo registrar la venta' }
  }
}

/**
 * SerializedItemCustodyEvent (MARKED_SOLD) for the custody timeline — mirrors
 * temp-mark-sim-sold.ts. Fire-and-forget: swallows its own errors so a failed
 * audit write can never surface as a failed sale.
 */
async function writeCustodyEvent(audit: ManualSaleAuditPayload, actorStaffId: string): Promise<void> {
  try {
    await prisma.serializedItemCustodyEvent.create({
      data: {
        serializedItemId: audit.serializedItemId,
        serialNumber: audit.serialNumber,
        eventType: 'MARKED_SOLD',
        fromState: (audit.fromCustodyState as any) ?? null,
        toState: 'SOLD',
        fromStaffId: audit.fromStaffId,
        toStaffId: null,
        actorStaffId,
        payloadVersion: 1,
      },
    })
  } catch (err) {
    logger.error(`[MANUAL SALE] custody event write failed for serial=${audit.serialNumber}: ${(err as Error).message}`)
  }
}

type FichaDeLaSim = { id: string; status: string; orderItemId: string | null }

/**
 * La llave del candado de una SIM en una organización: el ICCID sin espacios y en mayúsculas, así la misma SIM tecleada en
 * minúsculas toma el mismo candado (`resolveIccid` la encuentra igual, sin distinguir mayúsculas).
 */
export function llaveDeLaSim(orgId: string, iccid: string): string {
  return `venta-externa-sim:${orgId}:${iccid.trim().toUpperCase()}`
}

/**
 * El candado de una SIM (`pg_advisory_xact_lock`, se suelta solo al terminar la transacción). No aparta filas: así lo que la
 * otra carga cree o venda mientras ésta espera (una ficha de sucursal nueva) lo ve la siguiente lectura (Codex r1, #2).
 */
async function apartarLaSim(tx: Prisma.TransactionClient, orgId: string, iccid: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeLaSim(orgId, iccid)}, 0))::text`
}

/**
 * TODAS las fichas de un ICCID dentro de la organización: la de organización y las de sus sucursales. Busca el ICCID tal
 * cual, en mayúsculas y en minúsculas (hay fichas viejas en minúsculas) por el índice de `serialNumber`, no con una
 * comparación que recorra toda la organización. Se lee con el candado de la SIM ya tomado.
 */
async function fichasDeLaSim(tx: Prisma.TransactionClient, orgId: string, iccid: string): Promise<FichaDeLaSim[]> {
  const tecleado = iccid.trim()
  const variantes = [...new Set([tecleado, tecleado.toUpperCase(), tecleado.toLowerCase()])]
  return tx.$queryRaw<FichaDeLaSim[]>`
    SELECT si."id", si."status"::text AS "status", si."orderItemId"
    FROM "SerializedItem" si
    WHERE si."serialNumber" IN (${Prisma.join(variantes)})
      AND (si."organizationId" = ${orgId} OR si."venueId" IN (SELECT v."id" FROM "Venue" v WHERE v."organizationId" = ${orgId}))
    ORDER BY si."id"`
}

/**
 * Bulk orchestrator for "Subir ventas fuera de TPV" — takes every parsed row
 * from the operator's sheet and either PREVIEWS (dry, read-only) or APPLIES
 * (writes, one sale per row) them. This is what the upload endpoint (Task 6)
 * and the dashboard upload UI call — `createOneManualSale` (above) handles
 * exactly one row; this function is the many-rows wrapper around it.
 *
 * Dedup happens FIRST, before either mode resolves/creates anything: rows are
 * deduplicated by NORMALIZED ICCID (trim + uppercase — matching how the
 * resolvers themselves compare, see `resolveIccid`'s `mode: 'insensitive'`
 * match). The first occurrence of a given ICCID is kept; every later
 * occurrence is short-circuited straight into `omitir` and never touches a
 * resolver or `createOneManualSale` — two rows racing for the same physical
 * SIM in the same upload would otherwise resolve identically and the second
 * would always fail anyway (once the first sells it), so surfacing it as an
 * upfront duplicate is a clearer signal to the operator than a generic
 * "ICCID ya vendido" from the second row.
 *
 * PREVIEW (`apply=false`): runs the resolvers directly, WITHOUT writing.
 * Resolvers are pure reads (`findFirst`/`findMany`), so they're called with
 * the base `prisma` client as their `tx` argument — no `$transaction` needed
 * for a dry run. A row's `resolveIccid` failure with `'ICCID ya vendido'`
 * lands in `omitir` (it's a legitimate reason to skip, not an input error);
 * any OTHER resolver error (bad ICCID, seller/venue/category not found)
 * lands in `error`. Every resolver must succeed for a row to land in
 * `crear`; preview does not create anything.
 *
 * APPLY (`apply=true`): calls `createOneManualSale` once per (deduped) row.
 * Each call opens and commits its OWN `$transaction` internally (Task 4) —
 * `bulkManualSales` never wraps the loop in a shared outer transaction, so
 * one row failing (e.g. the SIM got sold by a concurrent upload) can NEVER
 * roll back the rows that already committed successfully. Classification
 * mirrors preview: `{ok:true}` → `crear`, `{ok:false, error:'ICCID ya
 * vendido'}` → `omitir`, any other `{ok:false}` → `error`. `created` counts
 * the final `crear` length (only set in apply mode, per the brief).
 */
export interface RowResult {
  index: number
  iccid: string
  storeName: string
  motivo?: string
  /**
   * Resultado declarado de la fila. Viaja hasta la vista previa para que el operador
   * VEA cuáles va a subir como rechazadas antes de confirmar — una rechazada creada
   * por error queda como venta perdida y sólo se deshace a mano.
   */
  saleStatus?: ManualSaleOutcome
  /**
   * Sólo en la vista previa con el interruptor prendido, y sólo cuando es cierto: el número ya está en otra venta de la
   * organización (o en el histórico con otro ICCID) o en otra fila del mismo archivo que también se va a crear. Un
   * repetido no frena la fila: sólo avisa antes de confirmar.
   */
  linkingDuplicate?: boolean
  /** Con qué ventas de la organización choca (las 3 más recientes y el total): lo mismo que «Razón» en Ventas. */
  linkingDuplicateOf?: NumberMatchSummary
  /** Con qué otras filas del mismo archivo choca (su `index`, en orden). */
  linkingDuplicateRows?: number[]
  /** Ya no se manda: el portado puede repetirse (back-office, 26-nov). Queda en el tipo por los clientes que lo leen. */
  portedDuplicate?: boolean
}

export interface BulkManualSalesResult {
  crear: RowResult[]
  omitir: RowResult[]
  error: RowResult[]
  created?: number
}

const ICCID_ALREADY_SOLD_ERROR = 'ICCID ya vendido'
const DUPLICATE_ICCID_ERROR = 'ICCID duplicado en el archivo'

/** trim + uppercase — matches the `mode: 'insensitive'` comparison `resolveIccid` itself uses. */
function normalizeIccid(iccid: string): string {
  return iccid.trim().toUpperCase()
}

export async function bulkManualSales(
  orgId: string,
  actorStaffId: string,
  rows: unknown[],
  apply: boolean,
  opts: ManualSaleOptions,
): Promise<BulkManualSalesResult> {
  const crear: RowResult[] = []
  const omitir: RowResult[] = []
  const error: RowResult[] = []
  // Filas de «crear» con sus números ya normalizados, para marcar repetidos al final de la vista previa.
  const numbered: NumberedRow[] = []

  // 1. Dedup by normalized ICCID — keep the first occurrence, short-circuit
  //    every later one into `omitir` before any resolver/create runs.
  const seenIccids = new Set<string>()
  const dedupedRows: Array<{ index: number; row: ManualSaleRowInput }> = []

  rows.forEach((raw, index) => {
    // Una celda obligatoria vacía es error DE ESA FILA, nunca del archivo entero.
    const parsed = manualSaleRowSchema.safeParse(raw)
    if (!parsed.success) {
      const cell = (key: string) => {
        const value = (raw as Record<string, unknown> | null)?.[key]
        return typeof value === 'string' ? value : ''
      }
      const motivo = [...new Set(parsed.error.issues.map(issue => issue.message))].join('; ')
      error.push({ index, iccid: cell('iccid'), storeName: cell('storeName'), motivo })
      return
    }
    const row = parsed.data
    const normalized = normalizeIccid(row.iccid)
    if (seenIccids.has(normalized)) {
      omitir.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: DUPLICATE_ICCID_ERROR })
      return
    }
    seenIccids.add(normalized)
    dedupedRows.push({ index, row })
  })

  // 2. Classify each deduped row via the requested mode.
  for (const { index, row } of dedupedRows) {
    if (apply) {
      const result = await createOneManualSale(orgId, actorStaffId, row, opts)
      if (result.ok) {
        crear.push({ index, iccid: row.iccid, storeName: row.storeName, saleStatus: result.saleStatus })
      } else if (result.error === ICCID_ALREADY_SOLD_ERROR) {
        omitir.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: result.error })
      } else {
        error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: result.error })
      }
      continue
    }

    // Preview: run the resolvers directly, read-only, against the base
    // `prisma` client (no $transaction — nothing is written in preview).
    //
    // El estatus va primero: es puro, no cuesta un query, y un valor no reconocido
    // ("Pendiente", una falta de ortografía) debe verse como error de la fila sin
    // que el operador tenga que resolver antes el ICCID.
    const saleStatusResult = mapSaleStatus(row.saleStatus)
    if (isError(saleStatusResult)) {
      error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: saleStatusResult.error })
      continue
    }

    const iccidResult = await resolveIccid(orgId, row.iccid, prisma)
    if (isError(iccidResult)) {
      if (iccidResult.error === ICCID_ALREADY_SOLD_ERROR) {
        omitir.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: iccidResult.error })
      } else {
        error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: iccidResult.error })
      }
      continue
    }
    const { item } = iccidResult

    const venueResult = await resolveVenue(orgId, row.storeName, row.storeId, prisma)
    if (isError(venueResult)) {
      error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: venueResult.error })
      continue
    }

    const staffResult = await resolveStaffByCode(orgId, row.promoterCode, row.promoterName, prisma)
    if (isError(staffResult)) {
      error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: staffResult.error })
      continue
    }

    const categoryResult = await resolveCategory(orgId, row.simType, prisma, item.categoryId ?? undefined)
    if (isError(categoryResult)) {
      error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: categoryResult.error })
      continue
    }

    // Los números sólo cuentan para las filas que se van a crear (Ruling A8-3): una ya registrada sigue en «omitir»
    // aunque el archivo sea la plantilla vieja, sin las columnas.
    const numbers = resolveRowNumbers(row, opts.requireLinkingNumber)
    if (isError(numbers)) {
      error.push({ index, iccid: row.iccid, storeName: row.storeName, motivo: numbers.error })
      continue
    }

    const result: RowResult = { index, iccid: row.iccid, storeName: row.storeName, saleStatus: saleStatusResult.outcome }
    crear.push(result)
    if (opts.requireLinkingNumber) numbered.push({ result, iccid: item.serialNumber, ...numbers })
  }

  if (numbered.length) await markDuplicateNumbers(orgId, numbered)

  if (apply) {
    return { crear, omitir, error, created: crear.length }
  }
  return { crear, omitir, error }
}

/**
 * Marca los repetidos de la vista previa: contra la organización con UNA consulta para todo el archivo (las filas aún no
 * existen, así que `verificationId` va null y su ICCID descuenta su propio histórico), y contra las demás filas de
 * «crear» con un conteo en memoria. El mismo número en vinculación y portado de una fila cuenta una vez: no es repetido
 * consigo mismo. Sólo se marca la vinculación: el portado puede repetirse (back-office, 26-nov), aunque sigue contando contra
 * la vinculación de otra fila.
 */
async function markDuplicateNumbers(orgId: string, rows: NumberedRow[]): Promise<void> {
  const inOrg = await findDuplicatesForSales(
    orgId,
    rows.map(r => ({
      key: String(r.result.index),
      verificationId: null,
      iccid: r.iccid,
      linkingNumber: r.linkingNumber,
      portedNumber: r.portedNumber,
    })),
  )
  const rowsWith = new Map<string, number[]>()
  for (const r of rows) {
    for (const n of new Set([r.linkingNumber, r.portedNumber])) if (n) rowsWith.set(n, [...(rowsWith.get(n) ?? []), r.result.index])
  }
  for (const r of rows) {
    const found = inOrg.get(String(r.result.index))?.linking
    const others = r.linkingNumber ? (rowsWith.get(r.linkingNumber) ?? []).filter(i => i !== r.result.index) : []
    if (found || others.length) r.result.linkingDuplicate = true
    if (found) r.result.linkingDuplicateOf = found
    if (others.length) r.result.linkingDuplicateRows = others
  }
}
