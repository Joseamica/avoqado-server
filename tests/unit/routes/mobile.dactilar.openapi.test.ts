/**
 * Huella en lugar del PIN (hz:45c542ef:D1, Codex código r1): el bloque `@openapi` de GET /dactilar traía un `description:` sin
 * comillas con «sinCambios: true» ⇒ YAMLSemanticError en cada arranque y la ruta no salía en /api-docs; y los `422` sin comillas
 * con comas se leían como llaves sueltas de la respuesta. Se arma el spec con la MISMA librería que `src/config/swagger.ts`
 * (swagger-jsdoc), sólo sobre el archivo de rutas del POS.
 */
import swaggerJsdoc from 'swagger-jsdoc'
import path from 'path'

const BASE = '/api/v1/mobile/venues/{venueId}/dactilar'

type Operacion = { summary?: string; description?: string; responses?: Record<string, Record<string, unknown>> }

describe('OpenAPI de las rutas de huella (/dactilar)', () => {
  const spec = swaggerJsdoc({
    definition: { openapi: '3.0.0', info: { title: 'test', version: '1.0.0' } },
    apis: [path.join(__dirname, '../../../src/routes/mobile.routes.ts')],
    failOnErrors: true, // YAMLSemanticError en CUALQUIER bloque ⇒ lanza
  }) as { paths: Record<string, Record<string, Operacion>> }

  it('las siete rutas salen en el spec, con su resumen', () => {
    const rutas = Object.entries(spec.paths)
      .filter(([p]) => p.startsWith(BASE))
      .flatMap(([p, ops]) => Object.keys(ops).map(m => `${m.toUpperCase()} ${p.slice(BASE.length) || '/'}`))
      .sort()
    expect(rutas).toEqual([
      'DELETE /{staffVenueId}',
      'GET /',
      'GET /permiso',
      'GET /personas',
      'POST /altas',
      'POST /altas/guardar',
      'POST /caja',
    ])
    for (const [p, ops] of Object.entries(spec.paths).filter(([p]) => p.startsWith(BASE))) {
      for (const op of Object.values(ops)) expect({ p, summary: op.summary }).toEqual({ p, summary: expect.stringMatching(/^Huella — /) })
    }
  })

  it('la lista dice su forma completa y cada respuesta sólo trae su descripción (los códigos con comas no se vuelven llaves)', () => {
    expect(spec.paths[BASE].get.description).toContain('{ version, sinCambios: true }')
    for (const [p, ops] of Object.entries(spec.paths).filter(([p]) => p.startsWith(BASE))) {
      for (const [m, op] of Object.entries(ops)) {
        for (const [codigo, r] of Object.entries(op.responses ?? {})) {
          expect({ ruta: `${m} ${p} ${codigo}`, llaves: Object.keys(r) }).toEqual({ ruta: `${m} ${p} ${codigo}`, llaves: ['description'] })
        }
      }
    }
    expect(spec.paths[`${BASE}/altas`].post.responses?.['422'].description).toContain('HUELLA_PERMISO_CAMBIO')
  })
})
