import { errorDeEncargo } from '@/services/shared/cuentaDeEncargo'
import logger from '../config/logger'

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

type Operacion = { model?: string; operation: string; args: unknown; query: (args: unknown) => Promise<unknown> }

/** Va ANTES de `extensionCancellableTransactions`, para que el `tx` también traduzca. No lanza consultas propias. */
export const extensionCuentaDeEncargo = {
  name: 'cuentaDeEncargo',
  query: {
    $allOperations: ({ model, operation, args, query }: Operacion) =>
      query(args).catch(err => {
        if (!esElRechazo(err)) throw err
        // Las puertas frenan antes: si contestó la base, a una le falta su freno (o a Encargos, su permiso).
        logger.warn('[encargos] La base frenó un cambio a la cuenta de un encargo', { model, operation })
        throw errorDeEncargo()
      }),
  },
} as const
