/**
 * Planes libres, ola r11 (A): con el interruptor apagado no nace ningún contrato v2. Esta lista dice QUIÉN escribe uno (un
 * `ContratoLocal`, un `HybridContract` —con o sin `planId`, la búsqueda no los distingue— o la marca `Venue.conContratosNuevos`) y por
 * qué con el interruptor apagado no lo hace. La prueba de que cada puerta se niega es
 * `tests/integration/planesLibres/apagadoSinContratoV2.integration.test.ts`.
 *
 * - `raiz`: el único `create` y la única marca; sólo la llaman los de abajo.
 * - `interruptor`: decide un contrato nuevo y se niega con el interruptor apagado (`planesLibresAbiertos`).
 * - `entrega`: aplica lo que una puerta con el interruptor ya decidió (la transferencia instruida o elegida, la compra aceptada).
 * - `obligacion`: atiende un contrato v2 que ya existe; sigue decidiendo por el contrato, no por el interruptor.
 *
 * Un escritor nuevo: decide en cuál cae, pon su puerta (o di de qué contrato existente depende) y agrégalo aquí.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.resolve(__dirname, '../../../src')
const ESCRITORES =
  /(?<!function )\b(?:crearContratoLocal|entregarElCambioDePlan)\(|\b(?:contratoLocal|hybridContract)\.(?:create|createMany|upsert)\(|\bconContratoNuevo:\s*true\b|(?:data:\s*\{[^}]*|\?\s*\{\s*)\bconContratosNuevos:\s*true|INSERT INTO "(?:ContratoLocal|HybridContract)"/g

const REVISADOS: Record<string, { veces: number; porque: 'raiz' | 'interruptor' | 'entrega' | 'obligacion' }> = {
  // El `create`, `recalcularElPlan(…, { conContratoNuevo: true })` y la marca en `sincronizarTierDelNegocio`.
  'services/planesLibres/contratoLocal.service.ts': { veces: 3, porque: 'raiz' },
  // La prueba del alta y la de la conversión de la demo (`venue.dashboard.service.ts`): las dos por `puedeEmpezarPruebaLocal`.
  'services/planesLibres/pruebaLocal.service.ts': { veces: 1, porque: 'interruptor' },
  'services/planesLibres/cortesia.service.ts': { veces: 1, porque: 'interruptor' },
  // El PREPAGO de una transferencia: su cotización la puso `instruirTransferencia` o `elegirOferta` (un plan nuevo), las dos con el
  // interruptor; renovar pide un contrato v2 que ya existe (`cotizar`, SIN_DERECHO_DE_TITULAR).
  'services/planesLibres/pagoManual/confirmar.service.ts': { veces: 1, porque: 'entrega' },
  // La prórroga copia un contrato v2 que acaba de terminar (sin su `ofertaNumero` no nace).
  'services/planesLibres/barrido.service.ts': { veces: 1, porque: 'obligacion' },
  // La compra híbrida aceptada: cotizar y aceptar pasan por `exigirCompraNuevaPermitida` (un `planId`, PLAN_FUERA_DE_VENTA apagado) y
  // «Tu plan» por `cotizarPlan`; la del apunte de cobro atiende el contrato que lo dejó (`prepararTarjeta` se niega apagado).
  'services/planesLibres/entregaDePlan.ts': { veces: 1, porque: 'entrega' },
  'services/launchCampaigns/hybridDelivery.service.ts': { veces: 1, porque: 'entrega' },
  'services/launchCampaigns/hybridProvision.service.ts': { veces: 2, porque: 'entrega' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const leer = (p: string) => sinComentarios(fs.readFileSync(path.join(RAIZ, p), 'utf8'))

describe('🔴 (ola r11, A) quién escribe un contrato v2, y por qué apagado no nace ninguno', () => {
  it('sólo los revisados escriben un contrato (local o híbrido) o la marca de contratos nuevos', () => {
    const encontrados: Record<string, number> = {}
    for (const p of archivos(RAIZ).map(a => path.relative(RAIZ, a).split(path.sep).join('/'))) {
      const veces = [...leer(p).matchAll(ESCRITORES)].length
      if (veces) encontrados[p] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(REVISADOS).map(([p, r]) => [p, r.veces])))
  })

  it.each(Object.entries(REVISADOS).filter(([, r]) => r.porque === 'interruptor'))('%s se niega con el interruptor apagado', p => {
    expect(leer(p)).toMatch(/planesLibresAbiertos\(/)
  })
})
