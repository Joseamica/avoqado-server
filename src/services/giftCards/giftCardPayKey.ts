// src/services/giftCards/giftCardPayKey.ts
/**
 * La llave de un cobro con saldo (1b, Q91 y Q94). La usan `pay-gift-card` (S2) y `pay-new-order` (S2b) con la MISMA llave de
 * candado: una llave de Payment es única por negocio entre las dos rutas.
 *  - Q91: un solo envío por llave a la vez. El candado de la llave es LO PRIMERO de la transacción; con él puesto se vuelve a
 *    buscar el cobro de la llave y se lee la hora de la base. Un reintento espera al primer envío y recibe su cobro, o los dos
 *    se rechazan igual.
 *  - Q91: un rechazo definitivo queda sellado 10 min para esa llave: otro envío en ese lapso recibe el MISMO rechazo, aunque
 *    el saldo haya cambiado.
 *  - D26 (hz:a029cb6b): un cobro en duda se CIERRA en la base (`cerrarLlaveDeCobro`); cerrado, ningún envío de esa llave cobra.
 *  - Q94: lo que NO se sella (se reintenta con la misma llave) es la tabla del contrato del índice, tal cual.
 *
 * ponytail: el sello es un Map en memoria de UNA instancia (sin Redis, `.claude/rules/una-sola-instancia.md`, punto 10); con varias
 * instancias, una tabla (venueId, llave, respuesta, venceEn) leída y escrita bajo el mismo candado.
 */
import { createHash } from 'crypto'
import type { Prisma } from '@prisma/client'
import AppError, { DescuentoDeCuentaSinPermisoError, GerenteQueAutorizoNoActivoError } from '@/errors/AppError'
import { GiftCardError } from './giftCardErrors'

export const SELLO_DE_RECHAZO_MS = 10 * 60_000

/**
 * Q94: la tabla «Rechazos que se reintentan con la misma llave (Q94)» del contrato del índice, tal cual (sus filas con
 * `code`; las demás —sin respuesta, 5xx, 429— las cubre la regla de `sellarSiEsDefinitivo`). Cambiar esta lista es cambiar
 * esa tabla y las dos apps.
 */
export const CODIGOS_REINTENTABLES: readonly string[] = ['ORDER_PAYMENT_CONFLICT', 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE']

const sellos = new Map<string, { error: AppError; venceEn: number }>()
const claveDe = (venueId: string, llave: string) => `${venueId}:${llave}`

export interface LlaveTomada {
  cobroPrevioId: string | null
  /** La hora de la base leída YA con el candado de la llave (`clock_timestamp()`, no `now()`). */
  ahora: Date
}

const candadoDeLaLlave = (tx: Prisma.TransactionClient, venueId: string, llave: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'giftpay:' + venueId + ':' + llave}))`

const cobroDeLaLlave = (tx: Prisma.TransactionClient, venueId: string, llave: string) =>
  tx.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } }, select: { id: true } })

/**
 * hz:a029cb6b:D26: el cierre de una llave vive en la BASE (Codex r2 #1: en memoria se perdía al reiniciar o con dos procesos durante un
 * despliegue). Una fila de `PosSyncIntent`, que ya es única por negocio y llave; sin vencimiento. No es un intent de la cola sin red: guarda
 * la HUELLA de la llave, nunca la llave (Codex r3 #3: un efectivo de la cola con esa misma llave saldría «ya registrado» sin cobrarse).
 */
export const TIPO_CIERRE_DE_LLAVE = 'GIFT_PAY_CLOSED'
const huellaDelCierre = (llave: string) => createHash('sha256').update(`${TIPO_CIERRE_DE_LLAVE}:${llave}`).digest('base64url')
const cierreDeLaLlave = (tx: Prisma.TransactionClient, venueId: string, llave: string) =>
  tx.posSyncIntent.findFirst({ where: { venueId, idempotencyKey: huellaDelCierre(llave) }, select: { id: true } })
const cobroCerrado = () => new GiftCardError('GIFT_CARD_PAYMENT_CLOSED', 'Este cobro se cerró sin cobrarse. Cobra otra vez.', 409)

/**
 * LO PRIMERO dentro de la `$transaction`: (1) el candado de la llave —un segundo envío espera aquí a que el primero confirme o
 * se deshaga (≤ 15 s, `ORDER_LOCK_WAIT_BUDGET`); orden de candados: llave → Order → sobre → turno—; (2) el cobro de la llave;
 * (3) sin cobro y con sello vigente, el MISMO error sellado; (4) la hora de la base. `clock_timestamp()` y no `now()`: `now()`
 * es la hora en que EMPEZÓ la transacción, antes de esperar el candado. Se compara en JS, nunca contra una columna en SQL.
 */
export async function tomarLlaveDeCobro(tx: Prisma.TransactionClient, venueId: string, llave: string): Promise<LlaveTomada> {
  await candadoDeLaLlave(tx, venueId, llave)
  const previo = await cobroDeLaLlave(tx, venueId, llave)
  if (!previo) {
    const sellado = rechazoSellado(venueId, llave)
    if (sellado) throw sellado
    if (await cierreDeLaLlave(tx, venueId, llave)) throw cobroCerrado()
  }
  const [reloj] = await tx.$queryRaw<Array<{ ms: bigint }>>`SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`
  return { cobroPrevioId: previo?.id ?? null, ahora: new Date(Number(reloj.ms)) }
}

/**
 * En el `catch` del cuerpo de la transacción, ANTES de relanzar (el candado sigue puesto). Sella SÓLO un `AppError` 4xx distinto
 * de 429, con `code` y fuera de `CODIGOS_REINTENTABLES` (lista blanca de reintentables, no lista de excepciones). Guarda el MISMO
 * objeto de error (el manejador global responde igual: `code`, `message` y detalles). Ya sellada, no alarga el plazo.
 */
export function sellarSiEsDefinitivo(venueId: string, llave: string, err: unknown, ahoraMs: number = Date.now()): void {
  if (!(err instanceof AppError) || typeof err.code !== 'string' || !err.code) return
  if (err.statusCode < 400 || err.statusCode >= 500 || err.statusCode === 429) return
  if (CODIGOS_REINTENTABLES.includes(err.code)) return
  // D6 · B (hz:1d10e3f9:D6, Codex B r1 #1): el «falta permiso» del descuento de cuenta lo da el escritor y se resuelve con el PIN del
  // gerente y la MISMA llave (el controlador repite el cobro con él), así que nunca se sella. Tampoco el PIN que ya gastó otra venta:
  // se pide otro y se repite. Las apps no cambian: es el 403 de siempre.
  if (err instanceof DescuentoDeCuentaSinPermisoError || err.code === 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION') return
  // B v2 (Codex código r2 #5): el gerente del PIN de D4 ya no está activo; se repite con el de otro gerente y la MISMA llave.
  if (err instanceof GerenteQueAutorizoNoActivoError) return
  if (rechazoSellado(venueId, llave, ahoraMs)) return
  for (const [clave, sello] of sellos) if (sello.venceEn <= ahoraMs) sellos.delete(clave)
  sellos.set(claveDe(venueId, llave), { error: err, venceEn: ahoraMs + SELLO_DE_RECHAZO_MS })
}

/**
 * 🔴 DINERO. hz:a029cb6b:D26: CIERRA la llave de un cobro en duda. Con el candado de la llave (espera al envío que esté a la mitad), si no
 * hay cobro guarda su cierre en la base: el primer envío, si llega después, ya no cobra. `true` = cerrada; `false` = ya se cobró.
 * Sin esto, «no encontré el cobro» no prueba que no se vaya a cobrar. El candado se suelta al confirmar: quien espera ya ve el cierre.
 */
export async function cerrarLlaveDeCobro(
  tx: Prisma.TransactionClient,
  venueId: string,
  llave: string,
  staffId: string | null,
): Promise<boolean> {
  await candadoDeLaLlave(tx, venueId, llave)
  if (await cobroDeLaLlave(tx, venueId, llave)) return false
  if (!(await cierreDeLaLlave(tx, venueId, llave)))
    await tx.posSyncIntent.create({
      data: {
        venueId,
        deviceId: TIPO_CIERRE_DE_LLAVE,
        staffId,
        type: TIPO_CIERRE_DE_LLAVE,
        idempotencyKey: huellaDelCierre(llave),
        status: 'ACKED',
      },
    })
  return true
}

/** El error sellado de la llave, o `null` (borra el vencido al leerlo). */
export function rechazoSellado(venueId: string, llave: string, ahoraMs: number = Date.now()): Error | null {
  const clave = claveDe(venueId, llave)
  const sello = sellos.get(clave)
  if (!sello) return null
  if (sello.venceEn <= ahoraMs) {
    sellos.delete(clave)
    return null
  }
  return sello.error
}

/** Sólo para pruebas. */
export function reiniciarSellosParaPruebas(): void {
  sellos.clear()
}

/** Sólo para pruebas: cuántas llaves hay selladas (vigentes o no purgadas). */
export function tamanoDeSellosParaPruebas(): number {
  return sellos.size
}
