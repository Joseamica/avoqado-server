/**
 * Las preguntas en SQL sobre los avisos de Blumon de las ventas del MOTOR (SDK propio, folio de 32 hex). Módulo sin dependencias de
 * otros servicios, salvo la llave de sus casos: lo usan el receptor y la conciliación (`avisoDelMotor.ts`), y el veto de dinero del
 * cobro remoto (`evidenciaPositivaSql.ts`), que por aquí ata un aviso a la solicitud de la tablet: la terminal liga su folio antes del
 * lector.
 *
 * El folio se busca por `"payload"->>'reference'`, no por `attemptId`: el aviso de una afiliación virtual llega sin sucursal, y con el
 * folio en `attemptId` la contradicción de procedencia vetaría todo. Toda búsqueda lleva el patrón del folio, que es la condición del
 * índice parcial `ProviderEventLog_folio_del_motor_idx`.
 */
import { Prisma } from '@prisma/client'
import { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano } from '../moneyCases/abrirCasos'

/** ¿Es el folio de una venta del motor? 32 hexadecimales en minúsculas; el del SDK de Blumon es un UUID con guiones. */
export const esFolioDelMotor = (valor: unknown): boolean => typeof valor === 'string' && /^[0-9a-f]{32}$/.test(valor)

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

/** Los códigos con los que el banco dice «no» a una venta: la misma lista con la que la terminal cierra «Rechazada» (`NEGATIVAS_DEL_BANCO`
 *  de `Clasificador.kt`, avoqado-tpv). Cualquier otro (`68` no contestó, `TX_009`…) no prueba un rechazo. */
export const RECHAZOS_DEL_BANCO = [
  ...['01', '03', '04', '05', '07', '12', '13', '14', '15', '41', '43', '51', '54', '55', '57', '58', '59', '61', '62', '65', '75', 'N0'],
  ...['56', '1A'],
]

/** Los avisos con los que Blumon dice que el banco rechazó la venta de alguno de estos folios; el código va al inicio de `descripcion`. */
export const rechazosDelMotorSql = (folios: Prisma.Sql): Prisma.Sql => Prisma.sql`
      SELECT e."id", concat_ws(' ', e."payload"->>'codeResponse', e."payload"->>'descriptionResponse') AS "descripcion", e."createdAt"
      FROM "ProviderEventLog" e
      WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."payload"->>'reference' IN (${folios})
        AND e."payload"->>'codeResponse' IN (${Prisma.join(RECHAZOS_DEL_BANCO)})`

/** Los avisos con los que Blumon dice que cobró alguno de estos folios (aprobado, sin código, o aprobado en parte), se haya devuelto o no.
 *  `folios` va dentro de un `IN (…)`: una lista o una subconsulta. */
export const cobradosDelMotorSql = (folios: Prisma.Sql): Prisma.Sql => Prisma.sql`
      SELECT e."id", e."payload"->>'reference' AS "attemptId", e."createdAt" FROM "ProviderEventLog" e
      WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."payload"->>'reference' IN (${folios})
        AND COALESCE(e."payload"->>'codeResponse', '') IN ('', '00', '10')`

/** De ésos, los que todavía son dinero: no consta su reverso, ni una persona cerró su caso como «Devuelto» (lo devolvió en Blumon). */
export const aprobadosDelMotorSql = (folios: Prisma.Sql): Prisma.Sql => Prisma.sql`${cobradosDelMotorSql(folios)}
        AND NOT ${folioReversadoSql(Prisma.sql`(e."payload"->>'reference')`)}
        AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || e."id"
          AND m."category" = ${CATEGORIA_BLUMON_HUERFANO} AND m."resolutionKind" = 'DEVUELTO')`
