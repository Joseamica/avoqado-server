import type { DepositoRecibido, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { abrirCasos } from './abrirCasos'
import { CASO, casoDeAbonoSinAplicar, llaveDeAbonoSinAplicar } from '@/services/depositos/depositos.service'

/**
 * Planes libres C2: el ÚNICO que abre el caso de un abono SPEI comprobado que lleva más de 24 h sin destino (`SPEI_SIN_APLICAR`, llave
 * `spei-sin-aplicar:<depositoId>`, por abono). Lo cierra `darDestino` al darle destino; ningún otro camino abre ni cierra estos casos.
 *
 * Los que ya tienen caso salen ANTES del tope (r10 #2): la siguiente pasada sigue con los que faltan. `FOR UPDATE SKIP LOCKED` lo ordena
 * con `darDestino`, que toma la misma fila: o el caso nace y `darDestino` lo cierra, o el abono ya tiene destino y aquí no se ve.
 */
export const ABONOS_POR_CORRIDA = 200
export const LIMITE_DE_ABONOS_SIN_APLICAR_MS = 20_000

export async function abrirCasosDeAbonosSinAplicar(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_ABONOS_SIN_APLICAR_MS}`)
      return abrirCasosDeAbonosSinAplicarEn(db)
    },
    { timeout: LIMITE_DE_ABONOS_SIN_APLICAR_MS + 5_000, maxWait: 10_000 },
  )
}

type Fila = Pick<
  DepositoRecibido,
  | 'id'
  | 'venueId'
  | 'montoCents'
  | 'bancoEmisor'
  | 'clave'
  | 'fechaOperacion'
  | 'createdAt'
  | 'registradoEnIntentoId'
  | 'registradoEnPedidoId'
>

export async function abrirCasosDeAbonosSinAplicarEn(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>) {
  const filas = await db.$queryRawUnsafe<Fila[]>(
    `SELECT d.id, d."venueId", d."montoCents", d."bancoEmisor", d.clave, d."fechaOperacion", d."createdAt",
            d."registradoEnIntentoId", d."registradoEnPedidoId"
     FROM "DepositoRecibido" d
     WHERE d.destino = 'SIN_APLICAR'
       AND d."createdAt" < (now() AT TIME ZONE 'utc') - interval '24 hours'
       AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $1 || d.id AND m.category = $2)
     ORDER BY d."createdAt", d.id
     LIMIT ${ABONOS_POR_CORRIDA}
     FOR UPDATE OF d SKIP LOCKED`,
    llaveDeAbonoSinAplicar(''),
    CASO.SIN_APLICAR,
  )
  if (filas.length === ABONOS_POR_CORRIDA)
    logger.error(`🚨 [Casos de dinero] abonos SPEI sin aplicar: llenó el tope de ${ABONOS_POR_CORRIDA}; la siguiente pasada sigue`)
  return abrirCasos(
    db,
    filas.map(f => casoDeAbonoSinAplicar(f)),
  )
}
