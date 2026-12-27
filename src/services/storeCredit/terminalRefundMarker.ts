// src/services/storeCredit/terminalRefundMarker.ts
/**
 * «La terminal está devolviendo este cobro» (spec 2026-10-30-saldo-a-favor §5.5, opción 1 del founder; tarea S7).
 *
 * Abrir una devolución en la TPV no aparta el importe (`requestRefundOnTerminal`) y la terminal devuelve al banco ANTES de avisar
 * (`recordRefund`). Entre las dos, otra cajera podría pasar el mismo cobro a saldo a favor: dinero dos veces. Al mandar el comando a
 * la terminal queda una marca en memoria (3 min) y, mientras vive, el Reembolso a saldo (S4) y el Cambio a saldo (S5) de ese cobro
 * se rechazan con 409 `STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS`, sin escribir nada. Si la carrera se cuela igual (devolución desde el
 * menú de la terminal, sin el POS), el registro tardío la anota y congela el saldo (`exchangeTerminalRefund.ts`).
 * ponytail: memoria del proceso (una sola instancia, `.claude/rules/una-sola-instancia.md` punto 14); con 2 pods va a una tabla.
 */
import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { terminalIdentityKey } from '@/utils/terminalSerial'

export const VIGENCIA_MS = 3 * 60_000
/**
 * Una por APERTURA: lo que registra una terminal no suelta lo que está abierto en otra, y un «no la abrí» quita sólo la suya, sin tener que
 * recordar cuál había antes (hz:801a9cf9:D2).
 */
let marcas: { paymentId: string; terminal: string; apertura: string; vence: number; registrada: boolean }[] = []

/** Los cobros con la marca viva (`abiertas`: sólo los que la terminal todavía no registra); de paso olvida las vencidas. */
function marcadosVivos(abiertas: boolean): string[] {
  const ahora = Date.now()
  marcas = marcas.filter(marca => marca.vence > ahora)
  return [...new Set(marcas.filter(marca => !abiertas || !marca.registrada).map(marca => marca.paymentId))]
}

/** Al mandar el comando a la terminal. `apertura` es su `requestId`, para quitarla si contesta que no la abrió. */
export function marcarDevolucionEnTerminal(paymentId: string, terminal = '', apertura = ''): void {
  marcadosVivos(false)
  marcas.push({ paymentId, terminal: terminalIdentityKey(terminal), apertura, vence: Date.now() + VIGENCIA_MS, registrada: false })
}

/** La terminal contestó que NO abrió esa apertura, aunque conteste tarde. Cada número se manda una sola vez (`requestRefundOnTerminal`). */
export function olvidarAperturaRechazada(apertura: string): void {
  if (apertura) marcas = marcas.filter(marca => marca.apertura !== apertura)
}

/**
 * Esa terminal ya registró la devolución: lo que queda por devolver ya la cuenta (hz:801a9cf9:D2). Sin saber cuál fue, suelta el cobro entero.
 * 🔴 La suelta sólo para quien ya la vio: otra caja con la hoja de antes daría el mismo dinero encima, así que para ella dura los 3 minutos.
 */
export function olvidarDevolucionEnTerminal(paymentId: string, terminal?: string | null): void {
  for (const marca of marcas)
    if (marca.paymentId === paymentId && (!terminal || marca.terminal === terminalIdentityKey(terminal))) marca.registrada = true
}

export function hayDevolucionEnTerminal(paymentId: string): boolean {
  return marcadosVivos(true).includes(paymentId)
}

/**
 * Rechaza (409, sin escribir) si la terminal está devolviendo el cobro —o la RAÍZ de un crédito de cambio, de donde salió su dinero—.
 * `paymentId` para el Reembolso; `orderId` para el Cambio (sus cobros pagan la diferencia) y el reembolso repartido entre varios cobros. Sin marcas vivas, ni una consulta; con
 * marcas, dos conteos acotados por ellas.
 * 🔴 S10 (I1): se llama DENTRO de la transacción de dinero, bajo su candado y DESPUÉS de reconocer la llave (`db` = esa transacción):
 * una repetición contesta lo que la primera escribió, nunca este 409 mientras la primera todavía puede abonar.
 * `vioLasDevoluciones`: quien pide mandó las devoluciones de la cuenta que vio y ya se compararon (`exigirDevolucionesVistasEnTx`). Las apps
 * publicadas y el Cambio no las mandan.
 */
export async function rechazarSiLaTerminalEstaDevolviendo(
  venueId: string,
  de: { paymentId: string } | { orderId: string },
  db: Pick<Prisma.TransactionClient, 'payment' | 'exchangeCreditLink'> = prisma,
  vioLasDevoluciones = false,
): Promise<void> {
  const marcados = marcadosVivos(vioLasDevoluciones)
  if (marcados.length === 0) return
  const directo =
    'paymentId' in de
      ? marcados.includes(de.paymentId)
      : (await db.payment.count({ where: { venueId, orderId: de.orderId, id: { in: marcados } } })) > 0
  const porLaRaiz =
    !directo &&
    (await db.exchangeCreditLink.count({
      where: {
        venueId,
        originPaymentId: { in: marcados },
        ...('paymentId' in de ? { creditPaymentId: de.paymentId } : { creditPayment: { orderId: de.orderId } }),
      },
    })) > 0
  if (directo || porLaRaiz)
    throw new ConflictError(
      'La terminal está devolviendo este cobro. Espera a que termine y revisa cuánto queda por devolver.',
      'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS',
    )
}
