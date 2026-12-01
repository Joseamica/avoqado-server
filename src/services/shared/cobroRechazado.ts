// src/services/shared/cobroRechazado.ts
/**
 * 🚫 SIN USO desde el 1-dic-2026 (founder: «Sí, como Toast», hz:52819893:D10). El cobro (`order.mobile.service.ts`) ya NO marca,
 * guarda ni repite rechazos: lo que la cola reenvía como ya cobrado se registra por S1/S2 con su aviso de sobrepago. Recordar el
 * rechazo dejaba el efectivo de una respuesta perdida en el cajón fuera de Avoqado, con la mesa trabada en esa caja; ni Toast ni
 * Square rechazan dinero ya cobrado. Nunca se publicó con uso: la tabla `CobroRechazado` nace vacía y así se queda. Sólo la lee
 * `get_cash_payment_by_key` del MCP (siempre vacía). Quitar la tabla, este módulo y esa lectura es una limpieza aparte
 * (hz:52819893:D12). Lo de abajo describe cómo funcionaba.
 *
 * 🔴 hz:52819893:D6 · El servidor recuerda el efectivo EN VIVO que rechazó porque la cuenta ya no lo admitía, y repite esa respuesta
 * cuando la MISMA llave vuelve como dinero ya capturado (la cola, `isOfflineReplay`): como la idempotencia de Stripe, una llave, una
 * respuesta. Un reintento EN VIVO con esa llave se juzga con las reglas de hoy (sobre una cuenta que sigue cerrada responde lo mismo:
 * Codex r1 #3).
 *
 * El caso: CAJERA B liquida la mesa; el efectivo de CAJERA A recibe 400 «Order is already paid» (o el 409 `ORDER_BALANCE_CHANGED`) y
 * no se escribe nada. Si la app de A muere antes de borrar su apartado, el barrido lo da por cobrado y la
 * cola manda la misma llave con `isOfflineReplay`; por S1 («lo ya capturado se registra») el servidor lo registraba sobre la cuenta.
 *
 * - `queSeRecuerde`: el núcleo del cobro (`registrarAbonoEnTx`) marca SÓLO esos rechazos del cobro NUEVO (efectivo de cajón en vivo),
 *   los únicos que la cola recibiría distinto. Para una cuenta sin vales, ANTES de ellos la transacción no escribió nada. La cuenta
 *   CANCELADA no se recuerda (Codex r2 #1): se reabre con dinero ya capturado y ANDROID reusa la llave en «Reintentar».
 *   Lo NO efectivo que se rechaza en vivo sobre una venta cerrada (hz:3642d917:D6) tampoco (founder 1-dic «B»): «Sí, se cobró» lo
 *   registra por S1.
 * - `recordarRechazoEnTx`: quien llama (`payCashOrder`) guarda la fila en la MISMA transacción y la CONFIRMA (en vez de deshacerla):
 *   un reenvío que ya esperaba el candado de la cuenta la ve al entrar. Después responde el error.
 * - `repetirRechazoDeLaLlave`: bajo el candado, justo después del punto de la llave (R8), sólo para la cola: si la llave tiene COBRO,
 *   manda el cobro.
 * - Si la base falla al guardar la fila, se responde el mismo rechazo sin memoria (como antes): un 5xx haría que la app lo encolara.
 *   Si falla el COMMIT mismo, sale el 5xx de cualquier falla de la base (residual: ver el comentario en `payCashOrder`).
 *
 * ponytail: sin vigencia ni purga (la cola de la app no caduca y es una fila por rechazo en vivo, raro); purga acotada por `createdAt`
 * si algún día crece.
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { assertIdempotentPaymentOrder } from './cuentaCancelada'

const seRecuerdan = new WeakSet<object>()

/** Marca un rechazo del cobro NUEVO por el estado de la cuenta para que `payCashOrder` lo guarde. Devuelve el mismo error. */
export function queSeRecuerde<E extends AppError>(error: E): E {
  seRecuerdan.add(error)
  return error
}

export function seRecuerda(error: unknown): error is AppError {
  return error instanceof AppError && seRecuerdan.has(error)
}

/**
 * La columna de la llave mide lo mismo que `Payment.idempotencyKey`: una llave más larga nunca puede volverse cobro. VARCHAR cuenta
 * caracteres, no unidades UTF-16 de JavaScript (Codex r2 #4).
 */
const LARGO_DE_LA_LLAVE = 64
const INT4_MAX = 2_147_483_647
/** Los importes son rastro: uno que no cabe en la columna no tumba la transacción (el cuerpo del cobro es una frontera externa). */
const importeDeRastro = (cents: number): number | null => (Number.isSafeInteger(cents) && cents >= 0 && cents <= INT4_MAX ? cents : null)

export async function recordarRechazoEnTx(
  tx: Pick<Prisma.TransactionClient, 'cobroRechazado'>,
  a: { venueId: string; orderId: string; idempotencyKey: string; error: AppError; amountCents: number; tipCents: number },
): Promise<void> {
  if (Array.from(a.idempotencyKey).length > LARGO_DE_LA_LLAVE) return
  // `skipDuplicates` (ON CONFLICT DO NOTHING): dos envíos en vivo con la misma llave nunca abortan la transacción.
  await tx.cobroRechazado.createMany({
    data: [
      {
        venueId: a.venueId,
        idempotencyKey: a.idempotencyKey,
        orderId: a.orderId,
        statusCode: a.error.statusCode,
        message: a.error.message,
        code: a.error.code ?? null,
        ...(a.error.details !== undefined ? { details: a.error.details as Prisma.InputJsonValue } : {}),
        amountCents: importeDeRastro(a.amountCents),
        tipCents: importeDeRastro(a.tipCents),
      },
    ],
    skipDuplicates: true,
  })
}

/** Si la llave ya fue rechazada en vivo, lanza la MISMA respuesta (status, `message`, `code`, `details`); si no, no hace nada. */
export async function repetirRechazoDeLaLlave(
  tx: Pick<Prisma.TransactionClient, 'cobroRechazado'>,
  a: { venueId: string; orderId: string; idempotencyKey?: string | null },
): Promise<void> {
  if (!a.idempotencyKey) return
  const rechazo = await tx.cobroRechazado.findUnique({
    where: { venueId_idempotencyKey: { venueId: a.venueId, idempotencyKey: a.idempotencyKey } },
    select: { orderId: true, statusCode: true, message: true, code: true, details: true, createdAt: true },
  })
  if (!rechazo) return
  assertIdempotentPaymentOrder(rechazo, a.orderId)
  logger.warn('🧷 [COBRO] La llave ya fue rechazada en vivo: se repite la misma respuesta y no se registra nada', {
    venueId: a.venueId,
    orderId: a.orderId,
    idempotencyKey: a.idempotencyKey,
    statusCode: rechazo.statusCode,
    code: rechazo.code,
    rechazadaEn: rechazo.createdAt,
  })
  throw new AppError(rechazo.message, rechazo.statusCode, true, rechazo.code ?? undefined, rechazo.details ?? undefined)
}

/** Sólo lectura (MCP `get_cash_payment_by_key`): el rechazo en vivo de la llave, o `null`. Explica por qué esa llave no tiene dinero. */
export async function rechazoDeLaLlave(venueId: string, idempotencyKey: string) {
  // Codex r2 #3: con un pago con esa llave (de cualquier medio), manda el pago: no se habla de rechazo.
  const pago = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: { id: true },
  })
  if (pago) return null
  return prisma.cobroRechazado.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: { orderId: true, statusCode: true, code: true, message: true, amountCents: true, tipCents: true, createdAt: true },
  })
}
