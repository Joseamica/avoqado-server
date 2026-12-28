/**
 * hz:19df0a5a:D4: cambiar una tarifa apaga la anterior (`active: false, effectiveTo: ahora`), y un cobro de esos días al que se le
 * calcula el costo después ya no la encontraba. `aunqueApagada` la acepta SÓLO si ninguna activa cubre la fecha. Es para el costo de
 * un cobro que ya existe (`createTransactionCost`): cobrar ahora y las pantallas no la piden, o una tarifa quitada seguiría viva.
 */
export type OpcionesDeVigencia = { aunqueApagada?: boolean }
export const DE_SU_FECHA: OpcionesDeVigencia = { aunqueApagada: true }

/**
 * La versión apagada que cubría esa fecha. Sin `effectiveTo` no cuenta: no se sabe hasta cuándo rigió. De varias gana la que se apagó
 * al último, que es la que respondía por esa fecha hasta entonces: una mal capturada y corregida el mismo día no revive.
 */
export const apagadaQueRegia = <T extends object>(alcance: T, fecha: Date) => ({
  where: { ...alcance, active: false, effectiveFrom: { lte: fecha }, effectiveTo: { gte: fecha } },
  orderBy: [{ effectiveTo: 'desc' as const }, { effectiveFrom: 'desc' as const }],
})
