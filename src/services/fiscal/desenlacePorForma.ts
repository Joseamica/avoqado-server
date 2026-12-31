import { PROCESANDO } from './cfdi.service'
import type { IssueGlobalResult, ResultadoPorForma } from './cfdiGlobal.service'
import { NOMBRE_FORMA_SAT } from './satCatalog'
import { textoDeTimbreEnDuda, timbreEnDuda } from './timbreEnDuda'

/**
 * hz:eebc2dd4:D2: cómo terminó un periodo que sale en una factura por forma de pago, en llano. Lo contestan igual el panel (sus dos botones) y
 * el asistente.
 */
export type GlobalPorForma = IssueGlobalResult & { porForma: ResultadoPorForma[] }
export const salioPorForma = (r: IssueGlobalResult): r is GlobalPorForma => !!r.porForma?.length
export const EN_PROCESO = 'Se está emitiendo; intenta en un minuto'
export const nombreDeLaForma = (forma: string): string => NOMBRE_FORMA_SAT[forma] ?? forma

/** Por qué una no salió (null si salió). Nunca el error crudo de una en duda. */
export function motivoDeLaForma(r: ResultadoPorForma): string | null {
  if (r.status === 'STAMPED') return null
  if (r.status === 'STAMP_FAILED')
    return timbreEnDuda(r.cfdi) ? textoDeTimbreEnDuda('la factura global') : (r.cfdi?.lastError ?? 'El PAC rechazó el timbrado.')
  if (r.reason === PROCESANDO) return EN_PROCESO
  return r.reason ?? r.reasons?.join(' ') ?? 'No se pudo generar.'
}

export function desenlacePorForma(r: GlobalPorForma) {
  const faltan = r.porForma.filter(f => f.status !== 'STAMPED')
  // Lo que detuvo al periodo entero (p. ej. el año) sin que falte ninguna de las que ya tenían factura.
  const delPeriodo = r.status !== 'STAMPED' && !faltan.length ? [r.reason ?? r.reasons?.join(' ') ?? 'No se pudo generar.'] : []
  return {
    /** Las timbradas AHORA: sólo éstas se auditan y se dicen como nuevas. */
    salieron: r.porForma.filter(f => f.status === 'STAMPED' && !f.yaTimbrada),
    reasons: [...faltan.map(f => `${nombreDeLaForma(f.forma)}: ${motivoDeLaForma(f)}`), ...delPeriodo],
    enProceso: faltan.length > 0 && faltan.every(f => f.reason === PROCESANDO),
    /** Todas las que faltan esperan la respuesta del PAC: no es un rechazo. */
    enDuda: faltan.length > 0 && faltan.every(f => f.status === 'STAMP_FAILED' && timbreEnDuda(f.cfdi)),
  }
}

/** El CFDI_GLOBAL_ISSUED de una de ellas. */
export const auditoriaDeLaForma = (r: GlobalPorForma, f: ResultadoPorForma, emisorId: string) => ({
  action: 'CFDI_GLOBAL_ISSUED',
  entity: 'Cfdi',
  entityId: f.cfdi.id as string,
  data: {
    emisorId,
    period: r.period ? `${r.period.meses}/${r.period.anio}` : null,
    count: f.candidateCount ?? 0,
    uuid: f.cfdi.uuid,
    formaPago: f.forma,
    excluidas: r.excluidas ?? {},
    ajustes: f.cfdi.entrada?.ajustes ?? [],
    complementariaDe: f.cfdi.entrada?.complementariaDe ?? null,
  },
})
