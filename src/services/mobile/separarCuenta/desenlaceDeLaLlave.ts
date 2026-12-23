// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Prisma, SeparacionDeCuenta } from '@prisma/client'
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'

/** La llave del aparato al separar (`newLocalOrderId`): opcional, para que las apps viejas sigan igual. */
export const llaveDeSepararSchema = z
  .string({ invalid_type_error: 'La llave de la cuenta nueva debe ser texto' })
  .min(8, 'La llave de la cuenta nueva es muy corta')
  .max(64, 'La llave de la cuenta nueva es muy larga')

/** Lee la llave del cuerpo de una petición; ausente = sin llave (como antes). */
export function leerLlaveDeSeparar(valor: unknown): string | undefined {
  if (valor === undefined || valor === null) return undefined
  const leida = llaveDeSepararSchema.safeParse(valor)
  if (!leida.success) throw new BadRequestError(leida.error.issues[0].message, 'SEPARAR_LLAVE_INVALIDA')
  return leida.data
}

/**
 * Lo que ya pasó con la llave de una separación (`newLocalOrderId`, el id de la cuenta nueva que generó el aparato): UN desenlace por
 * llave, venga de la llamada directa o de la cola sin red (R6-6, R6-7).
 *
 * - `aplicada`: ya se separó; quien repite recibe la respuesta guardada.
 * - `cerrada`: la cola la rechazó sin efecto; nadie la aplica después.
 * - `enCurso`: la cola la tiene reservada y todavía no termina.
 * - `null`: la llave no se ha usado.
 *
 * Dos lecturas, cada una por índice: `SeparacionDeCuenta` por `(venueId, newLocalOrderId)` (único) y la reserva SPLIT_ORDER por
 * `(venueId, localRefCreado)`. `reservaPropia`: la operación de la cola que pregunta, que no choca consigo misma. Quien decide con esto
 * debe tener el candado de la llave (`tomarLlaveDeSeparar`), o lo que lee ya cambió (`aplicada` no: nunca se des-aplica).
 */
export type DesenlaceDeLaLlave =
  | { aplicada: SeparacionDeCuenta }
  | { cerrada: { origenOrderId: string | null; origenLocalRef: string | null; itemRefs: unknown; errorCode: string; message: string } }
  | { enCurso: true }
  | null

/** Dónde guarda la fila de una separación rechazada los productos que pedía (S13); el acuse repetido no la enseña. */
export const PRODUCTOS_PEDIDOS = '__productosPedidos'

/** La tabla de la cola no guarda el texto de un rechazo (sólo su código): se repite con uno fijo que dice qué hacer. */
export const SEPARACION_YA_RECHAZADA = 'Esta separación ya se había rechazado. Revisa la cuenta y vuelve a separarla.'

export async function desenlaceDeLaLlave(
  db: Pick<Prisma.TransactionClient, 'separacionDeCuenta' | 'posSyncIntent'>,
  venueId: string,
  llave: string,
  reservaPropia?: string,
): Promise<DesenlaceDeLaLlave> {
  const aplicada = await db.separacionDeCuenta.findUnique({ where: { venueId_newLocalOrderId: { venueId, newLocalOrderId: llave } } })
  if (aplicada) return { aplicada }
  const reserva = await db.posSyncIntent.findFirst({
    where: {
      venueId,
      localRefCreado: llave,
      type: 'SPLIT_ORDER',
      status: { in: ['REJECTED', 'PROCESSING'] },
      ...(reservaPropia ? { idempotencyKey: { not: reservaPropia } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    select: { status: true, errorCode: true, origenOrderId: true, localRef: true, resultJson: true },
  })
  if (!reserva) return null
  if (reserva.status === 'PROCESSING') return { enCurso: true }
  return {
    cerrada: {
      origenOrderId: reserva.origenOrderId,
      origenLocalRef: reserva.localRef,
      itemRefs: (reserva.resultJson as Record<string, unknown> | null)?.[PRODUCTOS_PEDIDOS],
      errorCode: reserva.errorCode ?? 'OUTCOME_UNKNOWN',
      message: SEPARACION_YA_RECHAZADA,
    },
  }
}
