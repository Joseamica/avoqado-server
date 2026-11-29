/**
 * Replay del outbox offline para el TPV.
 *
 * Es el mismo reducer que usa `/mobile`. El controller no está acoplado al namespace: solo lee `req.params.venueId`,
 * `authContext.userId`, y `deviceId`/`intents` del body (ver `src/controllers/mobile/sync.mobile.controller.ts`).
 * Duplicar la lógica haría que los dos namespaces divergieran en silencio — y el reducer
 * (`src/services/mobile/sync.mobile.service.ts`) es quien evalúa el gating de TABLE_SERVICE y la propiedad de mesa POR INTENT
 * (sincronizar no es puerta trasera).
 *
 * El TPV está aislado a `/api/v1/tpv/*` por decisión del founder: nunca llama a `/mobile`. Por eso la ruta se monta aquí en vez de
 * que el cliente cruce de namespace.
 */
import { Request, Response } from 'express'
import { syncIntents as syncIntentsDelPos } from '../mobile/sync.mobile.controller'

/**
 * Redondeo de efectivo (Codex código r5 #2): la TPV está FUERA del redondeo. Su PAY_CASH llega aquí sin los dos campos, igual que
 * el esquema de `/tpv/…/fast` los descarta: el reducer compartido nunca ve un ajuste de la TPV y su efectivo sigue exacto. Lo decide
 * la ruta, no un campo que mande el aparato.
 */
export function syncIntents(req: Request, res: Response): Promise<void> {
  if (Array.isArray(req.body?.intents)) {
    for (const intent of req.body.intents) {
      if (intent?.type === 'PAY_CASH' && intent.payload && typeof intent.payload === 'object') {
        delete intent.payload.cashRoundingCents
        delete intent.payload.cashRoundingMode
      }
    }
  }
  return syncIntentsDelPos(req, res)
}
