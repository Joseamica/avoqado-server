import { Prisma } from '@prisma/client'

/**
 * Permisos 4e-3 (hz:1c2e2347:D7): las llaves del PIN del gerente para las tarjetas de regalo del POS. Atan la autorización a UNA
 * operación: vender (a esa venta y a su total en centavos), cancelar una venta o liberar su cancelación (a ESA cuenta y ESA operación).
 * El POS arma el mismo texto exacto.
 */
export const llaveDeVenderTarjetas = (idempotencyKey: string, totalCentavos: number) => `tarjetas:vender:${idempotencyKey}:${totalCentavos}`

export const llaveDeCancelarVentaDeTarjetas = (orderId: string, operationKey: string) =>
  `tarjetas:cancelar-venta:${orderId}:${operationKey}`

export const llaveDeLiberarCancelacionDeTarjetas = (orderId: string, operationKey: string) =>
  `tarjetas:liberar-cancelacion:${orderId}:${operationKey}`

/** Total de la venta en centavos, exacto (nunca con flotantes): 0.1 + 0.2 + 1499.7 = 150000. */
export const centavosDeLaVenta = (sobres: ReadonlyArray<{ amount: Prisma.Decimal.Value }>): number =>
  sobres
    .reduce((suma, s) => suma.plus(new Prisma.Decimal(s.amount)), new Prisma.Decimal(0))
    .times(100)
    .toDecimalPlaces(0)
    .toNumber()

/**
 * La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`), sin `^$`. La llave de la venta y la de la
 * operación son las de A5 y A4 sin dos puntos (`[A-Za-z0-9_-]`, 8–64 y 8–128), para que la llave siga siendo inequívoca.
 */
export const FORMA_DE_LLAVE_DE_TARJETAS =
  'tarjetas:(?:vender:[A-Za-z0-9_-]{8,64}:\\d{1,10}' + '|(?:cancelar-venta|liberar-cancelacion):c[a-z0-9]{24}:[A-Za-z0-9_-]{8,128})'
