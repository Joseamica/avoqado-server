/**
 * Tarjetas de regalo — lo que el POS y el dashboard comparten: los ajustes (con el estado de VENTA, para que el botón diga
 * por qué está apagado) y cancelar la venta de una tarjeta (B2). Delgado: el esquema ya validó; aquí se llama al servicio
 * y se responde `{ success, data }`. La bitácora de cancelar y liberar la escribe B2 (`GIFT_CARD_SALE_CANCEL_STARTED` /
 * `…_RELEASED`): no se repite aquí.
 */
import type { Request, Response } from 'express'
import logger from '@/config/logger'
import { autorizacionDelRequest } from '@/middlewares/conAutorizacionAtada.middleware'
import { getGiftCardSettings, updateGiftCardSettings } from '@/services/giftCards/giftCardSettings.service'
import { iniciarCancelacionDeVenta, liberarCancelacionDeVenta } from '@/services/giftCards/giftCardCancel.service'
import {
  CAPACIDADES_DEL_POS,
  estadoDeVentaDeTarjetas,
  estadoParaPrender,
  negocioHaActivadoTarjetas,
} from '@/services/giftCards/giftCardSurface.service'
import { origenDe, staffDe } from '@/utils/giftCardRequest'

/** Es un campo de más: si su consulta falla, abrir la hoja sigue funcionando para quien iba a vender o consultar, y no ofrece prender. */
async function paraPrenderSinTumbarLaLectura(venueId: string) {
  try {
    return await estadoParaPrender(venueId)
  } catch (error) {
    logger.warn('[tarjetas de regalo] no se pudo saber si se pueden prender', { venueId, error })
    return null
  }
}

/** 1b S1: `capacidades` y `tieneTarjetas` son aditivos; lo de la 1a no cambia. */
export async function getSettings(req: Request, res: Response) {
  const { venueId } = req.params
  const [settings, sale, tieneTarjetas] = await Promise.all([
    getGiftCardSettings(venueId),
    estadoDeVentaDeTarjetas(venueId),
    negocioHaActivadoTarjetas(venueId),
  ])
  // Aditivo (3-nov-2026): prendidas, va en null para no consultar plan y módulo en cada apertura de la hoja.
  const prender = settings.enabled ? null : await paraPrenderSinTumbarLaLectura(venueId)
  res.json({ success: true, data: { ...settings, sale, capacidades: [...CAPACIDADES_DEL_POS], tieneTarjetas, prender } })
}

/**
 * Prender desde el POS (el esquema ya exigió `aceptaTerminos: true`). Es el mismo servicio que el panel: serializa, escribe la
 * bitácora y, si ya estaban prendidas, no escribe nada. Responde como el GET, para que el POS guarde lo mismo que al consultar.
 */
export async function turnOn(req: Request, res: Response) {
  await updateGiftCardSettings(req.params.venueId, { enabled: true, aceptaTerminos: true }, staffDe(req))
  await getSettings(req, res)
}

export async function cancelSale(req: Request, res: Response) {
  const { venueId, orderId } = req.params
  const { operationKey } = req.body as { operationKey: string }
  // Sólo `giftCardIds`: el contrato de la ruta no cambia (`bloqueadas` es para quien escribe su propia bitácora, el MCP).
  const { giftCardIds } = await iniciarCancelacionDeVenta(venueId, orderId, {
    staffId: staffDe(req),
    operationKey,
    // Permisos 4e-3 (hz:1c2e2347:D7): sólo la ruta del POS deja una autorización; en la del panel es `undefined`.
    autorizacion: autorizacionDelRequest(req),
    origen: origenDe(req),
  })
  res.json({ success: true, data: { giftCardIds } })
}

/** F6: el esquema ya exigió `confirmacionNoDevuelto: true` (el gerente comprobó que la devolución NO se hizo). */
export async function releaseCancel(req: Request, res: Response) {
  const { venueId, orderId } = req.params
  const { operationKey, cancelacionDesde } = req.body as { operationKey: string; confirmacionNoDevuelto: true; cancelacionDesde?: string }
  await liberarCancelacionDeVenta(venueId, orderId, {
    staffId: staffDe(req),
    operationKey,
    confirmacionNoDevuelto: true,
    // Permisos 4e-3 (hz:1c2e2347:D7): los manda sólo el POS; el esquema del panel los quita y aquí llegan `undefined`.
    cancelacionDesde,
    autorizacion: autorizacionDelRequest(req),
    origen: origenDe(req),
  })
  res.json({ success: true, data: { released: true } })
}
