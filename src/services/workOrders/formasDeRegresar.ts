// Por dónde se puede regresar un abono. Lo lee la ficha y lo obedece «Regresar» (`devolver.service.ts`): no se ofrece algo que se rechaza.
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { decidirDestinoDelReembolso, esTenderDeSaldo, type DecisionDelReembolso } from '@/services/shared/destinoDelReembolso'
import { devolverConEfectivo, type CobroParaDevolver } from '@/services/tpv/terminalRefundTarget'
import type { ComoSeRegresa } from './tipos'

/** Por dónde saldría: sin decirlo (`undefined`) es por donde entró. */
export const medioDe = (cobro: CobroParaDevolver, how: ComoSeRegresa) => devolverConEfectivo(cobro, how === 'SAME' ? undefined : how)

/** La misma regla que las demás puertas, ya dicho que viene de Encargos. */
export const decidir = (cobro: CobroParaDevolver, how: ComoSeRegresa): DecisionDelReembolso =>
  decidirDestinoDelReembolso({
    entrada: 'PANEL',
    origen: cobro.cashMachineRef ? 'MAQUINA' : 'ORDINARIO',
    medio: medioDe(cobro, how),
    esCreditoDeCambio: isExchangeCreditTenderKind(cobro.tenderSystemKind),
    esSaldo: esTenderDeSaldo(cobro.tenderSystemKind),
    cobro,
    viaEncargo: true,
  })

export const pideSacarEfectivo = (d: DecisionDelReembolso) => d.admitido && d.permisoRequerido === 'payments:refund-to-cash'

/** Las formas que se ofrecen para regresar un abono. «Igual que pagó» no se repite si ya está por su nombre. */
export const formasDeRegresar = (cobro: CobroParaDevolver, sacarEfectivo: boolean): ComoSeRegresa[] =>
  (['CASH', 'BANK_TRANSFER', 'SAME'] as const).filter(how => {
    if (how === 'SAME' && (['CASH', 'BANK_TRANSFER'] as const).some(otra => medioDe(cobro, otra) === medioDe(cobro, 'SAME'))) return false
    const d = decidir(cobro, how)
    return d.admitido && (sacarEfectivo || !pideSacarEfectivo(d))
  })
