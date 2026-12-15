import { motivoPinNuevoInvalido } from '@/schemas/common/pin.schema'

/** YES: hay uno y no hay duda de cuál · SEVERAL: usa uno distinto en cada sucursal, hay que escribirlo · NO: no tiene (o ya no vale). */
export type KeepsPin = 'YES' | 'SEVERAL' | 'NO'

/**
 * «Conserva su PIN» (hz:c2c36bfb:D1): qué PIN le queda a alguien en la sucursal `destVenueId` si al darle acceso no se escribe uno.
 * `fichas` = las suyas en ESTA organización; `suspendida` = apagada por el tope del plan, que guarda su PIN a propósito para cuando
 * regrese (seatReconciliation): cuenta en el destino, y en otra sucursal sólo si hoy no usa ninguno. Orden: el que ya tiene ahí (sin `pin`: no se toca la ficha) → el de la sucursal de donde
 * viene la terminal → el único que usa en todas. Con varios distintos no se adivina: entraría con uno que no es el que teclea.
 * `pin: ''` = sin PIN, explícito: si su ficha del destino estaba apagada, no revive el viejo. Uno de 8 ya no se guarda en ningún lado.
 */
export function pinQueConserva(
  fichas: Array<{ venueId: string; pin: string | null; active: boolean; suspendida?: boolean }>,
  destVenueId: string,
  sourceVenueId?: string,
): { keepsPin: KeepsPin; pin?: string } {
  const conPin = fichas.filter(f => f.pin && (f.active || f.suspendida))
  if (conPin.some(f => f.venueId === destVenueId)) return { keepsPin: 'YES' }
  const deHoy = conPin.filter(f => f.active)
  const vigentes = deHoy.length > 0 ? deHoy : conPin
  const origen = sourceVenueId ? vigentes.find(f => f.venueId === sourceVenueId) : undefined
  const distintos = [...new Set((origen ? [origen] : vigentes).map(f => f.pin as string))]
  if (distintos.length > 1) return { keepsPin: 'SEVERAL' }
  const [pin] = distintos
  return pin && !motivoPinNuevoInvalido(pin) ? { keepsPin: 'YES', pin } : { keepsPin: 'NO', pin: '' }
}
