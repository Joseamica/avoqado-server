import { DeliveryProvider } from '@prisma/client'

/**
 * Nombre de la forma de pago de cada canal de delivery. Es lo que el dueño ve en reportes y en el POS, y es
 * también como la ingesta y el efectivo de Rappi en el POS la encuentran. Vive aparte para que el catálogo de
 * formas de pago lo lea sin importar la ingesta (que a su vez importa el catálogo).
 */
const PROVIDER_LABEL: Record<DeliveryProvider, string> = {
  [DeliveryProvider.UBER_EATS]: 'Uber Eats',
  [DeliveryProvider.RAPPI]: 'Rappi',
  [DeliveryProvider.DIDI_FOOD]: 'DiDi Food',
  [DeliveryProvider.DELIVERECT]: 'Deliverect',
}

export function deliveryTenderLabel(provider: DeliveryProvider): string {
  return PROVIDER_LABEL[provider]
}
