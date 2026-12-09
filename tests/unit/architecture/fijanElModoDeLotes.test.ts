/**
 * 🔴 Los procesos que NO son el servidor fijan el modo de «lotes con importe» antes de tocar inventario (hz:77bc0e80:D41, F1, T11b,
 * Ruling R32).
 *
 * El interruptor vive en la memoria del proceso (`interruptorDeLotes()`, `importeDelLote.ts`) y sólo el arranque del servidor lo fija
 * (`encenderAlArrancar`). Un script arranca con la memoria APAGADA aunque la base ya esté cargada: un escritor de lotes llamado desde
 * ahí restaría cantidad sin mover `remainingValue` (rompe I1 e I8). Por eso:
 *  1. todo archivo de `scripts/` o `prisma/` que importe DIRECTAMENTE un módulo de `src` que lee `interruptorDeLotes()` (la lista se
 *     saca del código, así que un lector nuevo entra solo) llama a `fijarModoDesdeLaBase(…)`, salvo las excepciones de abajo;
 *  2. los scripts que fijan el modo lo hacen dentro de su `main`, después de tener el cliente de Prisma y ANTES de su primera operación
 *     de inventario (por texto, sin correrlos).
 * `import type` no cuenta: no carga el módulo. Las importaciones por una cadena (script → servicio → lector) no las ve esta guardia:
 * la tabla de la T11b (`.superpowers/sdd/plan/task-11-report.md`) las revisó una por una y los que escriben lotes están en (2).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import ts from 'typescript'

const RAIZ = join(__dirname, '../../..')

function archivos(dir: string, extension: RegExp, recursivo = true): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return recursivo && e.name !== 'node_modules' && e.name !== 'generated' ? archivos(ruta, extension) : []
    return extension.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}
const leer = (f: string) => readFileSync(join(RAIZ, f), 'utf8')
/** El texto sin comentarios (un comentario puede nombrar la función sin llamarla). */
const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Los módulos de `src` que leen el interruptor de la memoria. */
const LECTORES = new Set(archivos('src', /\.ts$/).filter(f => /interruptorDeLotes\(\)/.test(sinComentarios(leer(f)))))

/** Las importaciones que CARGAN un módulo: `import … from`, `import '…'`, `export … from`, `import('…')` y `require('…')`. */
const IMPORTACION =
  /(?:^\s*import\s+(?!type\b)[^'"]*?from\s*|^\s*import\s+|^\s*export\s+(?!type\b)[^'"]*?from\s*|\bimport\(\s*|\brequire\(\s*)['"]([^'"]+)['"]/gm

function resolver(desde: string, especificador: string): string | null {
  const base = especificador.startsWith('@/')
    ? join('src', especificador.slice(2))
    : especificador.startsWith('.')
      ? normalize(join(dirname(desde), especificador))
      : null
  if (!base) return null
  return [base, `${base}.ts`, join(base, 'index.ts')].find(c => existsSync(join(RAIZ, c)) && c.endsWith('.ts')) ?? null
}
function lectoresQueImporta(f: string): string[] {
  const texto = sinComentarios(leer(f))
  return [...texto.matchAll(IMPORTACION)].map(m => resolver(f, m[1])).filter((m): m is string => m !== null && LECTORES.has(m))
}
const fijaElModo = (f: string) => /\bfijarModoDesdeLaBase\(/.test(sinComentarios(leer(f)))

const CANDIDATOS = [...archivos('scripts', /\.(ts|js|cjs|mjs)$/), ...archivos('prisma', /\.(ts|js|cjs|mjs)$/, false)]

/** Importan un lector directo y NO fijan el modo, con su porqué. Esta lista sólo puede encoger. */
const EXCEPCIONES: Record<string, string> = {
  // La semilla (T9): sus lotes los escribe `sembrarLote`, que decide con la marca de la base bajo el candado COMPARTIDO de la carga
  // (`leerMarcaConCandadoCompartido`), nunca con la memoria. De `rawMaterial.service` sólo usa `getUnitType` (una conversión pura).
  'prisma/seed.ts': 'la semilla decide con la marca de la base (T9); de rawMaterial.service sólo usa getUnitType',
}

describe('procesos que no son el servidor: fijan el modo de lotes antes de tocar inventario (T11b, R32)', () => {
  it('la lista de lectores sale del código y trae los de hoy', () => {
    expect(LECTORES.has('src/services/inventory/importeDelLote.ts')).toBe(true)
    expect(LECTORES.has('src/services/dashboard/fifoBatch.service.ts')).toBe(true)
    expect(LECTORES.has('src/app.ts')).toBe(true)
  })

  it('🔴 todo script o archivo de prisma/ que importa directo un lector llama a fijarModoDesdeLaBase (o es una excepción)', () => {
    const faltan = CANDIDATOS.filter(f => !(f in EXCEPCIONES) && lectoresQueImporta(f).length > 0 && !fijaElModo(f)).map(
      f => `${f} → ${lectoresQueImporta(f).join(', ')}`,
    )
    expect(faltan).toEqual([])
  })

  it('la lista de excepciones es real: cada archivo existe, importa un lector directo y no fija el modo (sólo puede encoger)', () => {
    for (const f of Object.keys(EXCEPCIONES)) {
      expect({ f, existe: existsSync(join(RAIZ, f)) }).toEqual({ f, existe: true })
      expect({ f, importaUnLector: lectoresQueImporta(f).length > 0 }).toEqual({ f, importaUnLector: true })
      expect({ f, fijaElModo: fijaElModo(f) }).toEqual({ f, fijaElModo: false })
    }
  })

  it('la guardia ve una importación directa, la dinámica y la de alias, y no cuenta `import type`', () => {
    expect(lectoresQueImporta('scripts/rellenar-costo-de-ventas-por-pieza.ts')).toEqual(['src/services/fiscal/cogs.service.ts'])
    expect(lectoresQueImporta('scripts/shopify-sandbox-server.ts')).toEqual(['src/app.ts'])
    // Sólo `import type` del lector de vales: no lo carga (lo carga, por una cadena, su barrido; está en la tabla de abajo).
    expect(lectoresQueImporta('scripts/reconciliar-pagadas-pero-abiertas.ts')).toEqual([])
  })
})

/**
 * Los scripts que fijan el modo (los directos y los que llegan a un escritor por una cadena): dentro de su función, la llamada
 * `await fijarModoDesdeLaBase(<cliente>)` es una sentencia propia, va DESPUÉS de la que obtiene el cliente de Prisma (si está en la
 * función) y ANTES de la primera que toca inventario o lanza un barrido que lo toca (también en simulación: sólo lee).
 */
const ORDEN: Array<{ archivo: string; funcion: string; cliente?: string; primera: string }> = [
  { archivo: 'scripts/test-inventory-fixes.ts', funcion: 'main', primera: 'prisma.venue.findFirst(' },
  {
    archivo: 'scripts/reasignar-cobro-a-su-orden.ts',
    funcion: 'main',
    cliente: "import('../src/utils/prismaClient')",
    primera: 'cargarCaso(prisma',
  },
  {
    archivo: 'scripts/rellenar-costo-de-ventas-por-pieza.ts',
    funcion: 'main',
    cliente: "import('../src/utils/prismaClient')",
    primera: 'prisma.venue.findUnique(',
  },
  { archivo: 'scripts/reconciliar-pagadas-pero-abiertas.ts', funcion: 'main', primera: 'barrido.runNow(' },
  { archivo: 'scripts/mcp-dev-server.ts', funcion: 'main', primera: 'app.listen(' },
  { archivo: 'scripts/rappi-entorno-aislado.ts', funcion: 'jobs', primera: 'ejecutar(' },
  {
    archivo: 'scripts/shopify-sandbox-server.ts',
    funcion: 'arrancar',
    cliente: "import('../src/utils/prismaClient')",
    primera: 'escuchar(servidorApp',
  },
]

function sentenciasDe(archivo: string, funcion: string): { fuente: ts.SourceFile; sentencias: readonly ts.Statement[] } {
  const fuente = ts.createSourceFile(archivo, leer(archivo), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  for (const s of fuente.statements) {
    if (ts.isFunctionDeclaration(s) && s.name?.text === funcion && s.body) return { fuente, sentencias: s.body.statements }
  }
  throw new Error(`No encontré la función ${funcion} en ${archivo}`)
}

describe('cada script fija el modo antes de su primera operación de inventario (T11b)', () => {
  // Que el texto aparezca en algún lado no basta (podría estar en otra función o después de tocar inventario): cada archivo que la
  // guardia de arriba detecta tiene su lugar revisado en ORDEN (por el árbol del código), o es una excepción con su porqué.
  it('🔴 todo archivo que importa directo un lector está en ORDEN o en EXCEPCIONES (T11b r1)', () => {
    const enOrden = new Set(ORDEN.map(o => o.archivo))
    const sinRevisar = CANDIDATOS.filter(f => lectoresQueImporta(f).length > 0 && !enOrden.has(f) && !(f in EXCEPCIONES))
    expect(sinRevisar).toEqual([])
  })

  it.each(ORDEN)('$archivo: en $funcion, antes de «$primera»', ({ archivo, funcion, cliente, primera }) => {
    const { fuente, sentencias } = sentenciasDe(archivo, funcion)
    const textos = sentencias.map(s => s.getText(fuente).replace(/\s+/g, ' '))
    const fija = textos.findIndex(t => /^await fijarModoDesdeLaBase\(\w+\)$/.test(t))
    const primer = textos.findIndex(t => t.includes(primera))
    expect({ fija: fija >= 0, primera: primer >= 0 }).toEqual({ fija: true, primera: true })
    expect(fija).toBeLessThan(primer)
    if (cliente) expect(textos.findIndex(t => t.includes(cliente))).toBeLessThan(fija)
    // Una sola vez por función.
    expect(textos.filter(t => t.includes('fijarModoDesdeLaBase(')).length).toBe(1)
  })
})
