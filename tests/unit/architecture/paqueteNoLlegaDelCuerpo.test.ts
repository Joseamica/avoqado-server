/**
 * hz:433063d4:D18 (v42): el contrato interno de «Devolver paquete» (`IssueRefundInput.paquete`) NUNCA llega del cuerpo HTTP. Toda
 * entrada de `src/controllers` y `src/mcp` que llame a `issueRefund`/`issuePosRefund`/`refundPayment` (se buscan solas: una nueva también se revisa)
 * arma su argumento ahí mismo, campo por campo: ni una variable, ni una copia del cuerpo, ni el nombre `paquete`. Sólo la puerta lo arma.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'

const ROOT = path.join(__dirname, '../../..')
const CARPETAS = ['src/controllers', 'src/mcp']
const REEMBOLSOS = new Set(['issueRefund', 'issuePosRefund', 'refundPayment'])
/** Llamadas que pueden recibir una variable, `archivo#variable` → por qué es seguro. Hoy ninguna. */
const VARIABLES_PERMITIDAS: Record<string, string> = {}

/** Sin paréntesis ni conversiones de tipo: `(x as any)` es `x`. */
function pelar(n: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n)
    ? pelar(n.expression)
    : n
}

/** Lo que podría colar `paquete` en un objeto: su nombre, una llave calculada o la copia de algo que no se ve aquí. */
function problemasDelObjeto(objeto: ts.ObjectLiteralExpression): string[] {
  const deLaCopia = (expresion: ts.Expression): string[] => {
    const e = pelar(expresion)
    if (ts.isObjectLiteralExpression(e)) return problemasDelObjeto(e)
    if (ts.isConditionalExpression(e)) return [...deLaCopia(e.whenTrue), ...deLaCopia(e.whenFalse)]
    return [`copia «${e.getText()}»`]
  }
  return objeto.properties.flatMap(p => {
    if (ts.isSpreadAssignment(p)) return deLaCopia(p.expression)
    if (ts.isComputedPropertyName(p.name)) return [`llave calculada «${p.name.getText()}»`]
    return p.name.text === 'paquete' ? ['nombra «paquete»'] : []
  })
}

/** Cada llamada a un reembolso del archivo, con lo que tiene de inseguro. */
function revisar(archivo: string, texto: string, permitidas = VARIABLES_PERMITIDAS): Array<{ linea: number; problemas: string[] }> {
  const fuente = ts.createSourceFile(archivo, texto, ts.ScriptTarget.Latest, true)
  // `import { issueRefund as devolver }`: se sigue por su nombre de origen.
  const alias = new Map<string, string>()
  const llamadas: Array<{ linea: number; problemas: string[] }> = []
  const visitar = (n: ts.Node): void => {
    if (ts.isImportSpecifier(n)) alias.set(n.name.text, (n.propertyName ?? n.name).text)
    if (ts.isCallExpression(n)) {
      const f = pelar(n.expression)
      const nombre = ts.isIdentifier(f) ? (alias.get(f.text) ?? f.text) : ts.isPropertyAccessExpression(f) ? f.name.text : ''
      if (REEMBOLSOS.has(nombre)) {
        const argumento = n.arguments[0] && pelar(n.arguments[0])
        const problemas = !argumento
          ? ['sin argumento']
          : ts.isObjectLiteralExpression(argumento)
            ? problemasDelObjeto(argumento)
            : permitidas[`${archivo}#${argumento.getText()}`]?.trim()
              ? []
              : [`recibe «${argumento.getText()}» y no un objeto armado ahí`]
        llamadas.push({ linea: fuente.getLineAndCharacterOfPosition(n.getStart()).line + 1, problemas })
      }
    }
    ts.forEachChild(n, visitar)
  }
  visitar(fuente)
  return llamadas
}

function archivosDe(carpeta: string): string[] {
  return fs.readdirSync(path.join(ROOT, carpeta), { withFileTypes: true }).flatMap(e => {
    const ruta = `${carpeta}/${e.name}`
    return e.isDirectory() ? archivosDe(ruta) : /\.tsx?$/.test(e.name) ? [ruta] : []
  })
}

const leer = (archivo: string) => fs.readFileSync(path.join(ROOT, archivo), 'utf8')
const problemasDe = (texto: string) => revisar('prueba.ts', texto).flatMap(l => l.problemas)

describe('el paquete no llega del cuerpo HTTP', () => {
  const entradas = CARPETAS.flatMap(archivosDe)
    .map(archivo => ({ archivo, texto: leer(archivo) }))
    .filter(({ texto }) => /issue(?:Pos)?Refund|refundPayment/.test(texto))
    .map(({ archivo, texto }) => ({ archivo, llamadas: revisar(archivo, texto) }))
    .filter(e => e.llamadas.length > 0)

  it('el recorrido encuentra las entradas de hoy (no está vacío)', () => {
    expect(entradas.map(e => e.archivo)).toEqual(
      expect.arrayContaining([
        'src/controllers/dashboard/refund.dashboard.controller.ts',
        'src/controllers/mobile/refund.mobile.controller.ts',
        'src/mcp/tools/payments.ts',
      ]),
    )
  })

  it('toda entrada que devuelve arma su argumento campo por campo', () => {
    const malas = entradas.flatMap(e => e.llamadas.flatMap(l => l.problemas.map(p => `${e.archivo}:${l.linea} ${p}`)))
    expect(malas).toEqual([])
  })
})

describe('la guarda ve lo que tiene que ver', () => {
  const POS = 'src/controllers/mobile/refund.mobile.controller.ts'
  const LLAMADA = 'await issuePosRefund({'

  it('el controlador real del POS, mutado: copiar el cuerpo con una conversión de tipo truena', () => {
    const real = leer(POS)
    expect(real.split(LLAMADA)).toHaveLength(2)
    expect(revisar(POS, real).flatMap(l => l.problemas)).toEqual([])
    const mutado = real.replace(LLAMADA, `${LLAMADA} ...(req.body as any),`)
    expect(revisar(POS, mutado).flatMap(l => l.problemas)).toEqual(['copia «req.body»'])
  })

  it('el controlador real del POS, mutado: pasar una variable truena, salvo con su permiso escrito', () => {
    const mutado = leer(POS).replace(LLAMADA, 'await issuePosRefund(entrada); void ({')
    expect(revisar(POS, mutado).flatMap(l => l.problemas)).toEqual(['recibe «entrada» y no un objeto armado ahí'])
    expect(revisar(POS, mutado, { [`${POS}#entrada`]: 'la arma la puerta' }).flatMap(l => l.problemas)).toEqual([])
    expect(revisar(POS, mutado, { [`${POS}#entrada`]: ' ' }).flatMap(l => l.problemas)).toHaveLength(1)
  })

  it.each([
    ['issueRefund(req.body)', 'recibe «req.body» y no un objeto armado ahí'],
    ['issueRefund(entrada as any)', 'recibe «entrada» y no un objeto armado ahí'],
    ['issueRefund({ ...req.body })', 'copia «req.body»'],
    ['issueRefund({ ...leerCuerpo(req) })', 'copia «leerCuerpo(req)»'],
    ['issueRefund({ ...(x ? req.body : {}) })', 'copia «req.body»'],
    ['issueRefund({ ...(x ? { ...body } : {}) })', 'copia «body»'],
    ['issueRefund({ paquete })', 'nombra «paquete»'],
    ["issueRefund({ 'paquete': x })", 'nombra «paquete»'],
    ['issueRefund({ ...(x ? { paquete } : {}) })', 'nombra «paquete»'],
    ['issueRefund({ [llave]: x })', 'llave calculada «[llave]»'],
    ['servicio.issuePosRefund(entrada)', 'recibe «entrada» y no un objeto armado ahí'],
    ["import { issueRefund as devolver } from './x'\ndevolver(entrada)", 'recibe «entrada» y no un objeto armado ahí'],
  ])('%s → truena', (texto, esperado) => expect(problemasDe(texto)).toEqual([esperado]))

  it('lo que las entradas de hoy sí usan pasa: campos sueltos y copias de un literal', () => {
    const texto = 'issueRefund({ venueId, note: x, ...(note ? { note } : {}), ...{ amount: 1 }, reglas: (tx: T) => otra(tx, { ...body }) })'
    expect(revisar('prueba.ts', texto)).toEqual([{ linea: 1, problemas: [] }])
  })
})
