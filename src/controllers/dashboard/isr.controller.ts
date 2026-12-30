import { NextFunction, Request, Response } from 'express'

import { getIsrProvisional, type IsrRegime } from '../../services/fiscal/isr.service'
import { getProfitCoefficient, setProfitCoefficient } from '../../services/fiscal/profitCoefficient.service'
import { currentPeriod } from '../../services/fiscal/trialBalance.service'

/**
 * Controller — ISR pago provisional (Capa B). Thin, read-only. Gated en la ruta por
 * `checkFeatureAccess('CFDI')` (PREMIUM) + `accounting:read`.
 */

/** GET /accounting/isr?period=YYYY-MM&regime=RESICO|GENERAL — estimación del pago provisional de ISR. */
export async function getIsrProvisionalController(
  req: Request<{ venueId: string }, {}, {}, { period?: string; regime?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const period = req.query.period || currentPeriod()
    const regime: IsrRegime = req.query.regime === 'GENERAL' ? 'GENERAL' : 'RESICO'
    res.status(200).json(await getIsrProvisional(req.params.venueId, period, regime))
  } catch (error) {
    next(error)
  }
}

/** GET /accounting/isr-coefficient?period=YYYY-MM — coeficiente de utilidad que aplica en el mes (sociedad; D18b). */
export async function getProfitCoefficientController(
  req: Request<{ venueId: string }, {}, {}, { period?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.status(200).json(await getProfitCoefficient(req.params.venueId, req.query.period || currentPeriod()))
  } catch (error) {
    next(error)
  }
}

/** PUT /accounting/isr-coefficient — guarda el coeficiente (y la PTU pagada, en centavos) «desde» `period`. */
export async function setProfitCoefficientController(
  req: Request<{ venueId: string }, {}, { period: string; coeficiente?: number; ptuPagadaCents?: number }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { period, coeficiente, ptuPagadaCents } = req.body
    const authContext = (req as any).authContext ?? {}
    res
      .status(200)
      .json(
        await setProfitCoefficient(req.params.venueId, period, { coeficiente, ptuPagadaCents }, authContext.userId ?? null, 'DASHBOARD'),
      )
  } catch (error) {
    next(error)
  }
}
