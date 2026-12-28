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
import { terminalIdentityKey } from '@/utils/terminalSerial'
import { cuentasDeLaCompraBloqueadaEnTx } from '../exchanges/exchangeMarks'

const VIGENCIA_MS = 3 * 60_000
/**
 * Una por APERTURA: lo que registra una terminal no suelta lo que está abierto en otra, y un «no la abrí» quita sólo la suya, sin tener que
 * recordar cuál había antes (hz:801a9cf9:D2).
 */
let marcas: { paymentId: string; terminal: string; apertura: string; vence: number; enviada: boolean }[] = []

/** Los cobros con la marca viva; de paso olvida las vencidas (la lista no crece sin fin). */
function marcadosVivos(): string[] {
  const ahora = Date.now()
  marcas = marcas.filter(marca => marca.vence > ahora)
  return [...new Set(marcas.map(marca => marca.paymentId))]
}

/**
 * Antes de mandar el comando a la terminal (`enviada: false`, y luego `aperturaEnviada`). `apertura` es su `requestId`, para quitarla si
 * contesta que no la abrió.
 */
export function marcarDevolucionEnTerminal(paymentId: string, terminal = '', apertura = '', enviada = true): void {
  marcadosVivos()
  marcas.push({ paymentId, terminal: terminalIdentityKey(terminal), apertura, vence: Date.now() + VIGENCIA_MS, enviada })
}

/** El comando sale ahora: desde aquí cuentan sus 3 minutos y ya puede ser la que registre la terminal. */
export function aperturaEnviada(apertura: string): void {
  marcas = marcas.map(marca => (marca.apertura === apertura ? { ...marca, enviada: true, vence: Date.now() + VIGENCIA_MS } : marca))
}

/** La terminal contestó que NO abrió esa apertura, aunque conteste tarde. Cada número se manda una sola vez (`requestRefundOnTerminal`). */
export function olvidarAperturaRechazada(apertura: string): void {
  if (apertura) marcas = marcas.filter(marca => marca.apertura !== apertura)
}

/** Esa terminal ya registró la devolución: lo que queda por devolver ya la cuenta (hz:801a9cf9:D2). Sin saber cuál fue, suelta el cobro entero.
 * La que todavía no se le manda se queda: lo que registró fue otra (Codex r28). */
export function olvidarDevolucionEnTerminal(paymentId: string, terminal?: string | null): void {
  marcas = marcas.filter(
    marca => marca.paymentId !== paymentId || !marca.enviada || (!!terminal && marca.terminal !== terminalIdentityKey(terminal)),
  )
}

export function hayDevolucionEnTerminal(paymentId: string): boolean {
  return marcadosVivos().includes(paymentId)
}

/**
 * Rechaza (409, sin escribir) si la terminal está devolviendo este cobro o cualquier otro de la misma COMPRA (sus otros cobros y los de las
 * cuentas que un «Cambio» ligó con ella, `cuentasDeLaCompraBloqueadaEnTx`): el dinero sale una vez de la compra, no de cada cobro (hz:801a9cf9:D2).
 * 🔴 S10 (I1): se llama DENTRO de la transacción de dinero, bajo su candado y DESPUÉS de reconocer la llave (`db` = esa transacción):
 * una repetición contesta lo que la primera escribió, nunca este 409 mientras la primera todavía puede abonar.
 */
export async function rechazarSiLaTerminalEstaDevolviendo(
  venueId: string,
  de: { orderId: string | null; paymentId?: string },
  db: Prisma.TransactionClient,
): Promise<void> {
  // Las marcas se leen al final: esperar el candado puede tardar, y mientras tanto alguien pudo abrir la terminal (Codex r26).
  const cuentas = de.orderId ? await cuentasDeLaCompraBloqueadaEnTx(db, venueId, de.orderId) : []
  const marcados = marcadosVivos()
  if (marcados.length === 0) return
  const directo = !!de.paymentId && marcados.includes(de.paymentId)
  if (directo || (await db.payment.count({ where: { venueId, orderId: { in: cuentas }, id: { in: marcados } } })) > 0)
    throw new ConflictError(
      'La terminal está devolviendo un cobro de esta compra. Espera a que termine y revisa cuánto queda por devolver.',
      'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS',
    )
}
