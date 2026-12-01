/**
 * Las funciones que la página de precios destaca por giro, en el orden de las viñetas de hoy (sólo códigos editables).
 * Las viñetas sin código (usuarios ilimitados, contabilidad, multisucursal, soporte prioritario) no están aquí.
 */
export type GiroDestacado = 'restaurants' | 'retail' | 'services' | 'beauty'

export const DESTACADAS_POR_GIRO: Readonly<Record<GiroDestacado, readonly string[]>> = Object.freeze({
  restaurants: [
    'RESERVATIONS',
    'ONLINE_ORDERING',
    'ADVANCED_REPORTS',
    'LOYALTY_PROGRAM',
    'REFERRAL_PROGRAM',
    'PROMOTIONS',
    'CFDI',
    'INVENTORY_TRACKING',
    'AUTO_REORDER',
  ],
  retail: [
    'ONLINE_ORDERING',
    'ADVANCED_REPORTS',
    'LOYALTY_PROGRAM',
    'REFERRAL_PROGRAM',
    'PROMOTIONS',
    'CFDI',
    'INVENTORY_TRACKING',
    'SERIALIZED_INVENTORY',
    'AUTO_REORDER',
  ],
  services: ['RESERVATIONS', 'LOYALTY_PROGRAM', 'REFERRAL_PROGRAM', 'ADVANCED_REPORTS', 'CFDI', 'COMMISSIONS', 'ATTENDANCE_TRACKING'],
  beauty: [
    'RESERVATIONS',
    'LOYALTY_PROGRAM',
    'REFERRAL_PROGRAM',
    'PROMOTIONS',
    'ADVANCED_REPORTS',
    'CFDI',
    'INVENTORY_TRACKING',
    'COMMISSIONS',
    'ATTENDANCE_TRACKING',
  ],
})
