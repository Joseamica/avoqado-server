import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

/**
 * hz:ddfcd1d0:D5 (B): la base niega una `Order` nueva en una sucursal con las ventas apagadas (disparador
 * `ordenSoloEnSucursalQueVende`), salvo en la transacción que declara aquí que no es una venta nueva sino:
 *  - `dinero-capturado`: el procesador ya cobró (tarjeta aprobada, aviso de Stripe o Mercado Pago). Rechazarlo no devuelve el
 *    dinero, sólo lo deja sin registro: el aprobado manda (`.claude/rules/cobro-remoto-pos-a-tpv.md`). Pasa y se avisa.
 *  - `devolucion`: una devolución siempre pasa.
 *
 * `set_config(…, true)` vale sólo para ESTA transacción: llámala dentro de `$transaction(async tx => …)`, justo antes del
 * `order.create`. Vale para UNA orden de ESTA sucursal: el disparador la gasta con la primera que deja pasar (Codex r4 #7).
 * Una sola consulta: declara y lee la marca de la sucursal. Devuelve `true` si la sucursal tiene las ventas apagadas: quien llama
 * avisa con `avisarDineroEnSucursalSinVentas` DESPUÉS del commit (la bitácora nunca va dentro de la transacción).
 */
export type MotivoSinVentaNueva = 'dinero-capturado' | 'devolucion'

type ConConsulta = Pick<Prisma.TransactionClient, '$queryRaw'>

export async function declararSinVentaNuevaEnTx(tx: ConConsulta, venueId: string, motivo: MotivoSinVentaNueva): Promise<boolean> {
  const filas = await tx.$queryRaw<Array<{ salesEnabled: boolean | null }>>`
    SELECT set_config('avoqado.orden_con_ventas_apagadas', ${`${venueId}|${motivo}`}, true) AS "declarado",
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
}
const texto = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
// La PAX 2.10.0 registra un aprobado SÓLO del chip con autorización «OFFLINE_APPROVED» y referencia «OFFLINE-<hora>»: no es
// dinero (no existe cobro offline), igual que en `esTarjetaYaCobradaEnLaTerminal` (checkPermission.middleware.ts).
const delBanco = (v: unknown) => texto(v) && !/^offline/i.test(v.trim())

/**
 * Codex r4 #1: ¿el registro trae la evidencia de que el BANCO aprobó la tarjeta? Tarjeta COMPLETED, autorización o referencia del
 * procesador (no la del chip sin banco) y afiliación. La misma que pide el permiso de «Cobrar» para una tarjeta ya cobrada.
 */
export function tarjetaConEvidenciaDelBanco(p: RegistroDeTarjeta): boolean {
  return (
    p.status === 'COMPLETED' &&
    (p.method === 'CREDIT_CARD' || p.method === 'DEBIT_CARD') &&
    (delBanco(p.authorizationNumber) || delBanco(p.referenceNumber)) &&
    (texto(p.merchantAccountId) || texto(p.blumonSerialNumber))
  )
}

/** Dinero ya cobrado por un procesador que llega a una sucursal con las ventas apagadas: se registra, y el dueño lo ve en su bitácora. */
export function avisarDineroEnSucursalSinVentas(venueId: string, detalle: Record<string, unknown>): void {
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
}

/** Fuera de una transacción (cobro a una cuenta que ya existe): ¿la sucursal tiene las ventas apagadas? Si no se sabe, `false`. */
export async function sucursalConVentasApagadas(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { salesEnabled: true } })
  return venue?.salesEnabled === false
}
