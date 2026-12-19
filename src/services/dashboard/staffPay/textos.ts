// src/services/dashboard/staffPay/textos.ts — Pago al personal (fase 3, Bloque C): las frases que comparten las rutas, el MCP y
// los servicios. Archivo aparte y sin dependencias a propósito: muchas pruebas simulan `acceso.ts` entero, y una frase que
// viviera ahí les llegaría `undefined`.

/**
 * Cómo se consigue el plan (spec fase 3 §10, decisión D3), en UN solo lugar. El precio suelto es dato de superadmin: ningún
 * texto lo escribe fijo (global-constraints, resolución 11).
 */
const conPlan = (plan: string) => `viene en el plan ${plan} o se contrata suelto por sucursal`
export const COMO_SE_CONSIGUE_EL_PLAN = conPlan('Pro')

/**
 * Ola r6 (seguimiento): con planes libres, el plan que la compra le vendería a esa sede (sin sede, la organización: sin nombre);
 * apagado o con la v1, `COMO_SE_CONSIGUE_EL_PLAN`. El candado se importa al llamar: este archivo sigue sin dependencias al cargarse.
 */
export async function comoSeConsigueElPlan(venueId?: string): Promise<string> {
  const { fraseDelCandado } = await import('@/mcp/planGate')
  return fraseDelCandado('SERVICE_PAY', venueId, {
    conPlan,
    retirada: 'ya no se incluye en los planes; se contrata suelto por sucursal',
    escribenos: 'no viene en un plan que puedas contratar hoy: escríbenos o contrátalo suelto por sucursal',
    sinNombre: 'viene en los planes de pago o se contrata suelto por sucursal',
  })
}
