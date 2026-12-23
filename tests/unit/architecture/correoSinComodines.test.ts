/**
 * hz:4f44541a:D14 — Prisma escribe `equals` + `mode: 'insensitive'` como `ILIKE` sin escapar el valor: «_» casa con cualquier
 * letra y «%» con cualquier tramo, así que `j_doe@empresa.com` encontraba a `jxdoe@empresa.com` (en el portal, la clienta veía
 * las reservas de invitada de otra). Todo correo comparado «sin importar mayúsculas» pasa por `mismoCorreo`
 * (`src/utils/mismoNombre.ts`), que escapa «\», «%» y «_». Que el escape funcione contra Postgres lo prueba
 * `tests/integration/inventory/compras-pulido.integration.test.ts` (mismo ayudante). Una búsqueda (`contains`) no es identidad:
 * no entra aquí (la del MCP que sí actúa sobre el único resultado escapa en `personSearchWhere`).
 *
 * Límite conocido: es una lectura del texto, no del código. Un filtro armado en una variable aparte
 * (`const f = { equals, mode }; … email: f`) o con objetos anidados dentro del de correo no se ve: es una red, no la garantía.
 */
import * as fs from 'fs'
import * as path from 'path'
import { mismoCorreo } from '../../../src/utils/mismoNombre'

const SRC_DIR = path.resolve(__dirname, '../../../src')

/** Un campo de correo (`email`, `guestEmail`…) con su objeto literal, en una o varias líneas. */
const CAMPO_DE_CORREO = /['"]?\b\w*email\w*['"]?\s*:\s*\{([^{}]*)\}/gi

/** Líneas (1-based) donde un correo se compara con el ILIKE crudo de Prisma, en cualquier orden y forma de `insensitive`. */
function correosConIlikeCrudo(texto: string): number[] {
  const sinComentarios = texto
    .replace(/\/\*[\s\S]*?\*\//g, c => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, (l, antes: string) => antes + ' '.repeat(l.length - antes.length))
    .replace(/\$\{[^{}]*\}/g, i => ' '.repeat(i.length))
  const lineas: number[] = []
  for (const m of sinComentarios.matchAll(CAMPO_DE_CORREO)) {
    const cuerpo = m[1]
    if (!/\bequals\s*:/.test(cuerpo) || /\bequals\s*:\s*null\b/.test(cuerpo) || !/\binsensitive\b/.test(cuerpo)) continue
    lineas.push(sinComentarios.slice(0, m.index).split('\n').length)
  }
  return lineas
}

function archivosTs(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) archivosTs(full, acc)
    else if (entry.name.endsWith('.ts')) acc.push(full)
  }
  return acc
}

describe('Correo «sin importar mayúsculas» sin comodines (hz:4f44541a:D14)', () => {
  it('mismoCorreo escapa «_», «%» y «\\»', () => {
    expect(mismoCorreo('j_doe%a\\b@empresa.com')).toEqual({ equals: 'j\\_doe\\%a\\\\b@empresa.com', mode: 'insensitive' })
  })

  it('un correo sin esos caracteres sale igual (las consultas de hoy no cambian)', () => {
    expect(mismoCorreo('Ana.Perez@Empresa.com')).toEqual({ equals: 'Ana.Perez@Empresa.com', mode: 'insensitive' })
  })

  it('el detector ve las formas de escribir el mismo filtro', () => {
    expect(correosConIlikeCrudo(`where: { email: { equals: x, mode: 'insensitive' } }`)).toEqual([1])
    expect(correosConIlikeCrudo(`where: { guestEmail: { mode: 'insensitive', equals: x } }`)).toEqual([1])
    expect(correosConIlikeCrudo(`a\nwhere: { email: { equals: x, mode: Prisma.QueryMode.insensitive } }`)).toEqual([2])
    expect(correosConIlikeCrudo(`email: {\n  equals: data.email,\n  mode: 'insensitive',\n},`)).toEqual([1])
    expect(correosConIlikeCrudo(`a\n\n  // nota\nemail: { equals: x, mode: 'insensitive' }`)).toEqual([4])
    expect(correosConIlikeCrudo(`where: { 'email': { equals: x, mode: 'insensitive' } }`)).toEqual([1])
    expect(correosConIlikeCrudo("email: { equals: `${a}@${b}`, mode: 'insensitive' }")).toEqual([1])
    expect(correosConIlikeCrudo(`url: 'https://x' // email: { equals: x, mode: 'insensitive' }`)).toEqual([])
    // No son el defecto: el ayudante, un `IS NULL`, una búsqueda parcial y un comentario.
    expect(correosConIlikeCrudo(`email: mismoCorreo(x)`)).toEqual([])
    expect(correosConIlikeCrudo(`email: { equals: null, mode: 'insensitive' }`)).toEqual([])
    expect(correosConIlikeCrudo(`email: { contains: x, mode: 'insensitive' }`)).toEqual([])
    expect(correosConIlikeCrudo(`// email: { equals: x, mode: 'insensitive' }\n/* email: { equals: y, mode: 'insensitive' } */`)).toEqual(
      [],
    )
  })

  it('ningún correo de src se compara con el ILIKE crudo de Prisma', () => {
    const ofensores: string[] = []
    for (const archivo of archivosTs(SRC_DIR)) {
      for (const linea of correosConIlikeCrudo(fs.readFileSync(archivo, 'utf8'))) {
        ofensores.push(`${path.relative(SRC_DIR, archivo)}:${linea} → usa mismoCorreo(...)`)
      }
    }
    expect(ofensores).toEqual([])
  })
})
