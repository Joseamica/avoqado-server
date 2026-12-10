/**
 * hz:e313e873:D1 · Toda comparación de la versión de la cuenta declara la marca o explica por qué no.
 *
 * Cuando entre el disparador (Parte 3), cada cambio a la cuenta sube su versión solo, SALVO en las operaciones que ya comparan
 * la versión y la suben ellas: ésas declaran `declararVersionPropia(tx, orderId)` para que el disparador no la suba dos veces
 * ni choque con su propia comparación. Esta prueba encuentra cada comparación y exige una de dos:
 *   - la marca, esperada (`await`), sin condición, en la misma función que la comparación (dentro de cada reintento), ANTES de la
 *     primera escritura vigilada de la cuenta, con el mismo `tx` y el mismo id; o
 *   - una entrada en `versionDeLaCuentaMarca.reviewed.json` con su clase y su motivo. La lista sólo encoge.
 *
 * Qué cuenta como comparación (techo explícito, sintáctico):
 *   - `X.order.update|updateMany|upsert({ where: { …version… } })`;
 *   - SQL literal con "Order" y `WHERE … version = ${…}`;
 *   - TypeScript `order.version !== algo` (receptor llamado order/orden/cuenta/venta…), salvo contra undefined o null.
 * No ve un `where` armado en una variable, SQL dinámico ni una cuenta con otro nombre de variable.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import revisados from './versionDeLaCuentaMarca.reviewed.json'

const SRC = path.join(__dirname, '../../../src')
type Entrada = { clase: string; motivo: string; sitios: number }
const inventario: Record<string, Entrada> = revisados
const CLASES = new Set(['COMPARA_ANTES'])
// `fresh` no: en vales v7 es la sesión de cobro. Un `fresh.version` de la cuenta en un `where` lo ve la forma 1.
const RECEPTOR_CUENTA = /^(order|orden|cuenta|venta|currentOrder|existingOrder|lockedOrder)$/
const ESCRITURA_PRISMA = new Set(['update', 'updateMany', 'upsert'])
// Ayudantes que reciben la transacción ANTES de la marca y sólo apartan o leen (verificado el 9-dic). Cualquier otro que reciba
// el `tx` antes de la marca cuenta como posible escritura: la guardia no ve dentro de los ayudantes.
const ANTES_DE_LA_MARCA = new Set(['lockAreaTicketCheckoutHierarchy', 'lockExistingOrderForPayment', 'salirSiLaLlaveYaTienePago'])
const CONDICIONALES = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CatchClause,
])

function archivosTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivosTs(p) : e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [p] : []
  })
}
function sinEnvoltura(n: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n)) n = n.expression
  return n
}
function raiz(n: ts.Expression): string {
  n = sinEnvoltura(n)
  while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isCallExpression(n)) n = sinEnvoltura(n.expression)
  return n.getText()
}
function propiedad(obj: ts.ObjectLiteralExpression, nombre: string): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText().replace(/['"]/g, '') === nombre) return p.initializer
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === nombre) return p.name
  }
  return undefined
}
function contieneVersion(n: ts.Node): boolean {
  let hay = false
  const ver = (m: ts.Node) => {
    if ((ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) && m.name.getText() === 'version') hay = true
    // Un `...base` dentro del where: se sigue a la constante de la misma función.
    if (ts.isSpreadAssignment(m) && ts.isIdentifier(m.expression)) {
      const base = objeto(m.expression)
      if (base && contieneVersion(base)) hay = true
    }
    if (!hay) ts.forEachChild(m, ver)
  }
  ver(n)
  return hay
}
/** El objeto literal de un `where`, también si se armó antes en una constante de la misma función. */
function objeto(e: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined {
  if (!e) return undefined
  e = sinEnvoltura(e)
  if (ts.isObjectLiteralExpression(e)) return e
  if (!ts.isIdentifier(e)) return undefined
  const nombre = e.text
  let hallado: ts.ObjectLiteralExpression | undefined
  const ver = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === nombre && n.initializer) {
      const init = sinEnvoltura(n.initializer)
      if (ts.isObjectLiteralExpression(init)) hallado = init
    }
    if (!hallado) ts.forEachChild(n, ver)
  }
  ver(ambito(e))
  return hallado
}
/** La función que da nombre a la entrada: declarada en el módulo, variable del módulo o método de clase. */
function funcionDeModulo(node: ts.Node): string {
  let nombre = '(módulo)'
  for (let n: ts.Node | undefined = node; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name && ts.isSourceFile(n.parent)) nombre = n.name.text
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isSourceFile(n.parent.parent.parent)) nombre = n.name.text
    if (ts.isMethodDeclaration(n) && ts.isClassDeclaration(n.parent)) nombre = `${n.parent.name?.text}.${n.name.getText()}`
  }
  return nombre
}
/** El cuerpo de función más cercano: la marca tiene que vivir en el MISMO (p. ej. dentro del callback de cada reintento). */
function ambito(node: ts.Node): ts.Node {
  for (let n = node.parent; n; n = n.parent) if (ts.isFunctionLike(n)) return n
  return node.getSourceFile()
}

type Sitio = { clave: string; nodo: ts.Node; tx?: string; id?: string; ids?: string[] }

/** Las escrituras vigiladas de la cuenta dentro de un ámbito: la marca va antes de la primera. */
function escriturasVigiladas(scope: ts.Node): Array<{ pos: number; tx: string; id?: string }> {
  const out: Array<{ pos: number; tx: string; id?: string }> = []
  const ver = (n: ts.Node) => {
    if (n !== scope && ts.isFunctionLike(n)) return
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ESCRITURA_PRISMA.has(n.expression.name.text)) {
      const modelo = n.expression.expression
      if (ts.isPropertyAccessExpression(modelo) && modelo.name.text === 'order') {
        const arg = n.arguments[0]
        const where = objeto(arg && ts.isObjectLiteralExpression(arg) ? propiedad(arg, 'where') : undefined)
        out.push({ pos: n.getStart(), tx: raiz(modelo.expression), id: where ? propiedad(where, 'id')?.getText() : undefined })
      }
    }
    if ((ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) && /UPDATE\s+"Order"/.test(n.getText())) {
      const tag = ts.isTaggedTemplateExpression(n.parent) ? n.parent.tag : undefined
      out.push({ pos: n.getStart(), tx: tag ? raiz(tag) : '' })
    }
    ts.forEachChild(n, ver)
  }
  ver(scope)
  return out.sort((a, b) => a.pos - b.pos)
}

export function sitios(file: string, text: string): Sitio[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const out: Sitio[] = []
  const clave = (n: ts.Node) => `${file}#${funcionDeModulo(n)}`
  const visit = (n: ts.Node) => {
    // 1. Prisma: escritura de la cuenta condicionada a la versión.
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ESCRITURA_PRISMA.has(n.expression.name.text)) {
      const modelo = n.expression.expression
      const arg = n.arguments[0]
      if (ts.isPropertyAccessExpression(modelo) && modelo.name.text === 'order' && arg && ts.isObjectLiteralExpression(arg)) {
        const where = objeto(propiedad(arg, 'where'))
        if (where && contieneVersion(where)) {
          out.push({ clave: clave(n), nodo: n, tx: raiz(modelo.expression), id: propiedad(where, 'id')?.getText() })
        }
      }
    }
    // 2. SQL literal: WHERE … version = ${…} sobre "Order".
    if (
      ts.isTemplateExpression(n) &&
      /"Order"/.test(n.getText()) &&
      /WHERE[\s\S]*?\b(?:\w+\.)?"?version"?\s*(?:=|<>|!=)\s*\$\{/i.test(n.getText())
    ) {
      const tag = ts.isTaggedTemplateExpression(n.parent) ? n.parent.tag : undefined
      // El id de la cuenta es el valor que sigue a «id =» (no cualquier valor del SQL: el del negocio no sirve).
      const previo = (i: number) => (i === 0 ? n.head.text : n.templateSpans[i - 1].literal.text)
      const id = n.templateSpans.find((_, i) => /\bid"?\s*=\s*$/i.test(previo(i)))?.expression.getText()
      out.push({ clave: clave(n), nodo: n, tx: tag ? raiz(tag) : undefined, ids: [id ?? '(sin id en el SQL)'] })
    }
    // 3. TypeScript: order.version comparada contra un valor (no contra undefined/null).
    if (
      ts.isBinaryExpression(n) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(n.operatorToken.kind)
    ) {
      const lados = [n.left, n.right].map(sinEnvoltura)
      const i = lados.findIndex(l => ts.isPropertyAccessExpression(l) && l.name.text === 'version' && RECEPTOR_CUENTA.test(raiz(l)))
      const otro = i >= 0 ? lados[1 - i] : undefined
      if (otro && !/^(undefined|null)$/.test(otro.getText())) {
        const receptor = raiz(lados[i])
        const primera = escriturasVigiladas(ambito(n))[0]
        out.push({ clave: clave(n), nodo: n, tx: primera?.tx, ids: [`${receptor}.id`, ...(primera?.id ? [primera.id] : [])] })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** Las llamadas del ámbito que reciben el tx como argumento y no están en la lista de ayudantes que sólo apartan o leen. */
function llamadasConElTx(scope: ts.Node, tx: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = []
  const ver = (n: ts.Node) => {
    if (n !== scope && ts.isFunctionLike(n)) return
    const llevaElTx = (a: ts.Expression) =>
      a.getText() === tx ||
      (ts.isObjectLiteralExpression(a) &&
        a.properties.some(
          p =>
            (ts.isShorthandPropertyAssignment(p) && p.name.text === tx) || (ts.isPropertyAssignment(p) && p.initializer.getText() === tx),
        ))
    if (ts.isCallExpression(n) && n.arguments.some(llevaElTx)) {
      const nombre = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText()
      if (nombre !== 'declararVersionPropia' && !ANTES_DE_LA_MARCA.has(nombre)) out.push(n)
    }
    ts.forEachChild(n, ver)
  }
  ver(scope)
  return out
}

/** Lo que falla del inventario: un sitio sin marca ni entrada, una entrada sin sitio o un número de sitios distinto. */
export function revisarInventario(encontrados: Sitio[], inv: Record<string, Entrada>): string[] {
  const sinMarca = new Map<string, number>()
  for (const s of encontrados) if (marcaValida(s) !== null) sinMarca.set(s.clave, (sinMarca.get(s.clave) ?? 0) + 1)
  const errores: string[] = []
  for (const [clave, n] of sinMarca) {
    if (!inv[clave]) errores.push(`${clave}: ${n} sitio(s) sin marca ni entrada`)
    else if (inv[clave].sitios !== n) errores.push(`${clave}: la entrada dice ${inv[clave].sitios} sitio(s) y hay ${n}`)
  }
  for (const [clave, e] of Object.entries(inv)) {
    if (!sinMarca.has(clave)) errores.push(`${clave}: entrada sin sitio (la lista sólo encoge)`)
    if (!CLASES.has(e.clase) || (e.motivo?.trim().length ?? 0) < 30) errores.push(`${clave}: sin clase o sin motivo`)
  }
  return errores
}

/** La marca que cubre al sitio, o el motivo por el que ninguna lo cubre. */
export function marcaValida(s: Sitio): string | null {
  const scope = ambito(s.nodo)
  const primera = Math.min(s.nodo.getStart(), ...escriturasVigiladas(scope).map(e => e.pos))
  const marcas: ts.CallExpression[] = []
  const ver = (n: ts.Node) => {
    if (n !== scope && ts.isFunctionLike(n)) return
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'declararVersionPropia') marcas.push(n)
    ts.forEachChild(n, ver)
  }
  ver(scope)
  if (!marcas.length) return 'sin marca en la misma función'
  const motivos = marcas.map(m => {
    if (!ts.isAwaitExpression(m.parent) || !ts.isExpressionStatement(m.parent.parent)) return 'marca sin await'
    for (let p: ts.Node = m.parent.parent; p !== scope; p = p.parent) {
      if (CONDICIONALES.has(p.kind)) return 'marca dentro de una condición'
      if (ts.isBinaryExpression(p) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(p.operatorToken.kind))
        return 'marca dentro de una condición'
    }
    const [tx, id] = m.arguments.map(a => a.getText())
    if (m.getEnd() > primera) return 'marca después de la primera escritura vigilada'
    const ayudante = llamadasConElTx(scope, tx).find(c => c.getStart() < m.getStart())
    if (ayudante) return `marca después de un ayudante que recibe el tx (${ayudante.expression.getText()})`
    if (s.tx && tx !== s.tx) return `marca con otro tx (${tx} ≠ ${s.tx})`
    const ids = s.ids ?? (s.id ? [s.id] : [])
    if (ids.length && !ids.includes(id)) return `marca con otro id (${id})`
    return null
  })
  return motivos.includes(null) ? null : motivos[0]
}

const todos = archivosTs(SRC).flatMap(f => sitios(path.relative(SRC, f), fs.readFileSync(f, 'utf8')))

describe('hz:e313e873:D1 · la versión de la cuenta: marca o motivo', () => {
  it('cada comparación de la versión declara la marca o está en la lista revisada, con su número de sitios', () => {
    expect(revisarInventario(todos, inventario)).toEqual([])
  })

  describe('el revisor de la marca', () => {
    const uno = (cuerpo: string) => {
      const encontrados = sitios('x.ts', `export async function f(tx, orderId, v) { ${cuerpo} }`)
      expect(encontrados).toHaveLength(1)
      return marcaValida(encontrados[0])
    }
    const sitio = `await tx.order.update({ where: { id: orderId, version: v }, data: { total: 1 } })`

    it('acepta la marca esperada, sin condición, antes, con el mismo tx e id', () => {
      expect(uno(`await declararVersionPropia(tx, orderId); ${sitio}`)).toBeNull()
    })
    it.each([
      ['después del sitio', `${sitio}; await declararVersionPropia(tx, orderId)`, 'después'],
      ['dentro de un if', `if (v) { await declararVersionPropia(tx, orderId) } ${sitio}`, 'condición'],
      ['con otro tx', `await declararVersionPropia(prisma, orderId); ${sitio}`, 'otro tx'],
      ['con otro id', `await declararVersionPropia(tx, otroId); ${sitio}`, 'otro id'],
      ['sin await', `declararVersionPropia(tx, orderId); ${sitio}`, 'sin await'],
      [
        'después de otra escritura vigilada',
        `await tx.order.updateMany({ where: { id: orderId }, data: { status: 'PENDING' } }); await declararVersionPropia(tx, orderId); ${sitio}`,
        'después',
      ],
      ['fuera del reintento', `await declararVersionPropia(tx, orderId); await reintentar(async () => { ${sitio} })`, 'sin marca'],
    ])('rechaza la marca %s', (_caso, cuerpo, motivo) => {
      expect(uno(cuerpo)).toContain(motivo)
    })

    it('rechaza la marca después de un ayudante que recibe el tx (puede escribir la cuenta)', () => {
      expect(uno(`await recalcularIva(tx, orderId); await declararVersionPropia(tx, orderId); ${sitio}`)).toContain('ayudante')
    })
    it('acepta la marca después de un ayudante que sólo aparta la cuenta', () => {
      expect(uno(`await lockExistingOrderForPayment(tx, { orderId }); await declararVersionPropia(tx, orderId); ${sitio}`)).toBeNull()
    })
    it('en SQL, la marca lleva el id de la cuenta, no otro valor del WHERE', () => {
      const sql = (marca: string) =>
        sitios(
          'x.ts',
          `export async function f(tx, c) { await declararVersionPropia(tx, ${marca}); await tx.$executeRaw\`UPDATE "Order" o SET x = 1 WHERE o."venueId" = \${c.venueId} AND o.id = \${c.id} AND o.version = \${c.version}\` }`,
        )
      expect(marcaValida(sql('c.venueId')[0])).toContain('otro id')
      expect(marcaValida(sql('c.id')[0])).toBeNull()
    })
    it('rechaza la marca después de un ayudante que recibe { tx, orderId }', () => {
      expect(uno(`await recalcular({ tx, orderId }); await declararVersionPropia(tx, orderId); ${sitio}`)).toContain('ayudante')
    })
    it('ve el where que trae la versión con «...» desde una constante', () => {
      const texto = `export async function f(tx, id, v) { const base = { version: v }; await tx.order.updateMany({ where: { id, ...base }, data: {} }) }`
      expect(sitios('x.ts', texto).map(s => s.clave)).toEqual(['x.ts#f'])
    })
    it('ve el where armado antes en una constante', () => {
      const texto = `export async function f(tx, id, v) { const where = { id, version: v }; await tx.order.updateMany({ where, data: {} }) }`
      expect(sitios('x.ts', texto).map(s => s.clave)).toEqual(['x.ts#f'])
    })
    it('una comparación nueva en una función ya revisada no pasa en silencio', () => {
      const dos = sitios(
        'x.ts',
        `export async function f(tx, id, v) { if (order.version !== v) throw 1; await tx.order.updateMany({ where: { id, version: v }, data: {} }) }`,
      )
      const entrada = { clase: 'COMPARA_ANTES', motivo: 'una entrada de prueba con un motivo suficientemente largo', sitios: 1 }
      expect(revisarInventario(dos, { 'x.ts#f': entrada })).toEqual(['x.ts#f: la entrada dice 1 sitio(s) y hay 2'])
    })

    it('ve las tres formas de comparar', () => {
      const texto = `export async function a(tx, o, v) { if (order.version !== v) throw 1 }
        export async function b(tx, c) { await tx.$executeRaw\`UPDATE "Order" o SET x = 1 WHERE o.id = \${c.id} AND o.version = \${c.version}\` }
        export async function c(tx, id, v) { await tx.order.updateMany({ where: { id, version: v }, data: {} }) }
        export async function d(e) { return e?.version !== undefined && fiscal.version === 2 }`
      expect(sitios('x.ts', texto).map(s => s.clave)).toEqual(['x.ts#a', 'x.ts#b', 'x.ts#c'])
    })
  })
})
