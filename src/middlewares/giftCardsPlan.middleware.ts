/**
 * Candado de PLAN de las tarjetas de regalo (índice R9: sólo VENDER y PRENDER piden el plan).
 *
 * Cobrar con saldo, consultar, regresar el saldo, cancelar una venta, los reportes y el MCP NUNCA pasan por aquí: el saldo
 * ya vendido es una deuda del negocio con su cliente y se honra aunque el negocio baje de plan (spec §6).
 *
 * `checkFeatureAccess` niega con un 403 de texto general. Esto reescribe SÓLO ese cuerpo (el que trae `featureCode: GIFT_CARDS`) a
 * uno que el POS y el dashboard muestran tal cual: qué falta, cómo se habilita y a quién pedírselo (molde: los pases,
 * `routes/dashboard/passIntegrations.routes.ts`). No reimplementa el candado: exentos, demos, superadmin y accesos sueltos
 * siguen resolviéndose donde siempre.
 */
import type { NextFunction, Request, Response } from 'express'
import { fraseDelCandado } from '@/mcp/planGate'
import { checkFeatureAccess } from './checkFeatureAccess.middleware'

export const GIFT_CARDS_FEATURE = 'GIFT_CARDS'
const PEDIRLO = 'Pídele al dueño del negocio que las active desde el dashboard (Configuración → Plan).'
// Sin precio fijo (C2 r1): el de lista lo cambia superadmin y este texto no se enteraría.
const conPlan = (plan: string) => `Las tarjetas de regalo vienen en el plan ${plan}, o se pueden contratar como función suelta. ${PEDIRLO}`
export const MENSAJE_PLAN_DE_TARJETAS = conPlan('Pro')

/** Ola r6 (seguimiento): con planes libres, el plan que la compra le vendería a ese negocio; apagado o con la v1, el de develop. */
export function mensajePlanDeTarjetas(venueId: string | undefined): Promise<string> {
  return fraseDelCandado(GIFT_CARDS_FEATURE, venueId, {
    conPlan,
    retirada: `Las tarjetas de regalo ya no se incluyen en los planes; se pueden contratar como función suelta. ${PEDIRLO}`,
    escribenos: 'Las tarjetas de regalo no vienen en tu plan. Escríbenos para agregarlas.',
  })
}

interface NegativaDelPortero {
  featureCode?: string
  trialExpired?: boolean
  suspended?: boolean
}

async function mensajeDe(b: NegativaDelPortero, venueId: string | undefined): Promise<string> {
  if (b.trialExpired) return `La prueba de las tarjetas de regalo ya terminó. ${PEDIRLO}`
  if (b.suspended)
    return 'Las tarjetas de regalo están suspendidas por un pago fallido del plan. Pídele al dueño del negocio que actualice el método de pago desde el dashboard (Configuración → Plan).'
  return mensajePlanDeTarjetas(venueId)
}

function reescribirNegativa(req: Request, res: Response): void {
  const json = res.json.bind(res)
  const venueId = typeof req.params.venueId === 'string' ? req.params.venueId : undefined
  res.json = (body: unknown) => {
    const b = body as NegativaDelPortero | null
    if (res.statusCode === 403 && b?.featureCode === GIFT_CARDS_FEATURE) {
      // Ola r6 (seguimiento): el texto puede leer la oferta; el cuerpo sale igual, un momento después. Ola r7 (H): si aun así
      // falla, con el texto de develop: la respuesta siempre sale.
      void mensajeDe(b, venueId)
        .catch(() => MENSAJE_PLAN_DE_TARJETAS)
        .then(message =>
          json({
            error: 'GIFT_CARDS_NOT_IN_PLAN',
            code: 'GIFT_CARDS_NOT_IN_PLAN',
            message,
            howToEnable: 'PLAN',
            featureCode: GIFT_CARDS_FEATURE,
            requiredPlan: 'PRO',
            ...(b.trialExpired ? { trialExpired: true } : {}),
            ...(b.suspended ? { suspended: true } : {}),
          }),
        )
      return res
    }
    return json(body)
  }
}

const portero = checkFeatureAccess(GIFT_CARDS_FEATURE)

/** Vender una tarjeta (`POST /mobile/venues/:venueId/gift-cards/orders`). */
export function exigirPlanDeTarjetas(req: Request, res: Response, next: NextFunction) {
  reescribirNegativa(req, res)
  return portero(req, res, next)
}

/**
 * Ajustes del dashboard: sólo PRENDER (`enabled: true` en el cuerpo ya validado) pide el plan. Apagar o guardar montos no:
 * el dashboard manda `enabled` sólo cuando el dueño mueve el interruptor (contrato con D, «Adiciones al contrato»).
 */
export function exigirPlanSiPrende(req: Request, res: Response, next: NextFunction) {
  if (req.body?.enabled !== true) return next()
  return exigirPlanDeTarjetas(req, res, next)
}

// Marca que leen las pruebas de rutas (introspección estática, como `requiredPermission` de checkPermission).
;(exigirPlanDeTarjetas as unknown as { featureCode: string }).featureCode = GIFT_CARDS_FEATURE
;(exigirPlanSiPrende as unknown as { featureCode: string }).featureCode = GIFT_CARDS_FEATURE
