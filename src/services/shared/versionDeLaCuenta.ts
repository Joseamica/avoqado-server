/**
 * La versión de la cuenta (`Order.version`) — hz:e313e873:D1.
 *
 * La TPV manda la versión que vio al agregar, quitar o anular productos, y el SERVIDOR rechaza la acción si la cuenta ya cambió.
 * Para que esa revisión no tenga fuga, la versión debe cambiar cuando cambia lo que el mesero ve y decide. Dos piezas:
 *
 * - `subirVersionDeLaCuenta`: para un escritor que cambia la cuenta SIN tocar su fila (p. ej. retirar un renglón de delivery).
 *   Sube la versión una vez. Llámala sólo con la cuenta YA apartada por el camino que llama: así no cambia el orden de candados
 *   (cuenta → renglones/pagos) que ya sigue el resto del SERVIDOR.
 * - `declararVersionPropia`: para una operación que ya compara y sube la versión ella misma. Declara la cuenta como suya dentro de
 *   su transacción, y el disparador de la base («cuenta con marca», Parte 3 de D1) no la toca. Va ANTES de la primera escritura
 *   vigilada de esa cuenta, dentro del callback de cada intento (un reintento vuelve a declararla).
 *
 * La marca es una variable local de la transacción (`set_config(..., true)`): termina con el COMMIT o el ROLLBACK y nunca queda
 * pegada a la conexión del pool. El mismo nombre lo lee el disparador en SQL: no lo cambies sin cambiar la migración.
 */
import { Prisma } from '@prisma/client'
import { NotFoundError } from '../../errors/AppError'

export const MARCA_VERSION_DE_LA_CUENTA = 'avoqado.version_la_maneja'

export async function subirVersionDeLaCuenta(tx: Prisma.TransactionClient, cuenta: { venueId: string; orderId: string }): Promise<number> {
  const filas = await tx.$queryRaw<Array<{ version: number }>>`
    UPDATE "Order" SET version = version + 1
    WHERE id = ${cuenta.orderId} AND "venueId" = ${cuenta.venueId}
    RETURNING version`
  if (filas.length === 0) throw new NotFoundError('Order not found')
  return filas[0]!.version
}

export async function declararVersionPropia(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT set_config(${MARCA_VERSION_DE_LA_CUENTA},
                      coalesce(current_setting(${MARCA_VERSION_DE_LA_CUENTA}, true), '') || ',' || ${orderId}, true)`
}
