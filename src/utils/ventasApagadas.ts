import type { Prisma } from '@prisma/client'
import AppError from '../errors/AppError'

/**
 * hz:ddfcd1d0:D5 (B): la base no guarda una venta nueva (`Order` con `originSystem = AVOQADO`) ni un cobro nuevo (`Payment`) en una
 * sucursal con las ventas apagadas (`Venue.salesEnabled = false`): los disparadores `ordenSoloEnSucursalQueVende` (migración
 * 20261207200000) y `cobroSoloEnSucursalQueVende` (20261208120000) los niegan con P0001 «VENUE_SALES_DISABLED». Este módulo la traduce al mismo 403 que da el candado del código (`assertVenueSalesEnabled`).
 *
 * Sin dependencias en ejecución salvo `AppError`: lo carga el cliente de Prisma compartido (`prismaExtensionChainGuard`).
 */
export const VENUE_SALES_DISABLED = 'VENUE_SALES_DISABLED'

/** ¿Este error es el rechazo del disparador? Mismas dos formas que `esProductoConVentas`: P2010 (SQL crudo) o el texto de Postgres. */
export function esVentasApagadasDeLaBase(err: unknown): boolean {
  if (!err || err instanceof AppError) return false
  const e = err as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } }
  if (e.code !== undefined) {
    return e.code === 'P2010' && e.meta?.code === 'P0001' && String(e.meta?.message ?? '').includes(VENUE_SALES_DISABLED)
  }
  const texto = String(e.message ?? '')
  return /PostgresError \{ code: "P0001"/.test(texto) && texto.includes(VENUE_SALES_DISABLED)
}

/**
 * El 403 de siempre (mismo estado, código y forma que `assertVenueSalesEnabled`). Sin el nombre de la sucursal: aquí no se puede
 * consultar (la extensión no lanza consultas propias) y el candado del código, que sí lo dice, responde antes en los caminos de hoy.
 */
export function comoErrorDeVentasApagadas(err: unknown): unknown {
  if (!esVentasApagadasDeLaBase(err)) return err
  return new AppError('Esta sucursal no está habilitada para registrar ventas', 403, true, VENUE_SALES_DISABLED)
}

type Escritura = { args: unknown; query: (args: any) => Promise<unknown> }

const traducir = ({ args, query }: Escritura) =>
  query(args).catch(err => {
    throw comoErrorDeVentasApagadas(err)
  })

/**
 * Traduce el rechazo en cada escritura que puede insertar una `Order` o un `Payment`. Va ANTES de `extensionCancellableTransactions` en
 * `prismaClient.ts`, para que el `tx` de una transacción interactiva también traduzca. No lanza consultas propias: sólo envuelve
 * la promesa de `query(args)` (freno del MCP, `prismaExtensionChainGuard`).
 */
export const extensionVentasApagadas = {
  name: 'ventasApagadas',
  query: {
    order: { create: traducir, createMany: traducir, createManyAndReturn: traducir, upsert: traducir },
    // B del cobro (8-dic): el disparador `cobroSoloEnSucursalQueVende` (migración 20261208120000) niega también el cobro nuevo.
    payment: { create: traducir, createMany: traducir, createManyAndReturn: traducir, upsert: traducir },
  },
} as const

/**
 * hz:ddfcd1d0:D5 (Codex r7 #5): la misma revisión que el disparador de `Order` (migración 20261207200000), para un cobro sobre una cuenta
 * que YA existe: no inserta `Order`, así que el disparador no lo ve. Va dentro de la transacción que escribe el cobro y con el mismo
 * candado, así que o el cobro termina antes de que se apaguen las ventas (apagar lo espera), o ya las lee apagadas.
 */
export async function assertVenueSalesEnabledInTx(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string): Promise<void> {
  const nivel = (await tx.$queryRaw<{ nivel: string }[]>`SELECT current_setting('transaction_isolation') AS nivel`)?.[0]?.nivel
  const filas =
    nivel === 'read committed'
      ? (await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'ventas-de-la-sucursal:' + venueId}, 0))::text`,
        await tx.$queryRaw<{ vende: boolean }[]>`SELECT "salesEnabled" AS vende FROM "Venue" WHERE id = ${venueId}`)
      : await tx.$queryRaw<
          { vende: boolean }[]
        >`SELECT "salesEnabled" AS vende FROM "VenueSalesSwitch" WHERE "venueId" = ${venueId} FOR SHARE`
  if (filas?.[0]?.vende === false) {
    throw new AppError('Esta sucursal no está habilitada para registrar ventas', 403, true, VENUE_SALES_DISABLED)
  }
}
