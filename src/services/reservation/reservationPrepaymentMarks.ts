import { Prisma, TenderSystemKind } from '@prisma/client'

/**
 * Las marcas de Prisma y SQL del medio de sistema «Pagado en línea» (hz:fa9494ad:D14), gemelas de `exchangeMarks.ts`. Ese cobro es
 * una VENTA de la cuenta de la llegada, pero no es dinero nuevo ese día: el cliente lo pagó en línea al reservar. Los lectores de
 * «¿entró dinero hoy?» lo dejan fuera con estas marcas; los de «¿qué se vendió?» no las usan.
 */

/** NULL-safe: un cobro sin medio, o con un medio sin `systemKind`, no es anticipo (`notIn`/`not` solos descartarían esos NULL). */
export const WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT = {
  OR: [
    { tenderTypeId: null },
    { tenderType: { is: { systemKind: null } } },
    { tenderType: { is: { systemKind: { not: TenderSystemKind.RESERVATION_PREPAYMENT } } } },
  ],
} satisfies Prisma.PaymentWhereInput

/** `"Payment"` para las consultas que no le ponen alias a la tabla. */
type AliasDeCobro = 'p' | 'r' | '"Payment"'

/** El cobro con alias `alias` es «Pagado en línea». Alias de una lista cerrada: el texto va crudo al SQL. */
export function sqlPaymentIsReservationPrepayment(alias: AliasDeCobro): Prisma.Sql {
  return Prisma.raw(
    `EXISTS (SELECT 1 FROM "VenueTenderType" rp_t WHERE rp_t."venueId" = ${alias}."venueId" AND rp_t.id = ${alias}."tenderTypeId" AND rp_t."systemKind" = 'RESERVATION_PREPAYMENT')`,
  )
}

/** El gemelo negado (`NOT EXISTS` ya es NULL-safe). */
export function sqlPaymentIsNotReservationPrepayment(alias: AliasDeCobro): Prisma.Sql {
  return Prisma.raw(`NOT ${sqlPaymentIsReservationPrepayment(alias).sql}`)
}

/**
 * Lo «Pagado en línea» de la cuenta `"Order"` (neto de sus reversos), en el MISMO enunciado que sus ventas y con la misma bandera
 * `cuenta.es_venta`: así se resta de «Total cobrado» sólo cuando la venta cuenta, el mismo día y en la misma barra. Una sola copia
 * para la cabecera del Resumen de ventas y su desglose por canal: si no, la tabla deja de cuadrar con la cabecera.
 */
export const SQL_LATERAL_DEL_ANTICIPO = `LEFT JOIN LATERAL (
        SELECT SUM(r."amount") AS aplicado FROM "Payment" r
        WHERE r."orderId" = "Order".id AND r."status" = 'COMPLETED' AND ${sqlPaymentIsReservationPrepayment('r').sql}
      ) anticipo ON TRUE`
