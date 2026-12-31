/**
 * Live Demo Cleanup Service
 *
 * Automatically cleans up expired live demo sessions.
 * Deletes venues, staff, and all associated data for sessions that have:
 * 1. Expired (expiresAt < now)
 * 2. Been inactive for > 5 hours (lastActivityAt + 5 hours < now)
 */

import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { addHours } from 'date-fns'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError } from '@/errors/AppError'
import { deleteOrRetainStaffWithH1ProvenanceTx, isH1ProvenanceConstraint } from '@/services/superadmin/staffDeletion.service'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { demoConPagoAlPersonalError, historiaDeSede, LIVE_DEMO_CON_PAGO_AL_PERSONAL } from '@/services/dashboard/staffPay/participacion'
import { OPERACION_EN_CURSO, PresupuestoDeEspera, tomarCandado } from '@/utils/esperaDeCandados'

const INACTIVITY_THRESHOLD_HOURS = 5

/**
 * 🔴 Presupuesto de la transacción que borra un demo entero.
 *
 * Prisma le da 5 s a una transacción interactiva. No alcanzan: el borrado final del venue arrastra
 * en cascada ~193 modelos, varios sobre tablas de decenas de miles de filas y algunos con la
 * columna `venueId` SIN índice en producción, así que Postgres las recorre en secuencial. Agotado
 * el reloj, Prisma tumba la transacción con P2028 y el modelo que aparece en el error es
 * simplemente el enunciado que tocaba en ese instante — por eso en producción cambiaba en cada
 * pasada (`order`, `menu`, `webhookEvent`, `venueFeature`, `venue.delete`) y parecía cinco fallos
 * distintos en vez de uno.
 *
 * NO se parte en varias transacciones: el `FOR UPDATE` sobre el venue es lo único que impide que
 * una transición LIVE_DEMO → negocio real ocurra a media limpieza (hay prueba de integración de
 * esa carrera). Se sube el presupuesto y se deja acotado, para que un cuelgue siga fallando fuerte
 * en vez de retener el lock para siempre.
 *
 * Pago al personal (fase 3, B9 ronda 1): la espera del `FOR UPDATE` tiene su presupuesto (30 s de estos 60, compartido y
 * acotado por el reloj de la transacción): si otra operación retiene la fila del venue —un cierre que le escribe devengos,
 * un traslado—, la limpieza contesta 409 OPERACION_EN_CURSO, el bucle lo avisa con `warn` y sigue con las demás demos.
 */
export const DELETION_TIMEOUT_MS = 60_000

/** Espera por un lugar en el pool: en el minuto :00 este job compite con ~40 crones. */
const DELETION_MAX_WAIT_MS = 10_000

interface DisposableDemoSession {
  id: string
  venueId: string
  staffId: string
}

export function createDisposableDemoSessionDeletion(
  overrides: { prisma?: typeof prisma; afterVenueLock?: (venueId: string) => Promise<void> } = {},
) {
  const db = overrides.prisma ?? prisma
  return async (session: DisposableDemoSession): Promise<number> => {
    try {
      return await withDeadlockRetry(
        async tx => {
          // B9 ronda 1: el presupuesto de espera de la transacción, creado al entrar.
          const presupuesto = PresupuestoDeEspera.para(DELETION_TIMEOUT_MS)
          // WHY: Venue disposition, Staff provenance classification, and every
          // destructive write share one transaction. The row lock makes a
          // concurrent LIVE_DEMO -> real venue transition wait until cleanup has
          // atomically committed or rolled back.
          const venues = await tomarCandado(
            tx,
            () =>
              tx.$queryRaw<Array<{ id: string; name: string; status: string }>>(Prisma.sql`
        SELECT id, name, status FROM "Venue" WHERE id = ${session.venueId} FOR UPDATE
      `),
            { presupuesto },
          )
          const venue = venues[0]
          if (!venue || venue.status !== 'LIVE_DEMO') {
            throw new ConflictError('La sucursal ya no es un demo desechable', 'LIVE_DEMO_VENUE_NOT_DISPOSABLE')
          }
          await overrides.afterVenueLock?.(session.venueId)
          // Pago al personal (fase 3, B9): con la fila ya bloqueada y ANTES de borrar Staff o cualquier dato, en OTRA
          // sentencia (ve el devengo que confirmó quien esperábamos). Con historia, la demo se omite COMPLETA: la
          // transacción se revierte entera y el bucle de la limpieza lo avisa con `warn` y sigue con las demás.
          if (await historiaDeSede(tx, session.venueId)) throw demoConPagoAlPersonalError()
          let mermaBorrada = 0
          const result = await deleteOrRetainStaffWithH1ProvenanceTx(tx, session.staffId, async () => {
            // 🔴 La merma del demo haría del visitante «provenance H1» (autor del folio y su
            // auditoría con organizationId) y la limpieza revertiría en cada pasada. Con Venue y
            // Staff ya bloqueados se purga SÓLO la merma de este LIVE_DEMO, antes de clasificar;
            // cualquier otra historia protegida sigue rechazando, y el rechazo revierte la purga.
            mermaBorrada = await deleteDemoWasteTx(tx, session.venueId, session.staffId)
          })
          if (result.retainedForAudit) {
            throw new ConflictError(
              'El Staff del demo conserva provenance H1 y requiere revisión manual',
              'LIVE_DEMO_STAFF_HAS_H1_PROVENANCE',
            )
          }
          const filasBorradas = await deleteVenueDataTx(tx, session.venueId)
          // Venue deletion cascades the session, so this remains idempotent.
          const sesion = await tx.liveDemoSession.deleteMany({ where: { id: session.id } })
          return mermaBorrada + filasBorradas + sesion.count
        },
        { etiqueta: 'createDisposableDemoSessionDeletion', cliente: db, timeout: DELETION_TIMEOUT_MS, maxWait: DELETION_MAX_WAIT_MS },
      )
    } catch (error) {
      if (isH1ProvenanceConstraint(error) || (error as { code?: string }).code === 'STAFF_HAS_H1_PROVENANCE') {
        throw new ConflictError('El Staff del demo conserva provenance H1 y requiere revisión manual', 'LIVE_DEMO_STAFF_HAS_H1_PROVENANCE')
      }
      throw error
    }
  }
}

export const deleteDisposableDemoSession = createDisposableDemoSessionDeletion()

/**
 * Omisiones ESPERADAS de una demo, que no son fallos de la limpieza: van a `warn` (no disparan alertas) y la corrida sigue
 * con las demás. `true` si la omitió.
 * - Con historia de pago al personal (B9): se omite completa, en cada corrida.
 * - Con su fila retenida por otra operación más allá del presupuesto (B9 ronda 1): se reintenta en la siguiente corrida.
 */
function omitidaSinError(error: unknown, session: { sessionId: string; venue: { id: string; name: string } }): boolean {
  const code = (error as { code?: string } | null)?.code
  const motivo =
    code === LIVE_DEMO_CON_PAGO_AL_PERSONAL
      ? `⚠️ La demo ${session.venue.name} tiene historial de pago al personal: la limpieza la omite completa`
      : code === OPERACION_EN_CURSO.codigo
        ? `⚠️ La demo ${session.venue.name} está ocupada por otra operación: se reintenta en la siguiente corrida`
        : null
  if (!motivo) return false
  logger.warn(motivo, { sessionId: session.sessionId, venueId: session.venue.id, code })
  return true
}

/**
 * Borra la merma de un venue LIVE_DEMO: movimientos, auditoría de merma y folios (de la hoja a
 * la raíz). Sólo se llama dentro de la transacción de limpieza, con el Venue bloqueado y ya
 * comprobado LIVE_DEMO, y con el Staff del demo bloqueado.
 *
 * Los folios y sus movimientos se van todos: mueren igual con el venue en esta misma
 * transacción. La AUDITORÍA sólo la del visitante del demo: el ActivityLog no cuelga del venue
 * y sobrevive a su borrado, así que la de cualquier otra persona se conserva como hasta hoy.
 */
async function deleteDemoWasteTx(tx: TxConReintento, venueId: string, demoStaffId: string): Promise<number> {
  const movimientosDeInsumo = await tx.rawMaterialMovement.deleteMany({ where: { venueId, wasteReport: { venueId } } })
  const movimientosDeProducto = await tx.inventoryMovement.deleteMany({ where: { inventory: { venueId }, wasteReport: { venueId } } })
  const auditoria = await tx.activityLog.deleteMany({
    where: {
      venueId,
      actorStaffId: demoStaffId,
      entity: 'InventoryWasteReport',
      action: { in: ['INVENTORY_WASTE_LOGGED', 'INVENTORY_WASTE_VOIDED'] },
    },
  })
  const folios = await tx.inventoryWasteReport.deleteMany({ where: { venueId } })
  return movimientosDeInsumo.count + movimientosDeProducto.count + auditoria.count + folios.count
}

/**
 * Cleans up expired and inactive live demo sessions
 * Should be run periodically (e.g., every hour via cron)
 *
 * @returns Number of sessions cleaned up
 */
export async function cleanupExpiredLiveDemos(): Promise<number> {
  try {
    logger.info('🧹 Starting live demo cleanup...')

    const now = new Date()
    const inactivityThreshold = addHours(now, -INACTIVITY_THRESHOLD_HOURS)

    // Find expired or inactive sessions.
    // La lectura de entrada va con `retry`: en el minuto :00 se alinean ~40 crones y la ráfaga de
    // conexiones nuevas agota el `connect_timeout` de Prisma (P1001). Es una lectura pura, así que
    // repetirla no tiene efectos — regla `.claude/rules/cron-jobs.md`.
    const expiredSessions = await retry(
      () =>
        prisma.liveDemoSession.findMany({
          where: {
            OR: [
              {
                // Session has expired
                expiresAt: {
                  lt: now,
                },
              },
              {
                // Session has been inactive for too long
                lastActivityAt: {
                  lt: inactivityThreshold,
                },
              },
            ],
          },
          include: {
            venue: true,
            staff: true,
          },
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'live-demo-cleanup.findExpiredSessions' },
    )

    if (expiredSessions.length === 0) {
      logger.info('✅ No expired live demo sessions found')
      return 0
    }

    logger.info(`🗑️ Found ${expiredSessions.length} expired live demo sessions to clean up`)

    let cleanedCount = 0
    let filasBorradas = 0

    for (const session of expiredSessions) {
      try {
        // Delete venue and staff data manually to avoid foreign key constraint errors
        logger.info(`🗑️ Cleaning up venue: ${session.venue.name} (${session.venue.id})`)

        // La baja del Staff bloquea Venue y Staff y conserva el rechazo ante historia H1 ajena a
        // la merma de este demo; cualquier rechazo revierte la purga y no borra nada del venue.
        filasBorradas += await deleteDisposableDemoSession(session)

        logger.info(`✅ Cleaned up live demo session ${session.sessionId} (venue: ${session.venue.name}, staff: ${session.staff.email})`)

        cleanedCount++
      } catch (error) {
        if (omitidaSinError(error, session)) continue
        logger.error(`❌ Error cleaning up session ${session.sessionId}:`, error)
        // Continue with other sessions even if one fails
      }
    }

    logger.info(`✅ Live demo cleanup complete. Cleaned ${cleanedCount} sessions, ${filasBorradas} filas borradas.`)

    return cleanedCount
  } catch (error) {
    logger.error('❌ Error in cleanupExpiredLiveDemos:', error)
    throw error
  }
}

/**
 * Cleans up ALL live demo sessions (for testing/development)
 * WARNING: This will delete all live demo venues and sessions
 *
 * @returns Number of sessions cleaned up
 */
export async function cleanupAllLiveDemos(): Promise<number> {
  try {
    logger.warn('⚠️ Cleaning up ALL live demo sessions (including active ones)...')

    const allSessions = await prisma.liveDemoSession.findMany({
      include: {
        venue: true,
        staff: true,
      },
    })

    if (allSessions.length === 0) {
      logger.info('✅ No live demo sessions found')
      return 0
    }

    logger.info(`🗑️ Found ${allSessions.length} live demo sessions to clean up`)

    let cleanedCount = 0
    let filasBorradas = 0

    for (const session of allSessions) {
      try {
        // Delete venue and staff data manually to avoid foreign key constraint errors
        logger.info(`🗑️ Cleaning up venue: ${session.venue.name} (${session.venue.id})`)

        filasBorradas += await deleteDisposableDemoSession(session)

        logger.info(`✅ Cleaned up session ${session.sessionId}`)
        cleanedCount++
      } catch (error) {
        if (omitidaSinError(error, session)) continue
        logger.error(`❌ Error cleaning up session ${session.sessionId}:`, error)
      }
    }

    logger.info(`✅ Cleanup complete. Cleaned ${cleanedCount} sessions, ${filasBorradas} filas borradas.`)

    return cleanedCount
  } catch (error) {
    logger.error('❌ Error in cleanupAllLiveDemos:', error)
    throw error
  }
}

/**
 * Get statistics about live demo sessions
 *
 * @returns Live demo statistics
 */
export async function getLiveDemoStats(): Promise<{
  total: number
  active: number
  expired: number
  inactive: number
}> {
  const now = new Date()
  const inactivityThreshold = addHours(now, -INACTIVITY_THRESHOLD_HOURS)

  const total = await prisma.liveDemoSession.count()

  const active = await prisma.liveDemoSession.count({
    where: {
      expiresAt: { gte: now },
      lastActivityAt: { gte: inactivityThreshold },
    },
  })

  const expired = await prisma.liveDemoSession.count({
    where: {
      expiresAt: { lt: now },
    },
  })

  const inactive = await prisma.liveDemoSession.count({
    where: {
      lastActivityAt: { lt: inactivityThreshold },
      expiresAt: { gte: now }, // Not yet expired, just inactive
    },
  })

  return {
    total,
    active,
    expired,
    inactive,
  }
}

/**
 * Deletes all venue-related data in the correct order to avoid foreign key constraints
 *
 * @param venueId - Venue ID to delete data for
 */
// Exportada para el reinicio nocturno de los negocios demo (`services/demo/negociosDemo.service.ts`): la misma guardia
// LIVE_DEMO protege los dos caminos.
export async function deleteVenueDataTx(tx: TxConReintento, venueId: string): Promise<number> {
  // 🔒 HARD GUARD — this function ERASES a venue and everything in it.
  // It must be physically impossible to point it at a real business: if a
  // LiveDemoSession row ever references a non-LIVE_DEMO venue (bug, manual
  // data edit, tampering), we refuse loudly instead of destroying it.
  const venue = await tx.venue.findUnique({
    where: { id: venueId },
    select: { status: true, name: true },
  })
  if (!venue) {
    logger.warn(`🗑️ deleteVenueData: venue ${venueId} no longer exists — nothing to delete`)
    return 0
  }
  if (venue.status !== 'LIVE_DEMO') {
    logger.error(
      `🚨 deleteVenueData REFUSED: venue ${venueId} ("${venue.name}") has status ${venue.status}, not LIVE_DEMO. ` +
        `A live-demo session is pointing at a REAL venue — investigate immediately.`,
    )
    throw new Error(`Refusing to delete non-LIVE_DEMO venue ${venueId} (status: ${venue.status})`)
  }

  logger.info(`🗑️ Deleting all data for venue ${venueId}...`)

  // Cuántas filas se llevó la limpieza. Un «Cleaned 1 sessions» no dice si borró 3 filas o 3 000,
  // y esa cifra es justo la que faltaba al investigar por qué la transacción agotaba su reloj.
  let filasBorradas = 0
  const borrar = async (borrado: Promise<{ count: number }>): Promise<void> => {
    filasBorradas += (await borrado).count
  }

  // Delete in correct order (most dependent first)
  // 0. IVA por producto (plan 3): el sello de un renglón y el manifiesto de la global referencian OrderItem, Order y Cfdi
  // con RESTRICT, y el Cfdi al venue con RESTRICT. Ninguno cae en cascada con el venue, así que la guardia del DMMF no los
  // ve: una demo con una venta facturada revertía entera con P2003 (D2 del 7a). Sólo filas con LAS DOS puntas en esta
  // demo; una que cruce a otro venue sigue bloqueando y la limpieza falla cerrada en vez de dessellar ventas ajenas.
  await borrar(tx.orderItemSelloIva.deleteMany({ where: { orderItem: { order: { venueId } }, cfdi: { venueId } } }))
  await borrar(tx.cfdiGlobalOrden.deleteMany({ where: { order: { venueId }, cfdi: { venueId } } }))
  await borrar(tx.cfdi.deleteMany({ where: { venueId } }))

  // El crédito restringe el borrado de sus cobros; primero se borra el cambio del mismo demo.
  await borrar(tx.exchangeCreditLink.deleteMany({ where: { venueId } }))
  await borrar(tx.exchange.deleteMany({ where: { venueId } }))

  // 0b. Vales por área (Caja externa): la familia referencia la orden, el área y el aparato con RESTRICT y nada de eso cae
  // en cascada con el venue, así que una demo con un vale emitido revertía el reinicio entero (Codex r6/r7 de los negocios
  // demo). De la hoja a la raíz; lo demás de la familia cascadea desde el vale.
  await borrar(tx.areaTicketPaymentAttempt.deleteMany({ where: { order: { venueId } } }))
  await borrar(tx.areaTicketFulfillment.deleteMany({ where: { areaTicket: { venueId } } }))
  await borrar(tx.areaTicket.deleteMany({ where: { venueId } })) // cascada → reservas, liquidaciones externas, renglones
  await borrar(tx.areaTicketCheckoutSession.deleteMany({ where: { venueId } }))

  // Reembolsos a la tarjeta: la reversa → su fila → el cobro de la liga (hz:866db0a4:D5) o el cargo del pedido, los dos con RESTRICT.
  // Ninguna tiene relación con el venue: el cascade nunca las alcanza.
  await borrar(tx.onlineOrderCardRefundReversal.deleteMany({ where: { venueId } }))
  await borrar(tx.onlineOrderCardRefund.deleteMany({ where: { venueId } }))

  // 1. Order items and payments
  await borrar(tx.orderItem.deleteMany({ where: { order: { venueId } } }))
  await borrar(tx.payment.deleteMany({ where: { order: { venueId } } }))
  await borrar(tx.order.deleteMany({ where: { venueId } }))

  // 1b. Tarjetas de regalo (enmienda E2 del plan 1a): la libreta es SÓLO de inserción (trigger) y el sobre apunta al venue con
  // RESTRICT, así que el cascade del venue no los alcanza. Borrar un negocio demo ENTERO es la única excepción: esta
  // transacción lo declara con `SET LOCAL` (muere con ella) y el trigger deja pasar el DELETE (nunca un UPDATE). Primero la
  // libreta, luego los sobres; sus renglones de venta ya se fueron en el paso 1.
  await tx.$executeRaw`SET LOCAL avoqado.borrado_de_negocio = 'on'`
  await borrar(tx.giftCardActivity.deleteMany({ where: { venueId } }))
  await borrar(tx.giftCard.deleteMany({ where: { venueId } }))

  // 2. Reviews
  await borrar(tx.review.deleteMany({ where: { venueId } }))

  // 3. Products and modifiers
  await borrar(tx.productModifierGroup.deleteMany({ where: { product: { venueId } } }))
  await borrar(tx.modifier.deleteMany({ where: { group: { venueId } } }))
  await borrar(tx.modifierGroup.deleteMany({ where: { venueId } }))

  // 4. Recipes and inventory
  await borrar(tx.recipe.deleteMany({ where: { product: { venueId } } }))
  await borrar(tx.rawMaterialMovement.deleteMany({ where: { rawMaterial: { venueId } } }))
  // Merma: el folio cae en cascada con su insumo o producto, y sus movimientos lo referencian con
  // un FK diferido al COMMIT, así que en Postgres el orden ya no importa. Se borran explícitos (de
  // la hoja a la raíz) porque la guardia del DMMF en su prueba trata NoAction como bloqueante.
  await borrar(tx.inventoryMovement.deleteMany({ where: { wasteReport: { venueId } } }))
  await borrar(tx.inventoryWasteReport.deleteMany({ where: { venueId } }))
  // Órdenes de compra (cascada → PurchaseOrderItem) ANTES que los insumos: el renglón referencia el insumo con RESTRICT.
  await borrar(tx.purchaseOrderDispatch.deleteMany({ where: { purchaseOrder: { venueId } } }))
  await borrar(tx.purchaseOrder.deleteMany({ where: { venueId } }))
  await borrar(tx.rawMaterial.deleteMany({ where: { venueId } }))
  await borrar(tx.inventory.deleteMany({ where: { venueId } }))

  // 4.5 TODO lo que apunta a un producto y BLOQUEA su borrado.
  //
  // 🔴 Siete claves foráneas con RESTRICT / NO ACTION cuelgan de `Product`, y basta UNA para
  // tumbar la transacción entera — con ella, la limpieza de demos no borraba NADA. El job
  // llevaba días fallando cada hora con `CreditPackItem_productId_fkey` y las sesiones
  // caducadas se acumulaban en silencio («Cleaned 0 sessions» en cada pasada).
  //
  // 🔑 Se enumeraron las SIETE contra la base antes de tocar nada. Arreglar sólo la que salía
  // en el error habría movido el fallo a la siguiente, y el job habría seguido sin limpiar.
  // Donde el schema ya CASCADEA (CreditPack→Item, Promotion→Grupo→Opción, PurchaseOrder→Item)
  // se borra sólo el padre; lo demás va explícito, de la hoja a la raíz.

  // Créditos. `CreditTransaction` referencia el saldo y la compra, así que abre la fila.
  await borrar(tx.creditTransaction.deleteMany({ where: { venueId } }))
  await borrar(
    tx.creditItemBalance.deleteMany({
      // Por las DOS vías: el saldo puede alcanzarse por su producto o por su paquete, y usar
      // una sola dejaría filas que vuelven a bloquear.
      where: { OR: [{ product: { venueId } }, { creditPackItem: { creditPack: { venueId } } }] },
    }),
  )
  await borrar(tx.creditPackPurchase.deleteMany({ where: { venueId } }))
  await borrar(tx.creditPack.deleteMany({ where: { venueId } })) // cascada → CreditPackItem

  // Promociones. Borrar la promoción arrastra sus grupos y opciones por cascada; lo que la
  // bloquea a ella es `OrderPromotion`, que ya cayó con las órdenes del paso 1.
  await borrar(tx.orderPromotion.deleteMany({ where: { promotion: { venueId } } }))
  await borrar(tx.promotion.deleteMany({ where: { venueId } }))

  // Upsell: la REGLA cascadea desde su producto sugerido, así que muere en el paso 5 — pero la
  // aceptación la referencia con RESTRICT y no cuelga del producto. Va antes que los productos.
  await borrar(tx.upsellAcceptance.deleteMany({ where: { rule: { venueId } } }))

  // Catálogo central: de la hoja a la raíz, porque las líneas apuntan al binding.
  await borrar(tx.catalogPublicationFieldDecision.deleteMany({ where: { line: { venueId } } }))
  await borrar(tx.catalogPublicationLine.deleteMany({ where: { venueId } }))
  await borrar(tx.catalogVenueOverride.deleteMany({ where: { venueId } }))
  await borrar(tx.catalogVenueBinding.deleteMany({ where: { venueId } }))
  await borrar(tx.catalogBindingLine.deleteMany({ where: { venueId } }))

  // 5. Products
  await borrar(tx.product.deleteMany({ where: { venueId } }))
  await borrar(tx.productGroup.deleteMany({ where: { venueId } }))

  // 6. Menu categories and menus
  await borrar(tx.menuCategoryAssignment.deleteMany({ where: { menu: { venueId } } }))
  await borrar(tx.menuCategory.deleteMany({ where: { venueId } }))
  await borrar(tx.menu.deleteMany({ where: { venueId } }))

  // 7. Tables and areas
  await borrar(tx.table.deleteMany({ where: { venueId } }))
  await borrar(tx.area.deleteMany({ where: { venueId } }))

  // 8. Shifts and staff assignments
  await borrar(tx.shift.deleteMany({ where: { venueId } }))
  await borrar(tx.staffVenue.deleteMany({ where: { venueId } }))
  // Puestos de RH (fase 1a): la asignación referencia su puesto con RESTRICT y los dos mueren con el cascade del venue, en
  // el orden que elija Postgres. Se borran las asignaciones primero, en UNA sentencia (la cadena de versiones
  // `supersedesId` se revisa al final de la sentencia). Las del Staff de la sesión ya se fueron con su borrado definitivo.
  await borrar(tx.staffAssignment.deleteMany({ where: { venueId } })) // → StaffPosition

  // 9. Payment config + the merchant accounts it points to.
  // MerchantAccount has NO venueId and its FK from VenuePaymentConfig is
  // onDelete: Restrict (schema.prisma) — it does NOT cascade. The Stripe/Blumon
  // demo accounts seedDemoVenue created just for this venue would otherwise
  // orphan forever in the global MerchantAccount table (found accumulating in
  // prod's superadmin "Cuentas de Comercio" screen, 2026-07-06).
  const paymentConfig = await tx.venuePaymentConfig.findUnique({ where: { venueId } })
  await borrar(tx.venuePaymentConfig.deleteMany({ where: { venueId } }))
  if (paymentConfig) {
    const merchantAccountIds = [paymentConfig.primaryAccountId, paymentConfig.secondaryAccountId, paymentConfig.tertiaryAccountId].filter(
      (id): id is string => Boolean(id),
    )
    if (merchantAccountIds.length > 0) {
      await borrar(tx.merchantAccount.deleteMany({ where: { id: { in: merchantAccountIds } } }))
    }
  }

  // 10. Features. Los ajustes del negocio (`VenueSettings`) se borran DESPUÉS de las terminales (paso 11.7): ver allí.
  await borrar(tx.venueFeature.deleteMany({ where: { venueId } }))

  // 11. Webhook events
  await borrar(tx.webhookEvent.deleteMany({ where: { venueId } }))

  // 11.5 🔴 Lo que BLOQUEA el borrado del VENUE — la MISMA familia que el paso 4.5, un nivel
  // más arriba, y lo que tumbó la limpieza en producción el 2026-09-05 con
  // `ConsentEvent_noticeVersionId_fkey`.
  //
  // Que el schema CASCADEE una tabla desde `Venue` no basta: si un hijo RESTRICT apunta a otra
  // tabla que TAMBIÉN muere en ese cascade, Postgres no garantiza en qué orden recorre las dos
  // ramas hermanas, así que puede intentar quitar el padre primero y reventar la transacción
  // entera. Aquí se cortan esas parejas antes de llegar al `venue.delete`.
  //
  // 🔑 Están enumeradas contra el DMMF, no adivinadas: hay una prueba
  // (`liveDemoCleanup.service.test.ts`) que recorre el grafo de Prisma y falla si alguien agrega
  // una relación así — es el tercer defecto idéntico en tres meses, y siempre se descubrió por el
  // cron fallando cada hora en producción.
  await borrar(tx.consentEvent.deleteMany({ where: { venueId } })) // → PrivacyNoticeVersion
  await borrar(tx.onlineOrderCharge.deleteMany({ where: { venueId } })) // → EcommerceMerchant
  await borrar(tx.paymentLink.deleteMany({ where: { venueId } })) // → EcommerceMerchant
  await borrar(tx.serializedItem.deleteMany({ where: { venueId } })) // → ItemCategory
  await borrar(tx.referralRewardGrant.deleteMany({ where: { venueId } })) // → ReferralTierReward
  // Comisiones, de la hoja a la raíz: el ajuste referencia el cálculo y el resumen; el cálculo
  // referencia su configuración y el pago su resumen.
  await borrar(tx.commissionClawback.deleteMany({ where: { OR: [{ calculation: { venueId } }, { summary: { venueId } }] } }))
  await borrar(tx.commissionPayout.deleteMany({ where: { venueId } })) // → CommissionSummary
  await borrar(tx.commissionCalculation.deleteMany({ where: { venueId } })) // → CommissionConfig
  await borrar(tx.workOrder.deleteMany({ where: { venueId } })) // → Customer; sus piezas → WorkOrderStage

  // 11.6 🔴 Lo que referencia al VENUE directo con RESTRICT y un negocio demo SÍ alcanza (Codex r7 de los negocios demo).
  // La guardia de arriba sólo miraba parejas que mueren con el cascade; éstas no mueren con él y frenaban el borrado del
  // venue: la caja del POS, el aparato que la app registra al entrar, la cocina, las cotizaciones, las opciones y los
  // traspasos. La prueba exige ahora cada una (o su razón de por qué un demo no la alcanza).
  await borrar(tx.cashDrawerSession.deleteMany({ where: { venueId } }))
  await borrar(tx.kdsOrder.deleteMany({ where: { venueId } }))
  await borrar(tx.estimate.deleteMany({ where: { venueId } }))
  await borrar(tx.productOption.deleteMany({ where: { venueId } }))
  await borrar(tx.inventoryTransfer.deleteMany({ where: { venueId } }))
  await borrar(tx.posCommand.deleteMany({ where: { venueId } }))
  // Planes libres (ola r8, G): el apunte de cobro al vencer de un plan apunta al venue con RESTRICT y nada lo referencia con llave.
  await borrar(tx.cobroAlVencer.deleteMany({ where: { venueId } }))
  // 🔴 Las terminales, por id (tarjeta na86c206): el borrado las toma en el orden en que Postgres las encuentra, y guardar
  // los ajustes de terminal las toma ordenadas por id. Con dos terminales cada uno podía quedarse con una y esperar la otra.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Terminal" WHERE "venueId" = ${venueId} ORDER BY id FOR UPDATE`)
  await borrar(tx.terminal.deleteMany({ where: { venueId } }))
  // Varias cajas (hz:de3ca3e4:D1): la caja extra apunta al venue con RESTRICT y la referencian (también con RESTRICT) las
  // terminales, sesiones, turnos y pagos de arriba. Se va después de ellos y antes del venue.
  await borrar(tx.cashRegister.deleteMany({ where: { venueId } }))

  // 11.7 🔴 Los ajustes del negocio, DESPUÉS de las terminales (tarjeta na86c206, 18-nov-2026). Guardar los ajustes de
  // terminal del negocio (`updateVenueTpvSettings`, y el carril de la terminal PAX) toma las terminales y después
  // `VenueSettings`; antes aquí se borraba `VenueSettings` en el paso 10 y las terminales al final, al revés, y si coincidían
  // en la misma demo Postgres mataba a una con `deadlock detected` (el guardado no reintenta: 500). Con el mismo orden
  // terminal → ajustes, uno espera al otro. Prueba: `tests/integration/cleanup/liveDemoCleanupTrabaAjustes.integration.test.ts`.
  await borrar(tx.venueSettings.deleteMany({ where: { venueId } }))

  // 12. Finally, delete the venue
  await tx.venue.delete({ where: { id: venueId } })
  filasBorradas += 1

  logger.info(`✅ Successfully deleted all data for venue ${venueId} — ${filasBorradas} filas`)
  return filasBorradas
}
