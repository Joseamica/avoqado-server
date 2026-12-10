import { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import {
  getAutoReorderConfig,
  setAutoReorderConfig,
  getReorderSuggestions,
  runAutoReorderForVenue,
  vistaPreviaDelPedido,
  venueHasDeliveryAddress,
  type AutoReorderConfig,
} from '../../services/dashboard/autoReorder.service'

const configSchema = z
  .object({
    enabled: z.boolean({ invalid_type_error: 'El estado de activación debe ser verdadero o falso' }),
    dailyCapMxn: z
      .number({ invalid_type_error: 'El tope diario debe ser un número' })
      .finite()
      .positive('El tope diario debe ser mayor a 0')
      .nullable(),
    minUrgency: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], { errorMap: () => ({ message: 'La urgencia mínima no es válida' }) }),
  })
  .partial()

/** Route-level body validation schema — use with validateRequest so bad input returns 400 (not 500). */
export const updateAutoReorderSchema = z.object({ body: configSchema })

/** GET settings + a live preview of what would be re-ordered. */
export async function getSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const config = await getAutoReorderConfig(venueId)
    const hasDeliveryAddress = await venueHasDeliveryAddress(venueId)
    const { suggestions, totalSuggestions, criticalCount } = await getReorderSuggestions(venueId)
    const pedido = vistaPreviaDelPedido(suggestions)
    res.json({
      config,
      hasDeliveryAddress,
      preview: {
        totalSuggestions,
        criticalCount,
        items: suggestions.slice(0, 50).map(s => ({
          name: s.rawMaterial.name,
          currentStock: s.rawMaterial.currentStock,
          reorderPoint: s.rawMaterial.reorderPoint,
          urgency: s.suggestion.urgency,
          suggestedQuantity: s.suggestion.suggestedQuantity,
          // D42 (Codex r2 #7 y r3): lo que la corrida no pediría (sin cantidad, tarifa en otra unidad o en $0) no se enseña como pedido.
          // D46: tampoco lo de un proveedor cuyo pedido queda bajo su mínimo; ahí `belowSupplierMinimum` dice cuánto falta.
          ...pedido(s),
        })),
      },
    })
  } catch (error) {
    next(error)
  }
}

/** PUT settings (gated by AUTO_REORDER feature at the route). */
export async function updateSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { userId } = req.authContext!
    // Body already validated by validateRequest(updateAutoReorderSchema) at the route → 400 on bad input.
    const saved = await setAutoReorderConfig(venueId, req.body as Partial<AutoReorderConfig>, { staffId: userId })
    res.json({ config: saved })
  } catch (error) {
    next(error)
  }
}

/** POST run-now — execute the auto-reorder immediately (testing / manual trigger). */
export async function runNow(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const result = await runAutoReorderForVenue(venueId, undefined, undefined, 'manual')
    res.json({ result })
  } catch (error) {
    next(error)
  }
}
