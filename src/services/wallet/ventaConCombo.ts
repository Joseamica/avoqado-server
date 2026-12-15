/**
 * S3 (hz:ca384958:D3): la venta que trae la fila viva de un premio combo (más de una parte) y nadie ha cobrado.
 *
 * 🔴 Regla del combo en SQL (la misma de S4): `StampReward.parts` sin partes es JSON null, no SQL NULL, así que nunca se compara con
 * null a secas. Se pregunta el TIPO antes que el largo con un CASE: un `AND` no garantiza el orden de evaluación en Postgres, y
 * `jsonb_array_length` sobre un JSON null lanza.
 */
import { Prisma } from '@prisma/client'
import { cobradoQueCubreEnTx } from '../shared/saldoReabiertoAlReembolsar'

export const STAMP_COMBO_ONE_PAYMENT = { code: 'STAMP_COMBO_ONE_PAYMENT', message: 'El premio combo se cobra en un solo pago' } as const

/**
 * Dirección A (founder, 14-dic; hz:ca384958:D3): «Tarjeta de regalo» con un premio combo está APAGADA. Va por otra ruta (`pay-new-order`)
 * y otra pantalla, y vuelve como bloque propio; hasta entonces el SERVIDOR la rechaza (la caja ya no la ofrece). El mecanismo de un
 * solo pago con saldo se queda guardado detrás de este interruptor, con sus pruebas.
 */
export const COMBO_CON_TARJETA_DE_REGALO = { encendido: false }
export const STAMP_COMBO_NO_GIFT_CARD = {
  code: 'STAMP_COMBO_NO_GIFT_CARD',
  message: 'El premio combo todavía no se puede pagar con tarjeta de regalo. Cobra de otra forma o quita el premio.',
} as const

const ALIAS = /^[a-z_][a-z0-9_]*$/

/** ¿El premio del alias `sr` (StampReward) es un combo? Condición SQL. */
export function premioEsComboSql(alias: string): Prisma.Sql {
  if (!ALIAS.test(alias)) throw new Error(`alias inválido: ${alias}`)
  return Prisma.raw(`CASE WHEN jsonb_typeof(${alias}.parts) = 'array' THEN jsonb_array_length(${alias}.parts) ELSE 0 END > 1`)
}

/** ¿La orden del alias trae la fila de descuento viva de un premio combo de su mismo negocio? Condición SQL. */
export function filaDeComboVivaSql(orderAlias: string): Prisma.Sql {
  if (!ALIAS.test(orderAlias)) throw new Error(`alias inválido: ${orderAlias}`)
  const o = Prisma.raw(orderAlias)
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "OrderDiscount" d
    JOIN "StampReward" sr ON sr."orderDiscountId" = d.id AND sr."venueId" = ${o}."venueId"
    WHERE d."orderId" = ${o}.id AND ${premioEsComboSql('sr')})`
}

/** ¿La venta trae la fila viva de un premio combo? (Codex rumbo A código r3 #5: el cobro con saldo sobre una venta que YA existe). */
export async function ventaTraeComboEnTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: { venueId: string; orderId: string },
): Promise<boolean> {
  const filas = await tx.$queryRaw<Array<{ conCombo: boolean }>>`
    SELECT ${filaDeComboVivaSql('o')} AS "conCombo" FROM "Order" o WHERE o.id = ${input.orderId} AND o."venueId" = ${input.venueId}`
  return filas[0]?.conCombo === true
}

/** Venta viva con la fila de un combo y sin ningún pago que cuente (un cierre de $0 también cuenta). */
export async function ventaConComboSinPagarEnTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'payment'>,
  input: { venueId: string; orderId: string },
): Promise<boolean> {
  const filas = await tx.$queryRaw<Array<{ conCombo: boolean }>>`
    SELECT (o.status <> 'CANCELLED' AND o.status <> 'DELETED' AND ${filaDeComboVivaSql('o')}) AS "conCombo"
    FROM "Order" o WHERE o.id = ${input.orderId} AND o."venueId" = ${input.venueId}`
  if (!filas[0]?.conCombo) return false
  return (await cobradoQueCubreEnTx(tx, input)).cobros === 0
}
