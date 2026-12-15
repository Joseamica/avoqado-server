/**
 * hz:ac5a6c53:D1 · La capa del registro de reembolsos de la TPV que abre el caso de dinero en todo rechazo definitivo que NO es de
 * saldo (ése ya decidió el suyo). La llama el `catch` del controlador (`refund.tpv.controller.ts`): todo rechazo del servicio pasa por
 * ella, así uno nuevo no se queda sin caso por olvidar llamarla. No va en `tpv.routes.ts`: 20 guías del soporte citan esa ruta por
 * línea. Lo que contestan el permiso y la validación ANTES del controlador no pasa por aquí a propósito (promesa, mapa #3 y #4: crédito
 * de Cambio o saldo, que no es tarjeta, y un `:venueId` que el permiso ya validó). Lógica: `reembolsoRechazadoConCaso.ts`.
 */
import { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import AppError, { InternalServerError } from '@/errors/AppError'
import { RechazoPorSaldo } from '@/services/tpv/refund.tpv.service'
import { abrirCasoSiLaTerminalYaDevolvio, conAvisoDelCaso, llaveDelEnvio } from '@/services/tpv/reembolsoRechazadoConCaso'

const NO_SE_GUARDO = 'No se pudo registrar este reembolso todavía. La terminal lo volverá a intentar sola: NO lo repitas.'

const envioDe = (req: Request, rechazo: { status: number; message: string; code: string | null }) => ({
  venueId: req.params.venueId,
  body: req.body,
  llave: llaveDelEnvio(req.body, req.header('Idempotency-Key')),
  staffId: req.authContext?.userId ?? null,
  rechazo,
})

function noSeGuardo(req: Request, error: unknown) {
  logger.error('🚨 [Devolución sin registrar] La terminal dice que ya devolvió y no se pudo abrir su caso: 500 para que reintente', {
    venueId: req.params.venueId,
    originalPaymentId: (req.body as { originalPaymentId?: unknown } | undefined)?.originalPaymentId,
    error: error instanceof Error ? error.message : String(error),
  })
  return new InternalServerError(NO_SE_GUARDO)
}

export async function casoSiLaTerminalYaDevolvio(err: unknown, req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!(err instanceof AppError) || err instanceof RechazoPorSaldo) return next(err)
  try {
    const hayCaso = await abrirCasoSiLaTerminalYaDevolvio(
      envioDe(req, { status: err.statusCode, message: err.message, code: err.code ?? null }),
    )
    // Mismo estado, `code` y `details` (la TPV clasifica por estado); sólo el texto dice que ya hay caso.
    if (hayCaso) err.message = conAvisoDelCaso(err.message)
    next(err)
  } catch (error) {
    next(noSeGuardo(req, error))
  }
}

/**
 * Los dos 400 que el controlador contesta directo (`{ success: false, message }`): conservan su forma (Codex r1 #6) y pasan por el
 * mismo caso antes de salir.
 */
export async function rechazoDirectoConCaso(req: Request, res: Response, next: NextFunction, message: string): Promise<void> {
  try {
    const hayCaso = await abrirCasoSiLaTerminalYaDevolvio(envioDe(req, { status: 400, message, code: null }))
    res.status(400).json({ success: false, message: hayCaso ? conAvisoDelCaso(message) : message })
  } catch (error) {
    next(noSeGuardo(req, error))
  }
}
