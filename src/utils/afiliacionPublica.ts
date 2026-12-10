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

/** Un cobro con su afiliación pública (lista, detalle y edición del panel). */
export function cobroConAfiliacionPublica<T>(cobro: T): T {
  if (!cobro || typeof cobro !== 'object' || !('merchantAccount' in (cobro as object))) return cobro
  const c = cobro as Record<string, unknown>
  return { ...c, merchantAccount: afiliacionPublica(c.merchantAccount) } as T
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
