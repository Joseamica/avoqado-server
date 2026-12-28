import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

/**
 * hz:ddfcd1d0:D5 (B): la base niega una `Order` nueva y un `Payment` nuevo en una sucursal con las ventas apagadas (disparadores
 * `ordenSoloEnSucursalQueVende` y `cobroSoloEnSucursalQueVende`), salvo en la transacción que declara aquí, para UNA cuenta, que
 * no es una venta nueva sino:
 *  - `dinero-capturado`: el procesador ya cobró (tarjeta aprobada, aviso de Stripe o Mercado Pago) o la máquina de efectivo ya
 *    recibió los billetes (Codex r6 #1). Rechazarlo no devuelve el dinero, sólo lo deja sin registro: el aprobado manda
 *    (`.claude/rules/cobro-remoto-pos-a-tpv.md`). Pasa y se avisa.
 *  - `devolucion`: una devolución siempre pasa.
 *
 * `set_config(…, true)` vale sólo para ESTA transacción: llámala dentro de `$transaction(async tx => …)`, justo antes del
 * `order.create`. Vale sólo para LA orden con `orderId` (Codex r5 #4): genera antes su id (`cuid()`, v1) y crea la orden con ese
 * `id`; cualquier otra orden de la transacción se niega como siempre.
 * Una sola consulta: declara y lee la marca de la sucursal. Devuelve `true` si la sucursal tiene las ventas apagadas: quien llama
 * avisa con `avisarDineroEnSucursalSinVentas` DESPUÉS del commit (la bitácora nunca va dentro de la transacción).
 */
export type MotivoSinVentaNueva = 'dinero-capturado' | 'devolucion'

type ConConsulta = Pick<Prisma.TransactionClient, '$queryRaw'>

export async function declararSinVentaNuevaEnTx(
  tx: ConConsulta,
  venueId: string,
  orderId: string,
  motivo: MotivoSinVentaNueva,
): Promise<boolean> {
  const filas = await tx.$queryRaw<Array<{ salesEnabled: boolean | null }>>`
    SELECT set_config('avoqado.orden_con_ventas_apagadas', ${`${venueId}|${orderId}|${motivo}`}, true) AS "declarado",
           (SELECT "salesEnabled" FROM "Venue" WHERE id = ${venueId}) AS "salesEnabled"`
  return filas?.[0]?.salesEnabled === false
}

type RegistroDeTarjeta = {
  method?: string
  status?: string
  authorizationNumber?: unknown
  referenceNumber?: unknown
  merchantAccountId?: unknown
  blumonSerialNumber?: unknown
  registradoVia?: string
}
const texto = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
// La PAX 2.10.0 registra un aprobado SÓLO del chip con autorización «OFFLINE_APPROVED» y referencia «OFFLINE-<hora>»: no es
// dinero (no existe cobro offline), igual que en `esTarjetaYaCobradaEnLaTerminal` (checkPermission.middleware.ts).
const delBanco = (v: unknown) => texto(v) && !/^offline/i.test(v.trim())

/**
 * Codex r4 #1: ¿el registro trae la evidencia de que el BANCO aprobó la tarjeta? Tarjeta COMPLETED, autorización o referencia del
 * procesador (no la del chip sin banco) y afiliación. La misma que pide el permiso de «Cobrar» para una tarjeta ya cobrada.
 * Codex r5 #1: el aviso FIRMADO de AngelPay que dice APROBADO es la palabra del banco aunque no traiga `transactionId`.
 * `registradoVia: 'webhook'` sólo lo pone el servidor (el receptor de AngelPay y, con el aviso de Blumon de una venta del motor,
 * `avisoDelMotor.ts`); el esquema de la terminal no deja pasar ese campo.
 */
export function tarjetaConEvidenciaDelBanco(p: RegistroDeTarjeta): boolean {
  return (
    p.status === 'COMPLETED' &&
    (p.method === 'CREDIT_CARD' || p.method === 'DEBIT_CARD') &&
    (p.registradoVia === 'webhook' || delBanco(p.authorizationNumber) || delBanco(p.referenceNumber)) &&
    (texto(p.merchantAccountId) || texto(p.blumonSerialNumber))
  )
}

/**
 * Dinero ya cobrado por un procesador que llega a una sucursal con las ventas apagadas: se registra, y el dueño lo ve en su bitácora.
 * Llámala DESPUÉS del commit siempre que se haya declarado dinero ya cobrado, con lo que se vio dentro (`yaSeVioApagada`).
 * Codex r5 #3: si dentro se vio «prendidas», se decide con lo que dice la base ya confirmado el cobro: un apagado que se confirmó
 * entre la lectura y el commit también avisa (la orden declarada no espera al apagado). Un aviso de más (apagado justo después del
 * commit) no hace daño. Nunca rechaza: el cobro ya está guardado.
 */
export async function avisarDineroEnSucursalSinVentas(
  venueId: string,
  detalle: Record<string, unknown>,
  yaSeVioApagada: boolean,
): Promise<void> {
  try {
    if (!yaSeVioApagada && !(await sucursalConVentasApagadas(venueId))) return
    logger.warn('🚨 [VentasApagadas] Dinero ya cobrado por el procesador en una sucursal con las ventas apagadas: se registra igual', {
      venueId,
      ...detalle,
    })
    void logAction({
      venueId,
      action: 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE',
      entity: 'Venue',
      entityId: venueId,
      data: detalle as Prisma.InputJsonValue,
    })
  } catch (error) {
    logger.error('[VentasApagadas] No se pudo revisar la sucursal para el aviso del cobro ya registrado', {
      venueId,
      ...detalle,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Fuera de una transacción (cobro a una cuenta que ya existe): ¿la sucursal tiene las ventas apagadas? Si no se sabe, `false`. */
export async function sucursalConVentasApagadas(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { salesEnabled: true } })
  return venue?.salesEnabled === false
}
