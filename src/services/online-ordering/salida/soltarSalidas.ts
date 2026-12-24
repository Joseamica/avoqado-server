import { OnlineOrderStatus } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { EXPIRY_BATCH_SIZE } from '../constants'
import { prepararFolioPagado, type CursorDeVencer } from '../folios.service'
import type { ReadCandidates, Reloj } from '../types'
import { porPaginas } from './ajustarSalidas'
import { esperasDeSalida, tocaPreparar } from './tocaPreparar'

/**
 * Shake al salir (hz:a5bfc2b4:D1): suelta a su hora los pedidos de salida ya pagados que esperan, también con la tienda apagada, en pausa o
 * sin plan: ya están pagados. Aquí la hora sólo ahorra abrir una transacción por cada uno que sigue esperando; la decide «aceptar» bajo el
 * candado. El devuelto completo no espera su hora: «aceptar» lo cierra sin prepararlo. Devuelve cuántos dejaron de esperar.
 */
export async function soltarSalidas(reloj: Reloj, readCandidates: ReadCandidates = read => read()): Promise<number> {
  const soltados = await porPaginas({
    readCandidates,
    leer: leerEsperando,
    llave: f => f.createdAt,
    proyectar: filas => esperasDeSalida(prisma, filas),
    ajustar: async (f, espera) => {
      if (!espera!.devuelta && !tocaPreparar(espera!, reloj())) return false
      const { outcome } = await prepararFolioPagado({ venueId: f.venueId, orderId: f.orderId, staffId: null, reloj })
      // `STALE` es que otro lo soltó antes. Cualquier otro desenlace se repite en cada pasada: que deje rastro.
      if (outcome !== 'OK' && outcome !== 'STALE') {
        logger.warn('[OnlineOrdering] no se pudo soltar un pedido de salida que ya tocaba (la siguiente pasada lo vuelve a intentar)', {
          onlineOrderId: f.id,
          venueId: f.venueId,
          outcome,
        })
      }
      return outcome === 'OK'
    },
  })
  if (soltados > 0) logger.info('[OnlineOrdering] pedidos de salida que dejaron de esperar', { count: soltados })
  return soltados
}

/** Sin clase, el mismo estado es de uno con tarjeta en línea que espera a que ella llegue: no es de aquí. */
const leerEsperando = (despues: CursorDeVencer | null) =>
  prisma.onlineOrder.findMany({
    where: {
      status: OnlineOrderStatus.AWAITING_ARRIVAL,
      salidaDeReservaId: { not: null },
      ...(despues ? { OR: [{ createdAt: { gt: despues.at } }, { createdAt: despues.at, id: { gt: despues.id } }] } : {}),
    },
    select: { id: true, venueId: true, orderId: true, salidaDeReservaId: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: EXPIRY_BATCH_SIZE,
  })
