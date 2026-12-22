/**
 * Planes libres (D8, parada 10 (a), 15-dic-2026): con `Venue.conContratosNuevos` en «no» (hoy, todos), ningún lector compartido hace una
 * consulta nueva antes de una decisión clásica: una lectura de más antes de mirar la hora cambia el resultado de un plan, un plazo o una
 * invitación que vence en ese instante (Codex b1b r29 #1, r30 #1 y #2).
 *
 * Por eso quien lee contratos nuevos fuera de `planesLibres/` está en esta lista con su razón. Uno nuevo: trae la marca en la consulta
 * del negocio que el camino ya hace y pregunta sólo con «sí»; después agrégalo aquí.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.resolve(__dirname, '../../../src')
const LECTORES =
  /\b(contratosNuevosQueMandan|hayObligacionLocal|exigirSinObligacionLocal|planQueManda|estadosDelPlanPorLote|exigirQueNingunPrepagoLaTraiga|seleccionPorAplicar|contratoLocal\.(?:findFirst|findMany|findUnique|count|groupBy))\(/g

/** `marca`: sólo con `conContratosNuevos`. `soloPlanesLibres`: el camino entero es nuevo. */
const REVISADOS: Record<string, { veces: number; porque: 'marca' | 'soloPlanesLibres' }> = {
  'services/access/basePlan.service.ts': { veces: 1, porque: 'marca' },
  'services/access/seatCap.service.ts': { veces: 2, porque: 'marca' },
  'services/access/autorizarObligacionNueva.ts': { veces: 1, porque: 'marca' },
  // C1: la selección del contrato LOCAL que dio el tope (r9 #6), que sólo existe con la marca. (`laEleccionSigueVigente` lee lo pagado
  // con `pagadoHastaDelNegocio`, de planesLibres/, sólo con una elección `ligadaA`, que escribe únicamente «Quitar tarjeta» de planes
  // libres: la bajada clásica sale antes de consultar.)
  'services/dashboard/seatReconciliation.service.ts': { veces: 2, porque: 'marca' },
  // C1 (r14 #1): cotizar y aceptar no venden una suelta que un prepago ya pagado trae (r19 #2).
  'services/launchCampaigns/hybridPurchase.service.ts': { veces: 2, porque: 'marca' },
  // «Tu plan» (la segunda es el detalle del contrato que ya ganó) y el SUPERADMIN: si la consulta de más fallara, fallaría lo de hoy (r31 #1).
  'services/dashboard/planState.service.ts': { veces: 2, porque: 'marca' },
  'services/dashboard/superadmin.service.ts': { veces: 2, porque: 'marca' },
  // Ola 7: `recalcularTrasElClasico` ya no pregunta por un contrato local vivo (con la marca recalcula siempre): una lectura menos.
  // B4: + `estadosDelPlanPorLote`, sólo con los negocios de la lista que traen la marca (los contratos de «Corregir fin» salen de ahí).
  'services/superadmin/subscription.service.ts': { veces: 3, porque: 'marca' },
  // B4: «Versiones»; la marca va en la consulta de las candidatas.
  'services/billing/planOfferVersionsReport.ts': { veces: 1, porque: 'marca' },
  // El reintento de una conversión que ya terminó: sólo con `planId` y fuera del camino clásico.
  'services/dashboard/venue.dashboard.service.ts': { veces: 1, porque: 'soloPlanesLibres' },
  // Ola r10 (A2): ¿restaurar el periodo revertido de un contrato v2 (`planId`)? Sólo ese camino pregunta qué otro plan pagado manda.
  'services/launchCampaigns/hybridDelivery.service.ts': { veces: 1, porque: 'soloPlanesLibres' },
  // Ola 13 (r13 #2): el aviso de fin de la prueba regalada pregunta quién manda al terminar; la marca va en la consulta de las pruebas.
  'jobs/plan-renewal-reminder.job.ts': { veces: 1, porque: 'marca' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

describe('🔴 los lectores compartidos no preguntan por contratos nuevos sin la marca del negocio', () => {
  const fuera = archivos(RAIZ)
    .map(p => path.relative(RAIZ, p).split(path.sep).join('/'))
    .filter(p => !p.startsWith('services/planesLibres/'))

  it('sólo los revisados leen contratos nuevos fuera de planesLibres/', () => {
    const encontrados: Record<string, number> = {}
    for (const p of fuera) {
      const veces = [...sinComentarios(fs.readFileSync(path.join(RAIZ, p), 'utf8')).matchAll(LECTORES)].length
      if (veces) encontrados[p] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(REVISADOS).map(([p, r]) => [p, r.veces])))
  })

  it.each(Object.entries(REVISADOS).filter(([, r]) => r.porque === 'marca'))('%s lee la marca en la consulta del negocio', p => {
    expect(sinComentarios(fs.readFileSync(path.join(RAIZ, p), 'utf8'))).toMatch(/conContratosNuevos/)
  })
})
