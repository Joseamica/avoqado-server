import { Prisma } from '@prisma/client'
import type { CasoNuevo } from './abrirCasos'

/** Caso de dinero: Stripe cobró una renovación de un plan v2 que no se puede entregar; el negocio no se corta. */
export const CATEGORIA_FACTURA_SIN_ENTREGAR = 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR'

/** El caso de una renovación pagada sin entregar, uno por factura: lo abren el corte, el conciliador y la entrega que no la cubre. */
export function casoDeRenovacionSinEntregar(
  venueId: string,
  contrato: { id: string; stripeSubscriptionId: string },
  invoiceId: string,
  centavosPagados: number | null,
): CasoNuevo {
  return {
    category: CATEGORIA_FACTURA_SIN_ENTREGAR,
    key: `factura-pagada-sin-entregar:${invoiceId}`,
    venueId,
    amount: centavosPagados === null ? null : new Prisma.Decimal(centavosPagados).div(100).toFixed(2),
    expectedState: {
      texto: 'Una renovación pagada se entrega como un periodo nuevo',
      contrato: contrato.id,
      suscripcion: contrato.stripeSubscriptionId,
    },
    observedState: {
      texto:
        'Stripe cobró esta renovación y no se pudo entregar: el negocio no se corta mientras siga abierta. Revisa la factura en Stripe y devuélvela o corrígela',
      factura: invoiceId,
    },
  }
}
