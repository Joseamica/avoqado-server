import type { Request } from 'express'

import logger from '@/config/logger'
import { tienePermisoEnElVenue, tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { conPlazo } from '@/utils/conPlazo'
import { calificarSiYaSePago, captureReferral, quitarReferidoPendiente, VALIDATION_REASON_MESSAGE_ES } from './referralCapture.service'

/** Lo más que la venta, que ya existe, espera a su referido. */
const TOPE_DE_ESPERA_MS = 2_000

/**
 * hz:0dc01bdd:D17: el referido que viene DENTRO de la venta (`referralCode` en `with-items`, `mobile/orders`, `mobile/fast` y el cobro con
 * saldo, opcional). Vacío (`''`) = la cajera lo quitó y la misma venta llega otra vez: se anula el que siga pendiente.
 *
 * Se registra al crear la venta, o al recuperarla por su llave, y por eso ANTES de su pago. Con una segunda llamada de la terminal se
 * perdía sin red, en «Pagar después» y si la app se cerraba. Pide lo mismo que `POST /referrals/capture` (permiso y plan; el permiso
 * vale el de quien la sube o el de quien la vendió, porque una venta sin red la puede subir la siguiente persona) y nunca lanza: el
 * cliente ya tiene su descuento, así que un referido que no procede no puede tumbar la venta ni trabar la cola.
 *
 * Tampoco la detiene: si algo tiene ocupada la ficha de la clienta, a los 2 s la venta contesta y el registro termina solo. Si para
 * entonces ya se pagó, `captureReferral` lo califica (hz:f0195707:D1).
 */
export async function registrarReferidoDeLaVenta(req: Request<any>, orderId: string): Promise<void> {
  await conPlazo(registrar(req, orderId), TOPE_DE_ESPERA_MS).catch(() =>
    logger.warn('[referral] la venta contestó sin esperar a su referido: se sigue registrando', { venueId: req.params.venueId, orderId }),
  )
}

async function registrar(req: Request<any>, orderId: string): Promise<void> {
  const { referralCode, customerId, staffId } = req.body
  if (typeof referralCode !== 'string') return
  const codigo = referralCode.trim()
  const venueId: string = req.params.venueId
  try {
    if (codigo === '') return await quitarReferidoPendiente(venueId, orderId)
    if (codigo.length < 3 || codigo.length > 64 || typeof customerId !== 'string' || !customerId) return

    const permitido =
      (await tienePermisoEnVenue(req, 'referral:read')) ||
      (await tienePermisoEnElVenue({ authContext: { userId: staffId } } as Request, venueId, 'referral:read'))
    if (!permitido || !(await venueHasFeatureAccess(venueId, 'REFERRAL_PROGRAM'))) {
      logger.warn('[referral] la venta traía un referido y no se registró: falta el permiso o el plan', { venueId, orderId })
      return
    }
    await captureReferral({
      venueId,
      referralCode: codigo,
      newCustomerId: customerId,
      capturedByStaffVenueId: staffId,
      intendedOrderId: orderId,
    })
  } catch (error: any) {
    // Reintento con la misma llave: esta venta ya tiene su referido. Si se guardó y no se alcanzó a calificar, aquí termina.
    if (error?.code === 'P2002') return calificarSiYaSePago(venueId, orderId)
    if (error?.message in VALIDATION_REASON_MESSAGE_ES) {
      logger.warn('[referral] la venta traía un referido que no procede', { venueId, orderId, reason: error.message })
      return
    }
    logger.error('[referral] no se pudo registrar el referido de la venta', { venueId, orderId, error: error?.message })
  }
}
