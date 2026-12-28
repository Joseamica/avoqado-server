/** `failure_reason` de Stripe: la devolución seguía en camino cuando el cliente reclamó el cobro a su banco. */
export const EL_CLIENTE_RECLAMO = 'charge_for_pending_refund_disputed'

/**
 * Error de Stripe que no cambia al reintentar, para ESE intento: no existe (`resource_missing`) o la cuenta conectada congelada ya
 * no da acceso (403 de permiso, `account_invalid`). 🔴 Un 401 (`StripeAuthenticationError`) NO entra: es nuestra llave de
 * plataforma, no la cuenta, y darlo por cancelado podría dejar sin revisar un intento ya cobrado.
 */
export function errorPermanenteDelIntento(err: unknown): boolean {
  const e = err as { type?: string; code?: string } | null
  return e?.code === 'resource_missing' || e?.code === 'account_invalid' || e?.type === 'StripePermissionError'
}
