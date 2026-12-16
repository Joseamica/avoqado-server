// src/services/shared/nombreDelPago.ts

type PagoConNombre = { method: string; tenderLabel?: string | null; externalSource?: string | null }

/**
 * hz:89bb2e77:D1: cómo se llama la forma de pago en el ticket del cliente. Manda el nombre del catálogo. Sin catálogo, el POS guarda la
 * tarjeta de otra terminal como `OTHER` con este `externalSource`: sale con el texto de su botón. Cualquier otro `externalSource` es texto
 * interno («Conciliación turno noche») o un código (`UBER_EATS`, `DASHBOARD_MANUAL`) y no va al papel (Codex r6 #2).
 */
export const nombreDelPago = (p: PagoConNombre): string | null =>
  p.tenderLabel?.trim() || (p.method === 'OTHER' && p.externalSource === 'Tarjeta (terminal externa)' ? 'Tarjeta (otra terminal)' : null)

/**
 * hz:86fd7984:D1: el nombre que congela el recibo digital, o nada. Sólo cuando el método es `OTHER`, que por sí solo no le dice nada al
 * cliente; los demás ya tienen su nombre traducido y la máquina de efectivo (`CASH` · «Efectivo · máquina») sigue diciendo «Efectivo».
 * Lo usan los dos generadores del recibo, para que `dataSnapshot.payment` tenga UN solo contrato, y `list_payments` del MCP.
 */
export function nombreEnElRecibo(p: PagoConNombre): { tenderLabel?: string } {
  const nombre = p.method === 'OTHER' ? nombreDelPago(p) : null
  return nombre ? { tenderLabel: nombre } : {}
}
