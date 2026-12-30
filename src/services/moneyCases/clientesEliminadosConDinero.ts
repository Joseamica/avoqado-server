import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { esSobreDeSaldoAFavorSql } from '@/services/giftCards/giftCardLedger'
import { SQL_NO_ES_COBRO_DEL_MOMENTO } from '@/services/shared/porCobrar'
import { SQL_NO_ES_CITA_YA_PAGADA } from '@/services/reservation/loYaPagadoDeLaReserva'
import { abrirCasos } from './abrirCasos'

/**
 * «Eliminar cliente» (hz:575c6f3a:D1, Codex r2 #1-#3 y #7): la baja se niega si la ficha trae dinero o clases, pero algo puede llegar
 * DESPUÉS por un camino que no pasa por la baja: una venta fiada hecha sin red que sube tarde, una devolución que regresa saldo a favor,
 * un ajuste que le devuelve clases a un paquete agotado, o una ficha juntada (D13) cuyo destino se eliminó. La ficha eliminada ya no
 * aparece en la lista ni en la caja, así que ese dinero nadie lo vería. Este detector lee lo ya guardado (cubre a TODO escritor) y abre
 * UN caso por ficha y por lo que trae (`cliente-eliminado-con-dinero:<customerId>:<huella>`) para que una persona lo devuelva o lo explique (línea 2 de la regla
 * de dinero). Extremadamente raro: tiene que llegar algo a la ficha justo después de eliminarla.
 *
 * La huella de lo que trae va en la llave (Codex código r2 #2, r3 #3 y r1 #3): el md5 de cada saldo, paquete y cuenta con su id y su
 * importe. Si después de cerrar el caso llega dinero nuevo (aunque sume lo mismo que el de antes), o cambia el de un caso abierto, se abre
 * otro con los números de hoy; si nada cambió, no se repite. El caso nuevo enseña TODO lo que la ficha trae hoy, también lo de un caso
 * anterior todavía abierto: quien lo atiende ve la misma ficha dos veces (nunca dinero sin caso).
 */
export const CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO = 'CUSTOMER_DELETED_WITH_MONEY'
export const llaveDeClienteEliminadoConDinero = (customerId: string) => `cliente-eliminado-con-dinero:${customerId}`

/** Tope por corrida: lo que no cabe entra en la siguiente (cada 6 h). */
export const FICHAS_POR_CORRIDA = 200
export const LIMITE_DE_FICHAS_ELIMINADAS_MS = 20_000

export async function abrirCasosDeClientesEliminadosConDinero(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_FICHAS_ELIMINADAS_MS}`)
      return abrirCasosDeClientesEliminadosConDineroEn(db)
    },
    { timeout: LIMITE_DE_FICHAS_ELIMINADAS_MS + 5_000, maxWait: 10_000 },
  )
}

export async function abrirCasosDeClientesEliminadosConDineroEn(db: Pick<Prisma.TransactionClient, '$queryRaw' | 'moneyAnomaly'>) {
  const filas = await db.$queryRaw<
    Array<{
      id: string
      venueId: string
      llave: string
      saldo: Prisma.Decimal | null
      paquetes: number
      cuentas: number
      deuda: Prisma.Decimal | null
    }>
  >`
    SELECT f.* FROM (
     SELECT c.id, c."venueId", x.saldo, x.paquetes, x.cuentas, x.deuda,
       ${llaveDeClienteEliminadoConDinero('')} || c.id || ':' || md5(x.huella) AS llave
     FROM "Customer" c
     CROSS JOIN LATERAL (
       SELECT
         (SELECT SUM(g.balance) FROM "GiftCard" g
            WHERE g."venueId" = c."venueId" AND g."customerId" = c.id AND g.status IN ('ACTIVE', 'BLOCKED') AND g.balance > 0
              AND ${esSobreDeSaldoAFavorSql('g')}) AS saldo,
         (SELECT COUNT(*)::int FROM "CreditPackPurchase" p
            WHERE p."venueId" = c."venueId" AND p."customerId" = c.id AND p.status = 'ACTIVE'
              AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'utc'))
              AND EXISTS (SELECT 1 FROM "CreditItemBalance" b
                          WHERE b."creditPackPurchaseId" = p.id AND (b."remainingQuantity" > 0 OR b.unlimited))) AS paquetes,
         (SELECT COUNT(*)::int FROM "Order" o
            WHERE o."venueId" = c."venueId"
              AND (o."customerId" = c.id OR EXISTS (SELECT 1 FROM "OrderCustomer" oc WHERE oc."orderId" = o.id AND oc."customerId" = c.id))
              AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o.status NOT IN ('CANCELLED', 'DELETED')
              AND ${SQL_NO_ES_COBRO_DEL_MOMENTO} AND ${SQL_NO_ES_CITA_YA_PAGADA}) AS cuentas,
         (SELECT SUM(o."remainingBalance") FROM "Order" o
            WHERE o."venueId" = c."venueId"
              AND (o."customerId" = c.id OR EXISTS (SELECT 1 FROM "OrderCustomer" oc WHERE oc."orderId" = o.id AND oc."customerId" = c.id))
              AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o.status NOT IN ('CANCELLED', 'DELETED')
              AND ${SQL_NO_ES_COBRO_DEL_MOMENTO}) AS deuda,
         -- Qué dinero es, no sólo cuánto: ids con su importe, en orden fijo.
         concat_ws('|',
           (SELECT string_agg('g' || g.id || '=' || g.balance::text, ',' ORDER BY g.id) FROM "GiftCard" g
              WHERE g."venueId" = c."venueId" AND g."customerId" = c.id AND g.status IN ('ACTIVE', 'BLOCKED') AND g.balance > 0
                AND ${esSobreDeSaldoAFavorSql('g')}),
           -- Cada paquete con lo que le queda de cada clase (Codex código r4 #1): más clases devueltas al mismo paquete cambian la huella.
           (SELECT string_agg('p' || p.id || '=' || (
                     SELECT string_agg(b.id || ':' || b."remainingQuantity"::text || ':' || b.unlimited::text, ';' ORDER BY b.id)
                     FROM "CreditItemBalance" b WHERE b."creditPackPurchaseId" = p.id), ',' ORDER BY p.id)
              FROM "CreditPackPurchase" p
              WHERE p."venueId" = c."venueId" AND p."customerId" = c.id AND p.status = 'ACTIVE'
                AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'utc'))
                AND EXISTS (SELECT 1 FROM "CreditItemBalance" b
                            WHERE b."creditPackPurchaseId" = p.id AND (b."remainingQuantity" > 0 OR b.unlimited))),
           (SELECT string_agg('o' || o.id || '=' || o."remainingBalance"::text, ',' ORDER BY o.id) FROM "Order" o
              WHERE o."venueId" = c."venueId"
                AND (o."customerId" = c.id OR EXISTS (SELECT 1 FROM "OrderCustomer" oc WHERE oc."orderId" = o.id AND oc."customerId" = c.id))
                AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o.status NOT IN ('CANCELLED', 'DELETED')
                AND ${SQL_NO_ES_COBRO_DEL_MOMENTO})
         ) AS huella
     ) x
     WHERE c.active = false
       AND (COALESCE(x.saldo, 0) > 0 OR x.paquetes > 0 OR x.cuentas > 0)
    ) f
     WHERE NOT EXISTS (
       SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = f.llave AND m.category = ${CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO}
     )
     ORDER BY f.id
     LIMIT ${FICHAS_POR_CORRIDA}`
  if (filas.length === FICHAS_POR_CORRIDA)
    logger.error(`🚨 [Casos de dinero] clientes eliminados con dinero: llenó el tope de ${FICHAS_POR_CORRIDA}; la siguiente pasada sigue`)
  return abrirCasos(
    db,
    filas.map(f => ({
      category: CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO,
      key: f.llave,
      venueId: f.venueId,
      // Lo que es de la clienta (saldo a favor); la deuda y las clases van en el detalle.
      amount: f.saldo && Number(f.saldo) > 0 ? f.saldo : null,
      expectedState: { regla: 'Una ficha eliminada no guarda saldo a favor, paquetes por usar ni cuentas por cobrar' },
      observedState: {
        customerId: f.id,
        saldoAFavor: f.saldo?.toString() ?? '0',
        paquetesConClases: f.paquetes,
        cuentasPorCobrar: f.cuentas,
        deuda: f.deuda?.toString() ?? '0',
      },
    })),
  )
}
