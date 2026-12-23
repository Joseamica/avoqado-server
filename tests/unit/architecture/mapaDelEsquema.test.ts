/**
 * Dos ramas que tocan `prisma/schema.prisma` en lugares distintos no deben chocar en `docs/SCHEMA_MAP.md`
 * (hz:e37ffebf:D3): el mapa no lleva renglones ni cuentas, y cada tabla ocupa su propio renglón.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { buildDocument, parseSchema } from '../../../scripts/generate-schema-map'

// `Zone` cierra el primer dominio y `AvisoDelPlan` abre el siguiente: es el peor caso de dominios vecinos.
const TABLAS = ['Venue', 'Order', 'VenueModule', 'Module', 'Organization']
const esquema = (tablas: string[], extra = '') =>
  [...tablas.map(tabla => `model ${tabla} {\n  id String @id\n}\n`), 'enum Estado {\n  UNO\n}\n']
    .join('\n')
    .replace('id String', extra + 'id String')
const mapa = (tablas: string[], extra = '') => buildDocument(parseSchema(esquema(tablas, extra)))

const base = mapa(TABLAS)

/** Lo que hace git al unir dos ramas; truena si hay choque. */
function unir(a: string, b: string): string {
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'mapa-del-esquema-'))
  try {
    const rutas = Object.entries({ a, base, b }).map(([nombre, texto]) => {
      const ruta = path.join(carpeta, nombre)
      fs.writeFileSync(ruta, texto)
      return ruta
    })
    return execFileSync('git', ['merge-file', '-p', ...rutas], { encoding: 'utf8', stdio: 'pipe' })
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true })
  }
}

describe('docs/SCHEMA_MAP.md no choca entre ramas', () => {
  it('agregar un campo o un enum no cambia el mapa', () => {
    expect(mapa(TABLAS, 'nuevo String?\n  ')).toBe(base)
    expect(buildDocument(parseSchema(`enum Otro {\n  A\n}\n\n${esquema(TABLAS)}`))).toBe(base)
  })

  it('agregar una tabla sólo agrega su renglón', () => {
    const renglones = mapa(['Zone', ...TABLAS]).split('\n')
    expect(renglones.filter(renglon => renglon.includes('`Zone`'))).toHaveLength(1)
    expect(renglones.filter(renglon => !renglon.includes('`Zone`')).join('\n')).toBe(base)
  })

  it('dos ramas con tablas nuevas en dominios vecinos se unen solas, y da lo mismo que regenerarlo', () => {
    expect(unir(mapa([...TABLAS, 'Zone']), mapa(['AvisoDelPlan', ...TABLAS]))).toBe(mapa([...TABLAS, 'Zone', 'AvisoDelPlan']))
  })
})
