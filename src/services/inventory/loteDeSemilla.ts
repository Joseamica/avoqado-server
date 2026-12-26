/**
 * El lote que siembran las semillas y los demos (E24 de «lotes con importe», hz:77bc0e80:D41, F1): un lote y su movimiento de entrada.
 *
 * `prendido` lo dice la base, leído al empezar SU transacción (`modoDeLotesEnTx`), como todo el que toca lotes.
 *  - Apagado: escribe EXACTAMENTE lo de hoy, el mismo `data` del lote y del movimiento, sin tocar las columnas nuevas.
 *  - Prendido: el lote guarda lo que le pondría la carga (`importeInicial` con los movimientos que la semilla SÍ escribe para él,
 *    o ninguno si el movimiento no lo liga), y un movimiento que es TODA la entrada del lote lleva ese mismo importe en centavos
 *    (I1). No se agrega ningún movimiento que la semilla no escriba: un lote que nace ya consumido a medias, sin el movimiento del
 *    consumo, queda con el importe de lo que le resta y I1 no cuadra contra su entrada: son datos de demo, no se «arreglan».
 *
 * `prendido` es obligatorio y sin default: quien siembra lo lee de la base una vez, al empezar, y lo pasa aquí.
 */
import type { Prisma, PrismaClient } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { importeInicial } from './importeDelLote'
import { modoDeLotesEnTx } from './modoDeLotes'

type Tx = Pick<Prisma.TransactionClient, 'stockBatch' | 'rawMaterialMovement'>

/** El lote tal como lo escribe la semilla hoy; `remainingValue` y `priceMissing` los decide `prendido`, nunca quien llama. */
export type LoteDeSemilla = Omit<
  Prisma.StockBatchUncheckedCreateInput,
  'remainingValue' | 'priceMissing' | 'initialQuantity' | 'remainingQuantity' | 'costPerUnit'
> & {
  initialQuantity: number
  remainingQuantity: number
  costPerUnit: number
}

/**
 * Su movimiento de entrada, tal como lo escribe la semilla hoy. `ligado` dice si apunta al lote (`batchId`): la apertura de un demo
 * no lo hace. El `batchId` lo pone esta función, con el id del lote que acaba de crear.
 */
export type MovimientoDeSemilla = Omit<Prisma.RawMaterialMovementUncheckedCreateInput, 'batchId' | 'quantity' | 'costImpact'> & {
  ligado: boolean
  quantity: number
  costImpact?: number | null
}

/**
 * Apagado, ninguno de los dos `create` pide las columnas nuevas (Codex r1 #1): `prisma/seed.ts` abre su PROPIO cliente, sin el omit
 * global de `src/utils/prismaClient.ts`, y el RETURNING las traería. Son las MISMAS llaves de ese omit (no se importa: crearía el
 * cliente); `loteDeSemilla.test.ts` las compara contra su texto.
 */
const SIN_EL_IMPORTE_DEL_LOTE = { remainingValue: true, priceMissing: true } as const
const SIN_EL_CREDITO_DEL_MOVIMIENTO = { cogsCredit: true, cogsCreditQuantity: true, cogsCreditAfterReversal: true } as const

export async function sembrarLote(
  tx: Tx,
  prendido: boolean,
  { lote, movimiento }: { lote: LoteDeSemilla; movimiento: MovimientoDeSemilla },
) {
  const { ligado, ...datos } = movimiento
  if (!prendido) {
    const batch = await tx.stockBatch.create({ data: lote, omit: SIN_EL_IMPORTE_DEL_LOTE })
    await tx.rawMaterialMovement.create({
      data: ligado ? { ...datos, batchId: batch.id } : datos,
      omit: SIN_EL_CREDITO_DEL_MOVIMIENTO,
    })
    return batch
  }

  const importe = importeInicial(lote, ligado ? [{ quantity: datos.quantity, costImpact: datos.costImpact ?? null }] : [])
  const batch = await tx.stockBatch.create({ data: { ...lote, remainingValue: importe, priceMissing: lote.costPerUnit === 0 } })
  // Toda la entrada del lote (su movimiento liga el lote y trae su cantidad restante): el movimiento lleva el importe del lote.
  const entrada = ligado && new Decimal(datos.quantity).equals(lote.remainingQuantity)
  await tx.rawMaterialMovement.create({
    data: ligado ? { ...datos, ...(entrada ? { costImpact: importe } : {}), batchId: batch.id } : datos,
  })
  return batch
}

/**
 * La ÚNICA puerta de una semilla o demo (F1b, requisito 5): abre su transacción, lee el modo y siembra. La espera de una carga en curso
 * cuenta contra el reloj de la transacción (5 s por omisión): aquí, hasta 2 min.
 */
export function sembrarLoteEnSuTransaccion(
  prisma: Pick<PrismaClient, '$transaction'>,
  datos: { lote: LoteDeSemilla; movimiento: MovimientoDeSemilla },
) {
  return prisma.$transaction(async tx => sembrarLote(tx, (await modoDeLotesEnTx(tx)).prendido, datos), {
    timeout: 120_000,
    maxWait: 10_000,
  })
}
