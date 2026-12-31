/**
 * La afiliación (MerchantAccount) que sale en una respuesta del panel (hz:9ec1f8a5:D5).
 *
 * Una afiliación guarda las credenciales del procesador y la llave con que AngelPay firma sus avisos de pago: con ella se
 * podría fabricar un «pago aprobado». Nunca salen al panel (ninguna pantalla las lee). La CLABE del negocio sale como
 * `****1234` (el mismo formato que la revisión de cobros listos) al personal que sólo consulta cobros o el Resumen de ventas.
 *
 * Se aplica en la respuesta y no con un omit global: el receptor de avisos de AngelPay, la terminal y el SUPERADMIN sí
 * necesitan esos campos, y si se les escapara uno los cobros dejarían de registrarse.
 */
const SECRETOS = ['credentialsEncrypted', 'angelpayWebhookSecret', 'angelpayWebhookEndpointId'] as const

// Sin espacios antes de cortar: una CLABE guardada con un espacio al final enseñaría 3 dígitos (Codex r1 de D5).
export const enmascararClabe = (clabe: unknown): unknown => {
  if (typeof clabe !== 'string') return clabe
  const digitos = clabe.replace(/\s+/g, '')
  return digitos ? `****${digitos.slice(-4)}` : clabe
}

/** Quita los secretos de una afiliación y, si `clabe` es `'enmascarada'`, deja sólo sus últimos 4. */
export function afiliacionPublica<T>(afiliacion: T, clabe: 'enmascarada' | 'completa' = 'enmascarada'): T {
  if (!afiliacion || typeof afiliacion !== 'object') return afiliacion
  const copia: Record<string, unknown> = { ...(afiliacion as Record<string, unknown>) }
  for (const campo of SECRETOS) delete copia[campo]
  if (clabe === 'enmascarada' && 'clabeNumber' in copia) copia.clabeNumber = enmascararClabe(copia.clabeNumber)
  return copia as T
}

/** Lo que el procesador le cobra a Avoqado y lo que Avoqado gana en ese cobro: sólo lo pinta la columna del SUPERADMIN (hz:20bf198f:D10). */
const GANANCIA_DE_AVOQADO = [
  'providerRate',
  'providerCostAmount',
  'providerFixedFee',
  'providerCostStructureId',
  'grossProfit',
  'profitMargin',
] as const

/** Un cobro como sale en la lista, el detalle y la edición del panel: afiliación sin secretos y, salvo al SUPERADMIN, sin la ganancia de Avoqado. */
export function cobroConAfiliacionPublica<T>(cobro: T, paraSuperadmin = false): T {
  if (!cobro || typeof cobro !== 'object') return cobro
  const c: Record<string, unknown> = { ...(cobro as Record<string, unknown>) }
  if ('merchantAccount' in c) c.merchantAccount = afiliacionPublica(c.merchantAccount)
  if (!paraSuperadmin && c.transactionCost) {
    const costo: Record<string, unknown> = { ...(c.transactionCost as Record<string, unknown>) }
    for (const campo of GANANCIA_DE_AVOQADO) delete costo[campo]
    c.transactionCost = costo
  }
  return c as T
}

/** La config de pagos de una sucursal con sus tres afiliaciones sin secretos (la CLABE se queda: es para quien configura pagos). */
export function configConAfiliacionesPublicas<T>(config: T): T {
  if (!config || typeof config !== 'object') return config
  const c: Record<string, unknown> = { ...(config as Record<string, unknown>) }
  for (const slot of ['primaryAccount', 'secondaryAccount', 'tertiaryAccount']) {
    if (c[slot]) c[slot] = afiliacionPublica(c[slot], 'completa')
  }
  return c as T
}
