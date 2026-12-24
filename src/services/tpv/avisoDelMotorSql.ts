/**
 * Las preguntas en SQL sobre los avisos de Blumon de las ventas del MOTOR (SDK propio, folio de 32 hex). Módulo sin dependencias de
 * otros servicios: lo usan el receptor y la conciliación (`avisoDelMotor.ts`), y el veto de dinero del cobro remoto
 * (`evidenciaPositivaSql.ts`), que por aquí ata un aviso a la solicitud de la tablet: la terminal liga su folio antes del lector.
 *
 * El folio se busca por `"payload"->>'reference'`, no por `attemptId`: el aviso de una afiliación virtual llega sin sucursal, y con el
 * folio en `attemptId` la contradicción de procedencia vetaría todo. Toda búsqueda lleva el patrón del folio, que es la condición del
 * índice parcial `ProviderEventLog_folio_del_motor_idx`.
 */
import { Prisma } from '@prisma/client'

/** Aviso de una venta del motor sobre una fila `e` de "ProviderEventLog". Puede dar NULL (sin `type` o sin folio): para excluir,
 *  `IS NOT TRUE`, nunca `NOT (…)`. */
export const AVISO_DEL_MOTOR_SQL = `(e."provider" = 'PAYMENT_PROCESSOR' AND e."type" IN ('VENTA', 'UNKNOWN')
  AND e."eventId" LIKE 'blumon-tpv-%' AND e."eventId" NOT LIKE 'blumon-tpv-reversal-%'
  AND COALESCE(e."payload"->>'operationType', 'VENTA') = 'VENTA' AND (e."payload"->>'reference') ~ '^[0-9a-f]{32}$')`

/** ÚNICA definición de «consta el reverso de este folio»: la terminal lo reportó confirmado, o Blumon avisó un `REVERSO` aprobado con
 *  el folio de la venta (trae un número de operación propio, medido el 22-dic). Una `DEVOLUCION` o una `CANCELACION` no cuentan. */
export const folioReversadoSql = (folio: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  EXISTS (SELECT 1 FROM "ProviderEventLog" rep
    WHERE rep."provider" = 'PAYMENT_PROCESSOR' AND rep."eventId" = 'motor-reverso-' || ${folio}::text AND rep."payload"->>'estado' = 'reversed')
  OR EXISTS (SELECT 1 FROM "ProviderEventLog" rev
    WHERE rev."provider" = 'PAYMENT_PROCESSOR' AND (rev."payload"->>'reference') ~ '^[0-9a-f]{32}$'
      AND rev."payload"->>'reference' = ${folio}::text AND rev."type" = 'REVERSO' AND rev."payload"->>'codeResponse' = '00'))`

/** Los avisos con los que Blumon dice que cobró alguno de estos folios (aprobado, sin código, o aprobado en parte) y cuyo reverso no
 *  consta. `folios` va dentro de un `IN (…)`: una lista o una subconsulta. */
export const aprobadosDelMotorSql = (folios: Prisma.Sql): Prisma.Sql => Prisma.sql`
      SELECT e."id", e."payload"->>'reference' AS "attemptId", e."createdAt" FROM "ProviderEventLog" e
      WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."payload"->>'reference' IN (${folios})
        AND COALESCE(e."payload"->>'codeResponse', '') IN ('', '00', '10')
        AND NOT ${folioReversadoSql(Prisma.sql`(e."payload"->>'reference')`)}`
