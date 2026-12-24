/**
 * hz:00e03653:D9 — la Bitácora decía «Sistema» cuando una PERSONA borraba un cobro, cambiaba permisos, el menú o un descuento: el
 * asiento se escribía sin `staffId` y nadie se enteraba.
 *
 * Toda escritura de `ActivityLog` dice quién. Si el servicio no recibe al actor, el del contexto de la petición basta:
 *     logAction({ staffId: getContext()?.userId, … })      // import { getContext } from '@/observability/executionContext'
 * Si de verdad la hace el sistema (un job, un webhook, el público), escribe `staffId: null` y ya. La lista de
 * `bitacoraDiceQuien.reviewed.json` son las del sistema que ya existían, revisadas una por una: no crece. Trae dos partes: las `escrituras`
 * sin quién y las `llamadas` que no mandan a la persona.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import revisadas from './bitacoraDiceQuien.reviewed.json'

const RAIZ = path.resolve(__dirname, '../../..')

type Escritura = { donde: string; clave: string; quien: string | null }

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const ruta = path.join(dir, e.name)
    return e.isDirectory() ? (e.name === '__tests__' ? [] : archivos(ruta)) : e.name.endsWith('.ts') ? [ruta] : []
  })
}

const llave = (p: ts.ObjectLiteralElementLike, sf: ts.SourceFile) => (p.name ? p.name.getText(sf) : null)

/** El asiento de `data: {…}` o el que arma `data: filas.map(f => ({…}))`. */
function asientoDe(e: ts.Expression): ts.Expression | undefined {
  if (!ts.isCallExpression(e) || !e.arguments[0] || !ts.isArrowFunction(e.arguments[0])) return e
  const cuerpo = e.arguments[0].body
  return ts.isParenthesizedExpression(cuerpo) ? cuerpo.expression : undefined
}

/** Los asientos escritos con un objeto literal. `quien` es el texto de `staffId`, o `null` si no lo trae (ni un `...spread` que pudiera). */
export function escriturasDeBitacora(archivo: string, codigo: string): Escritura[] {
  if (!/logAction|activityLog|writeLegacyActivityAuditTx/.test(codigo)) return []
  const sf = ts.createSourceFile(archivo, codigo, ts.ScriptTarget.Latest, true)
  const salida: Escritura[] = []
  const visita = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const funcion = n.expression.getText(sf).replace(/\s+/g, '') // Prettier parte `prisma.activityLog.create` en renglones
      let asiento: ts.Expression | undefined
      if (/(^|\.)logAction$/.test(funcion)) asiento = n.arguments[0]
      else if (funcion === 'writeLegacyActivityAuditTx') asiento = n.arguments[1]
      else if (/activityLog\.create(Many)?$/.test(funcion) && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        const data = n.arguments[0].properties.find(p => llave(p, sf) === 'data')
        asiento = data && ts.isPropertyAssignment(data) ? asientoDe(data.initializer) : undefined
      }
      if (asiento && ts.isObjectLiteralExpression(asiento)) {
        const valor = (nombre: string) => {
          const p = (asiento as ts.ObjectLiteralExpression).properties.find(x => llave(x, sf) === nombre)
          return !p ? null : ts.isPropertyAssignment(p) ? p.initializer.getText(sf).replace(/\s+/g, ' ') : nombre
        }
        const conSpread = asiento.properties.some(ts.isSpreadAssignment)
        salida.push({
          donde: `${archivo}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`,
          clave: `${archivo}#${(valor('action') ?? '?').slice(0, 80)}`,
          quien: valor('staffId') ?? (conSpread ? '...' : null),
        })
      }
    }
    ts.forEachChild(n, visita)
  }
  visita(sf)
  return salida
}

const fuentes = archivos(path.join(RAIZ, 'src')).map(a => ({
  archivo: path.relative(RAIZ, a).split(path.sep).join('/'),
  codigo: fs.readFileSync(a, 'utf8'),
}))
const escrituras = fuentes.flatMap(f => escriturasDeBitacora(f.archivo, f.codigo))

/**
 * La otra mitad: el servicio firma con un dato OPCIONAL (`staffId?`, `actor?`) y quien lo llama no se lo manda. El asiento trae la palabra
 * `staffId`, así que la prueba de arriba lo da por bueno, y la Bitácora dice «Sistema» (Codex r1 #1 y #5: borrar un insumo, cortesía de la
 * mesa por la IA). Aquí se sigue la cadena: quien le pasa su propio parámetro a un firmante, también firma.
 * ponytail: lee nombres, no tipos; lo que pasa por una variable intermedia, una clase o un `export { x } from` no lo ve. Si algo se escapa por ahí, usar el checker de TS.
 */
type Funcion = {
  archivo: string
  sf: ts.SourceFile
  params: readonly ts.ParameterDeclaration[]
  nodo: ts.Node
  firma: Map<string, [number, string | null]>
}

export function llamadasSinPersona(fuentes: { archivo: string; codigo: string }[]): string[] {
  const existe = new Set(fuentes.map(f => f.archivo))
  const resolver = (desde: string, modulo: string) => {
    const base = modulo.startsWith('@/')
      ? `src/${modulo.slice(2)}`
      : modulo.startsWith('.')
        ? path.posix.join(path.posix.dirname(desde), modulo)
        : ''
    return [`${base}.ts`, `${base}/index.ts`].find(c => existe.has(c))
  }
  const funciones = new Map<string, Funcion>()
  const archivosLeidos = fuentes.map(({ archivo, codigo }) => {
    const sf = ts.createSourceFile(archivo, codigo, ts.ScriptTarget.Latest, true)
    const importa = new Map<string, { de: string; nombre?: string }>()
    const visita = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) && n.importClause) {
        const de = resolver(archivo, (n.moduleSpecifier as ts.StringLiteral).text)
        const nombrados = n.importClause.namedBindings
        if (de && n.importClause.name) importa.set(n.importClause.name.text, { de })
        if (de && nombrados && ts.isNamespaceImport(nombrados)) importa.set(nombrados.name.text, { de })
        if (de && nombrados && ts.isNamedImports(nombrados))
          nombrados.elements.forEach(e => importa.set(e.name.text, { de, nombre: (e.propertyName ?? e.name).text }))
      }
      if (ts.isVariableDeclaration(n) && n.initializer) {
        const alVuelo = /^\(?await import\('([^']+)'\)/.exec(n.initializer.getText(sf))
        const de = alVuelo && resolver(archivo, alVuelo[1])
        if (de && ts.isIdentifier(n.name)) importa.set(n.name.text, { de })
        if (de && ts.isObjectBindingPattern(n.name))
          n.name.elements.forEach(e => importa.set(e.name.getText(sf), { de, nombre: (e.propertyName ?? e.name).getText(sf) }))
      }
      const esFlecha = ts.isVariableDeclaration(n) && n.initializer && ts.isArrowFunction(n.initializer) && n.parent.parent.parent === sf
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && n.body)
        funciones.set(`${archivo}#${n.name.getText(sf)}`, { archivo, sf, params: n.parameters, nodo: n, firma: new Map() })
      else if (esFlecha)
        funciones.set(`${archivo}#${(n as ts.VariableDeclaration).name.getText(sf)}`, {
          archivo,
          sf,
          params: ((n as ts.VariableDeclaration).initializer as ts.ArrowFunction).parameters,
          nodo: n,
          firma: new Map(),
        })
      ts.forEachChild(n, visita)
    }
    visita(sf)
    return { archivo, sf, importa }
  })
  type Leido = (typeof archivosLeidos)[number]

  const destino = (x: Leido, llamada: ts.CallExpression): Funcion | undefined => {
    const e = llamada.expression
    if (ts.isIdentifier(e)) {
      const m = x.importa.get(e.text)
      return funciones.get(m ? `${m.de}#${m.nombre ?? e.text}` : `${x.archivo}#${e.text}`)
    }
    if (!ts.isPropertyAccessExpression(e)) return undefined
    const objeto = e.expression.getText(x.sf)
    const alVuelo = /^\(await import\('([^']+)'\)\)$/.exec(objeto)
    const de = objeto === 'this' ? x.archivo : alVuelo ? resolver(x.archivo, alVuelo[1]) : x.importa.get(objeto)?.de
    return funciones.get(`${de}#${e.name.text}`)
  }
  /** Lo que la función saca de ese parámetro con `const { … } = params` (se guarda: se pregunta miles de veces). */
  const sacados = new Map<ts.ParameterDeclaration, string>()
  const saca = (fn: Funcion, p: ts.ParameterDeclaration) => {
    if (!sacados.has(p))
      sacados.set(p, new RegExp(`const \\{([^}]*)\\} = ${p.name.getText(fn.sf)}\\b`).exec(fn.nodo.getText(fn.sf))?.[1] ?? '')
    return sacados.get(p) as string
  }
  const valor = (o: ts.ObjectLiteralExpression, sf: ts.SourceFile, nombre: string) => {
    const p = o.properties.find(x => llave(x, sf) === nombre)
    return !p ? null : ts.isPropertyAssignment(p) ? p.initializer.getText(sf) : nombre
  }
  /** De qué parámetro de `fn` sale `texto`: `staffId`, `actor?.staffId` o un `const { staffId } = params`. */
  const origen = (fn: Funcion, texto: string): [number, string | null] | undefined => {
    const limpio = texto
      .replace(/\s*(\?\?|\|\|)\s*(null|undefined)$/, '')
      .replace(/^[^?]*\?\s*([\w.?]+)\s*:\s*(null|undefined)$/, '$1') // `esPersona ? by : undefined`
      .trim()
    if (!/^\w+(\??\.\w+)?$/.test(limpio)) return undefined
    const [raiz, campo] = limpio.split(/\??\./)
    for (const [i, p] of fn.params.entries()) {
      if (ts.isObjectBindingPattern(p.name)) {
        if (!campo && p.name.elements.some(e => e.name.getText(fn.sf) === raiz)) return [i, raiz]
      } else if (p.name.getText(fn.sf) === raiz) return [i, campo ?? null]
      else if (!campo) {
        if (new RegExp(`(^|[\\s,])${raiz}\\b(?!:)`).test(saca(fn, p))) return [i, raiz]
      }
    }
    return undefined
  }
  /** Lo que la llamada pone en ese lugar; `null` si lo deja vacío. */
  const loQueManda = (x: Leido, n: ts.CallExpression, [i, campo]: [number, string | null]) => {
    const a = n.arguments[i]
    if (n.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return '...'
    if (!a) return null
    const dice = !campo
      ? a.getText(x.sf)
      : ts.isObjectLiteralExpression(a)
        ? (valor(a, x.sf, campo) ?? (a.properties.some(ts.isSpreadAssignment) ? '...' : null))
        : `${a.getText(x.sf)}.${campo}`
    return dice && /^(undefined|null|'SYSTEM')$/.test(dice) ? null : dice
  }
  const llamadas: { x: Leido; n: ts.CallExpression; en?: Funcion; a: Funcion }[] = []
  for (const x of archivosLeidos) {
    const visita = (n: ts.Node, en?: Funcion) => {
      const nombre =
        ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isVariableDeclaration(n) ? n.name?.getText(x.sf) : undefined
      const propia = nombre ? funciones.get(`${x.archivo}#${nombre}`) : undefined
      const dentro = propia?.nodo === n ? propia : en
      if (ts.isCallExpression(n)) {
        const a = destino(x, n)
        if (a && a !== dentro) llamadas.push({ x, n, en: dentro, a })
      } else if (dentro && ts.isObjectLiteralExpression(n) && valor(n, x.sf, 'action') && valor(n, x.sf, 'entity')) {
        const de = origen(dentro, valor(n, x.sf, 'staffId') ?? '')
        if (de) dentro.firma.set(de.join('#'), de)
      }
      ts.forEachChild(n, h => visita(h, dentro))
    }
    visita(x.sf)
  }
  for (let sigue = true; sigue; ) {
    sigue = false
    for (const { x, n, en, a } of llamadas)
      for (const lugar of a.firma.values()) {
        const de = en && origen(en, loQueManda(x, n, lugar) ?? '')
        if (!de || en.firma.has(de.join('#'))) continue
        en.firma.set(de.join('#'), de)
        sigue = true
      }
  }
  return llamadas
    .filter(({ x, n, a }) => [...a.firma.values()].some(lugar => loQueManda(x, n, lugar) === null))
    .map(({ x, n }) => `${x.archivo}#${(n.expression.getText(x.sf).split('.').pop() ?? '').trim()}`)
    .sort()
}

describe('la Bitácora dice quién (hz:00e03653:D9)', () => {
  it('el lector ve el asiento sin quién, con quién y con spread', () => {
    const leidas = escriturasDeBitacora(
      'x.ts',
      `logAction({ action: 'A' }); void logAction({ staffId, action: 'B' }); logAction({ ...quien, action: 'C' })
       tx.activityLog.create({ data: { action: 'D' } }); prisma.activityLog.create({ data: { staffId: null, action: 'E' } })
       tx.activityLog.createMany({ data: filas.map(f => ({ action: 'F' })) })
       writeLegacyActivityAuditTx(tx, { venueId, action: 'G' }); writeLegacyActivityAuditTx(tx, { staffId: i.actorId, action: 'H' })
       prisma.activityLog
         .create({ data: { action: 'I' } })
         .catch(() => undefined)`,
    )
    expect(leidas.map(e => [e.clave, e.quien])).toEqual([
      [`x.ts#'A'`, null],
      [`x.ts#'B'`, 'staffId'],
      [`x.ts#'C'`, '...'],
      [`x.ts#'D'`, null],
      [`x.ts#'E'`, 'null'],
      [`x.ts#'F'`, null],
      [`x.ts#'G'`, null],
      [`x.ts#'H'`, 'i.actorId'],
      [`x.ts#'I'`, null],
    ])
    expect(escrituras.length).toBeGreaterThan(900)
  })

  it('ninguna escritura nueva sale sin decir quién', () => {
    const permitidas = Object.values(revisadas.escrituras as Record<string, string[]>).flat()
    const sinQuien = escrituras.filter(e => e.quien === null)
    const restantes = [...permitidas]
    const nuevas = sinQuien.filter(e => {
      const i = restantes.indexOf(e.clave)
      if (i >= 0) restantes.splice(i, 1)
      return i < 0
    })
    expect(nuevas.map(e => `${e.donde}  ${e.clave.split('#')[1]}`)).toEqual([])
    // Ya dicen quién o ya no existen: bórralas de la lista, que sólo encoge.
    expect(restantes).toEqual([])
  })

  it('el lector de llamadas ve a quien no manda a la persona, también a través de otra función', () => {
    expect(
      llamadasSinPersona([
        {
          archivo: 'src/s.ts',
          codigo: `export async function borrar(id: string, staffId?: string) { logAction({ staffId, action: 'A', entity: 'X' }) }
            export async function cambiar(params: { id: string; staffId?: string }) {
              const { id, staffId } = params
              logAction({ action: 'B', entity: 'X', staffId: staffId ?? null })
            }
            export async function envuelve(id: string, actor?: { staffId?: string }) { await borrar(id, actor?.staffId) }
            export async function completar(id: string, by: string | null) {
              const esPersona = !!by && by !== 'SYSTEM'
              logAction({ staffId: esPersona ? by : undefined, action: 'C', entity: 'X' })
            }`,
        },
        {
          archivo: 'src/c.ts',
          codigo: `import * as s from './s'
            export const bien = () => { s.borrar('1', yo); s.cambiar({ id: '1', staffId: yo }); s.envuelve('1', { staffId: yo }); s.envuelve('1', yo) }
            export const mal = () => { s.borrar('1'); s.cambiar({ id: '1' }); s.envuelve('1', {}); s.borrar('1', undefined) }
            export const niNadieNiSistema = () => { s.completar('1', yo); s.completar('1', null); s.completar('1', 'SYSTEM') }`,
        },
      ]),
    ).toEqual(['borrar', 'borrar', 'cambiar', 'completar', 'completar', 'envuelve'].map(f => `src/c.ts#${f}`))
  })

  it('ninguna llamada deja vacío el lugar de la persona, salvo las del sistema', () => {
    const permitidas = Object.values(revisadas.llamadas as Record<string, string[]>)
      .flat()
      .sort()
    // De más: pásale la persona (`req.authContext?.userId`, `scope.staffId`…). De menos: bórrala de la lista, que sólo encoge.
    expect(llamadasSinPersona(fuentes)).toEqual(permitidas)
  })

  it('nadie lee a la persona de `req.user`, que no existe (es `req.authContext.userId`)', () => {
    expect(escrituras.filter(e => /\buser\b\s*(as any\))?\)?\??\.(uid|id|sub|staffId)\b/.test(e.quien ?? '')).map(e => e.donde)).toEqual([])
  })
})
