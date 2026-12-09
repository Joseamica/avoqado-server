/**
 * hz:fa9494ad:D1 · Al cancelar una reserva (clase o mesa) con su anticipo por pagar, la liga de Stripe se vence en ese momento: la
 * clienta ya no puede pagar lo que se canceló. Sin esperar a Stripe: la respuesta de «Cancelar» no se alarga ni puede quedar en duda
 * por esto. Si Stripe no contesta, queda lo de hoy: un pago tardío se devuelve solo (`cobroDelDeposito`).
 * Reusa `vencerLaLiga` de D7 (plazo de 10 s; nunca lanza). Las citas por pagar de D7 tienen su propio camino.
 */
import logger from '@/config/logger'

export interface ReservaConLiga {
  id: string
  venueId: string
  depositStatus: string | null
  checkoutSessionId: string | null
  ecommerceMerchantId: string | null
}

export function vencerLigasAlCancelar(reservas: ReservaConLiga[]): void {
  const porVencer = reservas.filter(r => r.depositStatus === 'PENDING' && r.checkoutSessionId && r.ecommerceMerchantId)
  if (porVencer.length === 0) return
  // Una por una (Codex r2 de D1): una clase con muchas reservas por pagar no ocupa la base de golpe mientras corren sus devoluciones.
  void (async () => {
    const { vencerLaLiga } = await import('@/services/reservation/citaPorPagar.service')
    for (const r of porVencer) {
      await vencerLaLiga({ id: r.id, venueId: r.venueId, ecommerceMerchantId: r.ecommerceMerchantId! }, r.checkoutSessionId!)
    }
  })().catch(err => logger.warn('[RESERVA CANCELADA] No se pudo pedir el vencimiento de la liga', { err: err?.message }))
}
