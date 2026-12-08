import AppError from '../errors/AppError'

/**
 * hz:ddfcd1d0:D5 (B): la base no guarda una venta nueva (`Order` con `originSystem = AVOQADO`) en una sucursal con las ventas
 * apagadas (`Venue.salesEnabled = false`): el disparador `ordenSoloEnSucursalQueVende` (migración 20261207200000) la niega con
 * P0001 «VENUE_SALES_DISABLED». Este módulo la traduce al mismo 403 que da el candado del código (`assertVenueSalesEnabled`).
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
 * Traduce el rechazo en cada escritura que puede insertar una `Order`. Va ANTES de `extensionCancellableTransactions` en
 * `prismaClient.ts`, para que el `tx` de una transacción interactiva también traduzca. No lanza consultas propias: sólo envuelve
 * la promesa de `query(args)` (freno del MCP, `prismaExtensionChainGuard`).
 */
export const extensionVentasApagadas = {
  name: 'ventasApagadas',
  query: {
    order: { create: traducir, createMany: traducir, createManyAndReturn: traducir, upsert: traducir },
  },
} as const
