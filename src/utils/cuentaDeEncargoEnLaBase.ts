import { esDeEncargo } from '@/services/shared/cuentaDeEncargo'

/**
 * El disparador `cuentaDeEncargoGuard` (migración 20261230100500) rechaza con P0001 «WORK_ORDER_ACCOUNT» lo que cambie por fuera la
 * cuenta de un encargo. Aquí se vuelve el mismo 400 de las puertas, venga de donde venga: por eso `$allOperations` y no una lista. SQL
 * crudo trae el código en `meta`; una operación de modelo, sólo dentro del texto.
 */
function esElRechazo(err: unknown): boolean {
  const { meta, message } = (err ?? {}) as { meta?: { code?: unknown; message?: unknown }; message?: unknown }
  return (
    (meta?.code === 'P0001' && String(meta.message).includes('WORK_ORDER_ACCOUNT')) ||
    String(message).includes('PostgresError { code: "P0001", message: "WORK_ORDER_ACCOUNT"')
  )
}

/** Va ANTES de `extensionCancellableTransactions`, para que el `tx` también traduzca. No lanza consultas propias. */
export const extensionCuentaDeEncargo = {
  name: 'cuentaDeEncargo',
  query: {
    $allOperations: ({ args, query }: { args: unknown; query: (args: unknown) => Promise<unknown> }) =>
      query(args).catch(err => {
        throw esElRechazo(err) ? esDeEncargo() : err
      }),
  },
} as const
