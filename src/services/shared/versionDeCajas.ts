import { Prisma } from '@prisma/client'

/**
 * hz:de3ca3e4:D1 (salida A, diseño en docs/audit/2026-12-03-usar-caja-en-este-aparato/sdd/diseno-a-numero-de-la-caja.md, S1).
 *
 * Sube el número de las cajas de [venueId] y lo devuelve. 🔴 Va como ÚLTIMA escritura de toda transacción que cambie lo que ve el
 * sondeo del POS: una gaveta que abre o cierra, o la caja (o la sucursal) de un aparato que ya existe. La fila queda tomada hasta el
 * commit, así que el número sube en el orden en que se guardan los cambios, y como es lo último ningún otro candado se toma después
 * (sin cruces 40P01). Una sola vez por transacción. La prueba de arquitectura `versionDeCajas.arquitectura.test.ts` vigila que cada
 * escritor la llame.
 */
export async function subirVersionDeCajas(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string): Promise<bigint> {
  const filas = await tx.$queryRaw<Array<{ version: bigint }>>`
    INSERT INTO "CashRegisterStateVersion" ("venueId", "version", "updatedAt")
    VALUES (${venueId}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT ("venueId") DO UPDATE
      SET "version" = "CashRegisterStateVersion"."version" + 1, "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "version"`
  return filas[0].version
}

/** El número de hoy de [venueId]; 0 si nunca cambió nada (el POS lo trata como cualquier otro: el siguiente cambio será 1). */
export async function leerVersionDeCajas(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string): Promise<bigint> {
  const filas = await tx.$queryRaw<Array<{ version: bigint }>>`
    SELECT "version" FROM "CashRegisterStateVersion" WHERE "venueId" = ${venueId}`
  return filas[0]?.version ?? 0n
}
