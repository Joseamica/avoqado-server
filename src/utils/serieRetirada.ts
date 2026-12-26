import AppError, { ConflictError } from '../errors/AppError'

/**
 * hz:7d798c6d:D7 (founder, 25-dic, opción B): la serie de una terminal «Retirada» (la marca de robo) no vuelve a entrar, aunque la borren.
 * Lo decide la base: los disparadores `Terminal_serie_retirada_*` (migración 20261225130000) la niegan con P0001
 * «TERMINAL_SERIAL_RETIRED» en cualquier alta o cambio de serie. Este módulo traduce ese rechazo al 409 que ya leía el panel.
 *
 * Sin dependencias en ejecución salvo `AppError`: lo carga el cliente de Prisma compartido (`prismaExtensionChainGuard`).
 */
export const SERIE_DE_UNA_RETIRADA =
  'Esa serie es de una terminal retirada y está bloqueada: sólo Avoqado puede volver a darla de alta. Si la vas a usar, escríbenos a soporte.'

export const serieRetirada = () => new ConflictError(SERIE_DE_UNA_RETIRADA, 'TERMINAL_SERIAL_TAKEN')

/** ¿Este error es el rechazo del disparador? Las mismas dos formas que `esVentasApagadasDeLaBase`. */
export function esSerieRetiradaDeLaBase(err: unknown): boolean {
  if (!err || err instanceof AppError) return false
  const e = err as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } }
  if (e.code !== undefined) {
    return e.code === 'P2010' && e.meta?.code === 'P0001' && String(e.meta?.message ?? '').includes('TERMINAL_SERIAL_RETIRED')
  }
  const texto = String(e.message ?? '')
  return /PostgresError \{ code: "P0001"/.test(texto) && texto.includes('TERMINAL_SERIAL_RETIRED')
}

const traducir = ({ args, query }: { args: unknown; query: (args: any) => Promise<unknown> }) =>
  query(args).catch(err => {
    throw esSerieRetiradaDeLaBase(err) ? serieRetirada() : err
  })

/** Va ANTES de `extensionCancellableTransactions`, para que el `tx` también traduzca. No lanza consultas propias. */
export const extensionSerieRetirada = {
  name: 'serieRetirada',
  query: {
    terminal: {
      create: traducir,
      createMany: traducir,
      createManyAndReturn: traducir,
      update: traducir,
      updateMany: traducir,
      updateManyAndReturn: traducir,
      upsert: traducir,
    },
  },
} as const
