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
  /\b(contratosNuevosQueMandan|hayObligacionLocal|exigirSinObligacionLocal|planQueManda|contratoLocal\.(?:findFirst|findMany|findUnique|count|groupBy))\(/g

/** `marca`: sólo con `conContratosNuevos`. `sinHora`: después no queda ninguna decisión que dependa de la hora. */
const REVISADOS: Record<string, { veces: number; porque: 'marca' | 'sinHora' }> = {
  'services/access/basePlan.service.ts': { veces: 1, porque: 'marca' },
  'services/access/seatCap.service.ts': { veces: 2, porque: 'marca' },
  'services/access/autorizarObligacionNueva.ts': { veces: 1, porque: 'marca' },
  'services/dashboard/seatReconciliation.service.ts': { veces: 1, porque: 'marca' },
  // «Tu plan»: la última lectura, con todo lo clásico ya decidido (y el detalle del contrato que ganó).
  'services/dashboard/planState.service.ts': { veces: 2, porque: 'sinHora' },
  // SUPERADMIN, bajo el candado de obligaciones: lo que sigue compara filas (CAS), no vigencias.
  'services/dashboard/superadmin.service.ts': { veces: 2, porque: 'sinHora' },
  'services/superadmin/subscription.service.ts': { veces: 3, porque: 'sinHora' },
  // El reintento de una conversión que ya terminó: sólo con `planId` y fuera del camino clásico.
  'services/dashboard/venue.dashboard.service.ts': { veces: 1, porque: 'sinHora' },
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
    expect(sinComentarios(fs.readFileSync(path.join(RAIZ, p), 'utf8'))).toMatch(/conContratosNuevos: true/)
  })
})
