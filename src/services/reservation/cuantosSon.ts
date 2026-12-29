import { Prisma } from '@prisma/client'

/**
 * hz:dfe25992:D22 · Cuántos hay sentados con una cuenta. Una comida es UNA aunque la partan en varias cuentas, y su número vive en un solo lugar:
 * la cuenta original, la que no salió de otra. De ahí lo lee el salón (`salonDeMesas.ts`) y sólo se escribe aquí. No se usa `covers` solo
 * porque al juntar puede quedarse con el número de la otra cuenta, el del servicio por grupo.
 */

/** De qué cuenta salió la cuenta `o`: la que separó el MESERO, la de un puesto o la aparte de una ronda que llegó tarde. */
export const DE_DONDE_SALIO = Prisma.sql`
  SELECT antes.id
  FROM "Order" antes
  WHERE antes."venueId" = o."venueId" AND antes.id = COALESCE(
    (SELECT s."sourceOrderId" FROM "SeparacionDeCuenta" s WHERE s."newOrderId" = o.id),
    o."divididaDeId",
    -- El vínculo de la ronda tardía también le llega a la cuenta a la que se la juntan. Ésa es otra comida si tiene reserva propia, y no pudo
    -- salir de una que se abrió después (la ronda era de una parte suya ya pagada)
    CASE WHEN o."reservationId" IS NULL
      THEN (SELECT t.id FROM "Order" t WHERE t.id = o."rondaTardiaDeId" AND t."createdAt" <= o."createdAt") END
  )`

/** Cuántos son los de la cuenta original `o` (`r`: su reserva). NULL si nadie lo ha dicho; 0 comensales es «sin decir». */
export const CUANTOS_SON = Prisma.sql`COALESCE(NULLIF(COALESCE(o."personasEnSuMesa", o.covers), 0), r."partySize")`

/** La original de la comida de `cuenta`. `esToda`: es ella misma, o ya se juntó en ella; entonces `cuenta` habla por todo el grupo. */
async function originalDe(tx: Prisma.TransactionClient, venueId: string, cuenta: string) {
  const [original] = await tx.$queryRaw<Array<{ id: string; reserva: string | null; cuantos: number | null; esToda: boolean }>>`
    WITH RECURSIVE sube AS (
      SELECT ${cuenta}::text AS id
      UNION
      SELECT antes.id FROM sube JOIN "Order" o ON o.id = sube.id AND o."venueId" = ${venueId} CROSS JOIN LATERAL (${DE_DONDE_SALIO}) antes
    ), original AS (
      SELECT o.id, o."reservationId" AS reserva, ${CUANTOS_SON} AS cuantos
      FROM sube JOIN "Order" o ON o.id = sube.id AND o."venueId" = ${venueId} LEFT JOIN "Reservation" r ON r.id = o."reservationId"
      WHERE NOT EXISTS (${DE_DONDE_SALIO})
    ), junta AS (
      SELECT id FROM original
      UNION
      SELECT o."mergedIntoOrderId" FROM junta JOIN "Order" o ON o.id = junta.id WHERE o."mergedIntoOrderId" IS NOT NULL
    )
    SELECT id, reserva, cuantos, EXISTS (SELECT 1 FROM junta WHERE junta.id = ${cuenta}) AS "esToda" FROM original`
  return original
}

/**
 * El MESERO dice cuántos son. Vale para el grupo si lo dice en su cuenta original o en la que se quedó con ella. En una parte, con la original
 * aparte, no se sabe si habla de todos o de los de esa cuenta: sigue el de la original.
 */
export async function decirCuantosSonEnTx(tx: Prisma.TransactionClient, venueId: string, cuenta: string, cuantos: number): Promise<void> {
  const original = await originalDe(tx, venueId, cuenta)
  if (original?.esToda)
    await tx.$executeRaw`UPDATE "Order" SET "personasEnSuMesa" = ${cuantos} WHERE id = ${original.id} AND "venueId" = ${venueId}`
}

/**
 * Se van a juntar dos cuentas: es de dinero, no de sillas, así que los de la que queda son los que ya eran. Los de otra reserva se siguen
 * contando aparte, y los de una parte de otra comida ya cuentan en ella; los de una comida entera sin reserva son del mismo grupo, y si dice
 * más, son más. Va ANTES de tocar las cuentas: ahí `covers` todavía es el de cada una.
 *
 * La original puede ser una tercera cuenta, que esta operación no tiene tomada: sólo se toca si son más, y se compara con lo que diga en el
 * momento de escribir (si alguien la está cobrando o corrigiendo, espera a que acabe).
 */
export async function juntarCuantosSonEnTx(tx: Prisma.TransactionClient, venueId: string, queda: string, seJunta: string): Promise<void> {
  const suya = await originalDe(tx, venueId, queda)
  const otra = await originalDe(tx, venueId, seJunta)
  if (!suya || !otra) return
  const traen = otra.esToda && !otra.reserva ? (otra.cuantos ?? 0) : 0
  const sonMas = Prisma.sql`${traen}::int > COALESCE(
    (SELECT ${CUANTOS_SON} FROM (SELECT 1) uno LEFT JOIN "Reservation" r ON r.id = o."reservationId"), 0)`
  await tx.$executeRaw`
    UPDATE "Order" o
    SET "personasEnSuMesa" = CASE WHEN ${sonMas} THEN ${traen}::int ELSE COALESCE(o."personasEnSuMesa", o.covers, 0) END
    WHERE o.id = ${suya.id} AND o."venueId" = ${venueId} AND (o.id = ${queda} OR ${sonMas})`
}
