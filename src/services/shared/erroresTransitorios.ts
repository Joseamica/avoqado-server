import { UNICO_CUENTA_DE_LA_RESERVA } from '@/services/reservation/createOrderFromReservation'
import { esChoqueDelUnico } from '@/services/shared/turnoDeCaja'
import { isDeadlockError, isModelLockTimeoutError, isRetryableDbError } from '@/utils/serializableRetry'

/**
 * Errores que NO dicen nada del negocio: el intent offline se reintenta, nunca se pierde. El reducer de la cola
 * (`sync.mobile.service`) decide con `esErrorTransitorio`, que además lee el SQLSTATE de choque envuelto. Desde hz:5bda0b30:D3 la
 * ronda con combos es una sola transacción: ya no hay compensación aparte que decida con la lista.
 */
export const CODIGOS_TRANSITORIOS: ReadonlySet<string> = new Set([
  'VERSION_CONFLICT',
  // D25: otra caja movía las mismas comandas de cocina a la vez (`ponerComandasConSuCuenta`); anular o unir sin red se reintenta.
  'KDS_ORDER_OWNER_CHANGED',
  // hz:cf2c4372:D4: otra operación de la cola con la misma llave todavía está separando (la llamada directa contesta su 409).
  'SEPARAR_EN_CURSO',
  // Prisma / PostgreSQL transitorios: nunca deben convertirse en cuarentena.
  'P1001', // database unreachable
  'P1002', // connection timeout
  'P1008', // operation timeout
  'P1017', // connection closed
  'P2024', // connection pool timeout
  'P2028', // interactive transaction timeout (p. ej. `cancelOrder` esperando el lock de la orden con el pool saturado)
  'P2034', // transaction conflict / deadlock
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
])

/**
 * Misma derivación que el reducer: `errorCode ?? code`. Además, un error de la BASE sin código de dominio es transitorio si el
 * SQLSTATE que Prisma deja ADENTRO es de choque —40P01, 40001 o 55P03 en el `meta.code` de un `P2010` (consulta cruda) o en el
 * mensaje de un error de modelo sin código—: así sale un interbloqueo que agotó `withDeadlockRetry` (hz:381780f0:D1, Codex r4
 * #2 de D25). Un `P2010` con otro SQLSTATE (un SQL roto) sigue siendo definitivo.
 * También el choque de «una cuenta por reserva» (hz:e1c9f36f:D3, Codex r3 #2): sólo sale cuando la otra cuenta de la cita nació en ese
 * mismo instante; el reintento ya la ve y registra el dinero.
 * Y el P2003 de `Payment.terminalId` (hz:4c6cc82a:D5): borraron la terminal entre leerla y guardar el pago; el reintento lo guarda sin
 * ella, como `ON DELETE SET NULL` deja los que ya existían. Cualquier otra llave foránea sigue siendo definitiva.
 */
export function esErrorTransitorio(error: unknown): boolean {
  const e = error as { errorCode?: unknown; code?: unknown; meta?: { constraint?: unknown } } | null
  const codigo = e?.errorCode ?? e?.code
  if (typeof codigo === 'string' && CODIGOS_TRANSITORIOS.has(codigo)) return true
  return (
    e?.errorCode == null &&
    (isDeadlockError(error) ||
      isRetryableDbError(error) ||
      isModelLockTimeoutError(error) ||
      (e?.code === 'P2003' && e.meta?.constraint === 'Payment_terminalId_fkey') ||
      esChoqueDelUnico(error, UNICO_CUENTA_DE_LA_RESERVA))
  )
}
