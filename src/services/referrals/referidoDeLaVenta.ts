import type { Request } from 'express'

import logger from '@/config/logger'
import { tienePermisoEnElVenue, tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { conPlazo } from '@/utils/conPlazo'
import prisma from '@/utils/prismaClient'
import { calificarSiYaSePago, captureReferral, quitarReferidoPendiente, VALIDATION_REASON_MESSAGE_ES } from './referralCapture.service'

/** Lo más que la venta, que ya existe, espera a su referido. */
const TOPE_DE_ESPERA_MS = 2_000

/** Si la base falla justo al registrarlo: la venta ya contestó y nadie más lo repetiría (hz:f0195707:D2, Codex r3 #4). */
const REINTENTOS_MS = [2_000, 15_000, 60_000]

/**
 * hz:0dc01bdd:D17: el referido que viene DENTRO de la venta (`referralCode` en `with-items`, `mobile/orders` y el cobro con saldo,
 * opcional). Vacío (`''`) = la cajera lo quitó y la misma venta llega otra vez: se anula el que siga pendiente.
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

async function registrar(req: Request<any>, orderId: string, intento = 0): Promise<void> {
  const { referralCode, customerId, staffId } = req.body
  if (typeof referralCode !== 'string') return
  const venueId: string = req.params.venueId
  try {
    if (referralCode.trim() === '') return await quitarReferidoPendiente(venueId, orderId, customerId)
    const codigo = codigoDeReferido(referralCode)
    if (!codigo || typeof customerId !== 'string' || !customerId) return
    // Un reintento no pisa lo que la caja haya mandado después: sólo entra si la venta sigue sin ninguno.
    if (intento > 0 && (await prisma.referral.count({ where: { venueId, qualifyingOrderId: orderId } })) > 0) return
    await guardarReferido({ venueId, orderId, codigo, customerId, staffId }, async () => {
      return (await tienePermisoEnVenue(req, 'referral:read')) || (await puedeReferir(venueId, staffId))
    })
  } catch (error: any) {
    const espera = REINTENTOS_MS[intento]
    logger.error('[referral] no se pudo registrar el referido de la venta', { venueId, orderId, intento, espera, error: error?.message })
    if (espera) setTimeout(() => void registrar(req, orderId, intento + 1), espera).unref()
  }
}

/** El código que viaja con una venta o con su cobro, limpio. `null` = no trae uno que se pueda buscar. */
export function codigoDeReferido(raw: unknown): string | null {
  const codigo = typeof raw === 'string' ? raw.trim() : ''
  return codigo.length >= 3 && codigo.length <= 64 ? codigo : null
}

/**
 * El referido de un cobro SIN orden previa: viaja en el efecto durable `REFERRAL` de ese pago. `clienta`: para quien se validó. `quien`:
 * quien lo subió y quien vendió.
 */
export type ReferidoDelCobro = { codigo: string; clienta: string; quien: Array<string | null> }

/**
 * hz:f0195707:D2 (Codex r2 #2, #4 y #7): un puro importe no crea orden antes de cobrarse, ni en efectivo ni con tarjeta en la terminal;
 * su código viaja en el cobro. Se registra al confirmar el pago y lo repite su efecto durable si algo falla: por eso aquí sí LANZA.
 */
export async function registrarReferidoDelCobro(venueId: string, orderId: string, referido: ReferidoDelCobro): Promise<void> {
  const staffId = referido.quien.filter(Boolean).at(-1) ?? undefined
  await guardarReferido({ venueId, orderId, codigo: referido.codigo, customerId: referido.clienta, staffId }, async () => {
    for (const persona of referido.quien) if (await puedeReferir(venueId, persona)) return true
    return false
  })
}

const puedeReferir = async (venueId: string, staffId: string | null | undefined): Promise<boolean> =>
  !!staffId && tienePermisoEnElVenue({ authContext: { userId: staffId } } as Request, venueId, 'referral:read')

async function guardarReferido(
  venta: { venueId: string; orderId: string; codigo: string; customerId: string; staffId?: string },
  permitido: () => Promise<boolean>,
): Promise<void> {
  const { venueId, orderId } = venta
  if (!(await permitido()) || !(await venueHasFeatureAccess(venueId, 'REFERRAL_PROGRAM'))) {
    logger.warn('[referral] la venta traía un referido y no se registró: falta el permiso o el plan', { venueId, orderId })
    return
  }
  try {
    await captureReferral({
      venueId,
      referralCode: venta.codigo,
      newCustomerId: venta.customerId,
      capturedByStaffVenueId: venta.staffId as string,
      intendedOrderId: orderId,
    })
  } catch (error: any) {
    // Reintento con la misma llave: esta venta ya tiene su referido. Si se guardó y no se alcanzó a calificar, aquí termina.
    if (error?.code === 'P2002') return calificarSiYaSePago(venueId, orderId)
    if (!(error?.message in VALIDATION_REASON_MESSAGE_ES)) throw error
    logger.warn('[referral] la venta traía un referido que no procede', { venueId, orderId, reason: error.message })
  }
}
