/**
 * Encargos, bloque 1a-3a: mientras un encargo espera en la terminal, ella puede estar cobrándolo. Lo que cambie cuánto debe, o lo cierre,
 * le pregunta antes a `sinEsperarEnLaTerminal`, con la cuenta tomada.
 *
 * Para cambiar la cuenta de un encargo hay que tomarla (`conEncargo({ conCuenta: true })` o `tomarCuentaYEncargo`): por ahí se encuentra a
 * quién le toca. Una acción nueva aparece aquí sola. Si no tiene que preguntar, va en `NO_PREGUNTAN` con su razón.
 *
 * Lo que NO ve: que pregunte en todos sus caminos, ni a tiempo. Eso lo prueba `tests/integration/workOrders/terminal.integration.test.ts`.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import { fromRoot, listTs, ROOT } from '../../__helpers__/tsGuard'

const PREGUNTAN = [
  'aprobarPorLiga',
  'aprobarPorPersonal',
  'cambiarLoRecibidoAntes',
  'cancelar',
  'cobrar', // abonar
  'entregar',
  'perdonar',
  'registrarCorreccion',
  'registrarRegreso',
  'todaviaLoDebe',
]
const NO_PREGUNTAN: Record<string, string> = {
  mandarALaTerminal: 'es quien la pone a esperar',
  quitarDeLaTerminal: 'es quien la quita',
  deshacerEntrega: 'entregar sí preguntó, y uno entregado no se manda a la terminal: aquí ya no puede estar esperando',
}

const CARPETA = path.join(ROOT, 'src/services/workOrders')
const leer = (archivo: string) => fs.readFileSync(archivo, 'utf8')

/** Cada función de la carpeta con su texto. */
const funciones = new Map<string, string>()
for (const archivo of listTs(CARPETA)) {
  if (path.basename(archivo) === 'candado.ts') continue // la puerta misma
  ts.createSourceFile(archivo, leer(archivo), ts.ScriptTarget.Latest, true).forEachChild(nodo => {
    if (ts.isFunctionDeclaration(nodo) && nodo.name) funciones.set(nodo.name.text, nodo.getText())
    if (ts.isVariableStatement(nodo)) for (const d of nodo.declarationList.declarations) funciones.set(d.name.getText(), d.getText())
  })
}

const llama = (texto: string, nombre: string) => new RegExp(`\\b${nombre}\\(`).test(texto)
/** Ella, o alguna que llama. */
const pregunta = (nombre: string, vistas = new Set<string>()): boolean => {
  vistas.add(nombre)
  const texto = funciones.get(nombre)!
  return (
    llama(texto, 'sinEsperarEnLaTerminal') ||
    [...funciones.keys()].some(otra => !vistas.has(otra) && llama(texto, otra) && pregunta(otra, vistas))
  )
}

describe('Encargos: esperando en la terminal', () => {
  it('toda acción que toma la cuenta está aquí, diga que pregunta o por qué no', () => {
    const laToman = [...funciones]
      .filter(([, texto]) => /\bconCuenta: true\b|\btomarCuentaYEncargo\(/.test(texto))
      .map(([nombre]) => nombre)
    expect(laToman.sort()).toEqual([...PREGUNTAN, ...Object.keys(NO_PREGUNTAN)].sort())
  })

  it.each(PREGUNTAN)('%s pregunta si está esperando', nombre => {
    expect(pregunta(nombre)).toBe(true)
  })

  it('ese 409 lo contesta una sola función', () => {
    const quienes = listTs(path.join(ROOT, 'src')).filter(archivo => leer(archivo).includes("'WORK_ORDER_AT_TERMINAL'"))
    expect(quienes.map(fromRoot)).toEqual(['src/services/workOrders/contenido.ts'])
  })
})
