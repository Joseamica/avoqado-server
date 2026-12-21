/**
 * Varias cajas (hz:de3ca3e4:D1): la caja de un PAGO la escribe UN solo lugar (`cajaDelCobro.ts` la resuelve y la extensión de Prisma
 * `extensionAparatoDelPos` la pone en el `payment.create`), y la caja de un APARATO sólo su lista cerrada de escritores (Tasks 10-11).
 * Así nadie guarda una caja sin pasar por la validación de sucursal (nada en la base impide una caja de otra sucursal).
 * Lee el código como árbol de TypeScript, como `prismaExtensionChainGuard.test.ts`.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

const SRC = path.resolve(__dirname, '../../../../src')
const CAMPOS = new Set(['cashRegisterId', 'sinCaja', 'horaDelCobro'])
const OPERACIONES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert'])

const ESCRITORES_DEL_PAGO = new Set(['services/shared/cajaDelCobro.ts', 'utils/aparatoDelPos.ts'])
/**
 * Los que pueden cambiar la caja de un aparato. Task 10 (D-M18): los creadores, el cambio de tipo y la mudanza de sucursal, todos
 * con `cajaPorDefectoDelNegocio`, y la apertura de caja de un POS en «Ninguna» (I1). La Task 11 agrega `setCajaDelAparato`, el que el dueño ELIGE.
 */
const ESCRITORES_DEL_APARATO = new Set<string>([
  'controllers/superadmin/onboarding.controller.ts',
  'services/superadmin/bulkVenueCreation.service.ts',
  'services/dashboard/tpv.dashboard.service.ts',
  'services/dashboard/terminals.superadmin.service.ts',
  'services/dashboard/terminalOrder/terminalOrder.service.ts',
  'services/dashboard/terminal-migration.service.ts',
  'services/mobile/deviceRegistry.service.ts',
  'services/tpv/command-queue.service.ts',
  'services/shared/turnoDeCaja.ts',
  'services/shared/setCajaDelAparato.ts',
])

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name)
    return e.isDirectory() ? archivos(full) : e.name.endsWith('.ts') ? [full] : []
  })
}

/** `<algo>.payment.create(...)`, `tx['terminal'].update(...)`: el modelo y la operación, o null. */
function escritura(node: ts.CallExpression): { modelo: string; op: string } | null {
  const callee = node.expression
  const op = ts.isPropertyAccessExpression(callee) ? callee.name.text : null
  if (!op || !OPERACIONES.has(op)) return null
  const receptor = (callee as ts.PropertyAccessExpression).expression
  const modelo = ts.isPropertyAccessExpression(receptor)
    ? receptor.name.text
    : ts.isElementAccessExpression(receptor) && ts.isStringLiteralLike(receptor.argumentExpression)
      ? receptor.argumentExpression.text
      : null
  return modelo ? { modelo, op } : null
}

/** Los nombres de propiedad de las caja que aparecen DENTRO de los argumentos (`{ cashRegisterId: x }`, `{ sinCaja }`). */
function camposEscritos(node: ts.Node): string[] {
  const vistos: string[] = []
  const visitar = (n: ts.Node) => {
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isIdentifier(n.name) && CAMPOS.has(n.name.text)) {
      vistos.push(n.name.text)
    }
    ts.forEachChild(n, visitar)
  }
  visitar(node)
  return vistos
}

/** Lo que la llamada ESCRIBE: `data`, `create` y `update` del argumento (no el `where`). Un argumento que no es literal, entero. */
function loQueSeEscribe(n: ts.CallExpression): ts.Node[] {
  const [arg] = n.arguments
  if (!arg) return []
  if (!ts.isObjectLiteralExpression(arg)) return [arg]
  return arg.properties.flatMap((p): ts.Node[] =>
    ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ['data', 'create', 'update'].includes(p.name.text)
      ? [p.initializer]
      : ts.isShorthandPropertyAssignment(p) && p.name.text === 'data'
        ? [p]
        : [],
  )
}

function infractores(texto: string, archivo: string, modelo: string): string[] {
  const fuente = ts.createSourceFile(archivo, texto, ts.ScriptTarget.Latest, true)
  const malos: string[] = []
  const visitar = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const w = escritura(n)
      if (w?.modelo === modelo) {
        for (const campo of loQueSeEscribe(n).flatMap(camposEscritos)) malos.push(`${archivo}: ${modelo}.${w.op} escribe ${campo}`)
      }
    }
    ts.forEachChild(n, visitar)
  }
  visitar(fuente)
  return malos
}

const todos = archivos(SRC).map(f => ({ rel: path.relative(SRC, f), texto: fs.readFileSync(f, 'utf8') }))

describe('la caja de un pago y de un aparato tienen escritores contados', () => {
  it('fuera de cajaDelCobro.ts y la extensión, nadie escribe la caja ni la hora del cobro en payment.*', () => {
    const malos = todos.filter(f => !ESCRITORES_DEL_PAGO.has(f.rel)).flatMap(f => infractores(f.texto, f.rel, 'payment'))
    expect(malos).toEqual([])
  })

  it('fuera de la lista de escritores del aparato, nadie escribe su caja en terminal.*', () => {
    const malos = todos.filter(f => !ESCRITORES_DEL_APARATO.has(f.rel)).flatMap(f => infractores(f.texto, f.rel, 'terminal'))
    expect(malos).toEqual([])
  })

  it('la guardia sí ve una escritura (no es una prueba vacía)', () => {
    expect(infractores('tx.payment.create({ data: { venueId, cashRegisterId: x } })', 'a.ts', 'payment')).toHaveLength(1)
    expect(infractores("tx['payment'].updateMany({ where, data: { sinCaja } })", 'a.ts', 'payment')).toHaveLength(1)
    expect(infractores('prisma.terminal.update({ where, data: { cashRegisterId: null } })', 'a.ts', 'terminal')).toHaveLength(1)
    // Leerla o filtrar por ella no es escribirla.
    expect(infractores('tx.payment.updateMany({ where: { cashRegisterId: x }, data: { a: 1 } })', 'a.ts', 'payment')).toEqual([])
    expect(infractores('tx.payment.findFirst({ select: { cashRegisterId: true } })', 'a.ts', 'payment')).toEqual([])
  })
})
