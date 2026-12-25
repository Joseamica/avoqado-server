/**
 * hz:0e9fdf20:D1 · Lo que haría cada operación del anticipo si se confirmara AHORA (la vista previa del MCP). No copia sus reglas: corre la
 * misma transacción y la deshace siempre, así que nunca ofrece algo que la operación va a negar. Lo que sale de la base (Stripe, WhatsApp,
 * avisos, bitácora) va después del commit y aquí no pasa. `quitar` y `reenviar` no se ensayan: sólo se corren sus revisiones.
 */
import logger from '@/config/logger'
import { canVenueChargeOnline } from '@/services/payments/ecommerceCapability'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { cobradoEnTx, devolverEnTx, pedirEnTx, quedarseEnTx } from './anticipoDelPersonal.service'
import { ensayarQueNoLeCobranEnTx, type CheckInCommand } from './checkIn.service'
import type { UndoNoShowPlan } from './undoNoShow.service'

/** Señal interna: lleva lo que hizo el ensayo y deshace su transacción. */
class SeDeshace<T> extends Error {
  constructor(readonly visto: T) {
    super('vista previa del anticipo')
  }
}

async function sinGuardar<T>(
  { venueId, reservationId }: { venueId: string; reservationId: string },
  cuerpo: (tx: TxConReintento) => Promise<T>,
): Promise<T> {
  try {
    return await withDeadlockRetry<never>(
      async tx => {
        throw new SeDeshace(await cuerpo(tx))
      },
      { etiqueta: 'vistaPreviaDelAnticipo', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    if (!(error instanceof SeDeshace)) throw error
    // Adentro ya salió «[CHECK_IN] … → CHECKED_IN»: quien lea el log necesita saber que esa llegada no quedó.
    logger.info('[ANTICIPO] Vista previa: se revisó y se deshizo, no quedó nada guardado', { venueId, reservationId })
    return error.visto as T
  }
}

/** Lo que revertiría la corrección de su «No asistió», si su llegada la corrige. */
async function loQueCorrige(tx: TxConReintento, id?: string): Promise<UndoNoShowPlan | null> {
  if (!id) return null
  const { plan } = await tx.reservationNoShowCorrection.findUniqueOrThrow({ where: { id }, select: { plan: true } })
  return plan as unknown as UndoNoShowPlan
}

export async function vistaPreviaDePedir(a: Parameters<typeof pedirEnTx>[1]) {
  const cobraEnLinea = await canVenueChargeOnline(a.venueId)
  await sinGuardar(a, tx => pedirEnTx(tx, a, cobraEnLinea))
}

export const vistaPreviaDeDevolver = (a: Parameters<typeof devolverEnTx>[1]) =>
  sinGuardar(a, async tx => {
    const { hizo, cuenta, correctionId } = await devolverEnTx(tx, a)
    return { hizo, cuentaQueSeCancela: cuenta?.orderNumber ?? null, corrige: await loQueCorrige(tx, correctionId) }
  })

export const vistaPreviaDeQuedarse = (a: Parameters<typeof quedarseEnTx>[1]) => sinGuardar(a, tx => quedarseEnTx(tx, a))

export const vistaPreviaDeCobrado = (a: Parameters<typeof cobradoEnTx>[1]) =>
  sinGuardar(a, async tx => ({ corrige: await loQueCorrige(tx, (await cobradoEnTx(tx, a)).correctionId) }))

export const vistaPreviaDeNoCobrado = (cmd: CheckInCommand) =>
  sinGuardar(cmd, async tx => ({ corrige: await loQueCorrige(tx, (await ensayarQueNoLeCobranEnTx(tx, cmd)).correctionId) }))
