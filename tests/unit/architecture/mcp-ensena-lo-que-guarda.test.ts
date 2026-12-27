/**
 * hz:39ee10e9:D9 · Lo que el asistente enseña antes del «sí» se prueba contra la base, herramienta por herramienta y dato por dato.
 *
 * Una herramienta nueva que pide confirmar, o un dato (u opción) nuevo en una vieja, no entra sin su caso en `tests/integration/mcp/ensena`
 * (`ensena('<herramienta>', '<modalidad>', ['<dato>', '<dato>=<opción>'], …)`), que revisa el mensaje completo contra lo que se guardó.
 * Lo de antes de D9 está en `mcpViejasSinPrueba.json`: sólo se le quita, nunca se le agrega.
 */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import ts from 'typescript'
import { z } from 'zod'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: new Proxy({}, { get: () => () => undefined }) }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

import { registerAllTools } from '../../../src/mcp/server'
import type { McpScope } from '../../../src/mcp/scope'
import viejas from './mcpViejasSinPrueba.json'

/** Cuántos datos viejos siguen sin prueba. SÓLO BAJA: si te sale rojo por subirlo, falta escribir el caso. */
const TOPE = 1487 // +1 el 27-dic: la guardia empezó a ver `conditions` de `set_merchant_routing_rule`

const CASOS = join(__dirname, '../../integration/mcp/ensena')
/** Con qué se confirma: no es algo que se guarde ni que se enseñe. */
const CONFIRMAR = ['confirm', 'confirmationToken', 'previewToken', 'previewDigest']
type Datos = Record<string, string[]>

/** Los datos que se le pueden pedir, y cada opción de una lista o de un sí/no por separado: con otra opción se guarda otra cosa. */
function datosDelEsquema(esquema: z.ZodRawShape): string[] {
  const opciones = (t: z.ZodTypeAny): string[] => {
    const d = t._def
    if (d.innerType ?? d.schema) return opciones(d.innerType ?? d.schema)
    if (t instanceof z.ZodBoolean) return ['true', 'false']
    if (t instanceof z.ZodEnum) return t.options
    if (t instanceof z.ZodNativeEnum) return Object.values(t.enum).map(String)
    if (t instanceof z.ZodUnion && t.options.every((o: z.ZodTypeAny) => o instanceof z.ZodLiteral))
      return t.options.map((o: any) => `${o.value}`)
    return []
  }
  /**
   * Los campos de adentro de un objeto o de una lista de objetos: un dato nuevo ahí también se guarda. `*`: contenido abierto (acepta lo que
   * sea), así que ningún dato nuevo de adentro se ve aquí.
   */
  const deAdentro = (t: z.ZodTypeAny): [string, z.ZodRawShape] | null => {
    const d = t._def
    if (d.innerType ?? d.schema) return deAdentro(d.innerType ?? d.schema)
    if (t instanceof z.ZodObject) return ['.', d.unknownKeys === 'passthrough' ? { ...t.shape, '*': z.never() } : t.shape]
    if (t instanceof z.ZodUnknown || t instanceof z.ZodAny) return ['.', { '*': z.never() }]
    // Un mapa de valores sueltos (id → número) es UN dato; de cosas con forma propia, contenido abierto.
    if (t instanceof z.ZodRecord) return deAdentro(t._def.valueType) && ['.', { '*': z.never() }]
    const dentro = t instanceof z.ZodArray ? deAdentro(t.element) : null
    return dentro && [`[]${dentro[0]}`, dentro[1]]
  }
  const nombrar = (forma: z.ZodRawShape, antes = ''): string[] =>
    Object.entries(forma).flatMap(([k, t]) => {
      const dato = `${antes}${k}`
      const dentro = deAdentro(t)
      if (dentro) return nombrar(dentro[1], `${dato}${dentro[0]}`)
      return opciones(t).length ? opciones(t).map(o => `${dato}=${o}`) : [dato]
    })
  return nombrar(Object.fromEntries(Object.entries(esquema).filter(([dato]) => !CONFIRMAR.includes(dato))))
}

/** Qué falta para que cada dato tenga su caso, o esté en la lista de lo viejo. */
function loQueFalta(herramientas: Datos, casos: Datos, sinPrueba: Datos): string[] {
  const falla: string[] = []
  for (const [nombre, datos] of Object.entries(herramientas)) {
    if (!casos[nombre] && !sinPrueba[nombre]) falla.push(`${nombre}: escribe su caso en tests/integration/mcp/ensena`)
    for (const dato of datos) {
      const probado = casos[nombre]?.includes(dato)
      const viejo = sinPrueba[nombre]?.includes(dato)
      if (dato.endsWith('*')) {
        if (!viejo) falla.push(`${nombre} · ${dato}: escribe su forma con z.object; así, lo que se le agregue adentro no se ve`)
        continue
      }
      if (!probado && !viejo) falla.push(`${nombre} · ${dato}: escribe su caso en tests/integration/mcp/ensena`)
      if (probado && viejo) falla.push(`${nombre} · ${dato}: ya tiene caso, quítalo de mcpViejasSinPrueba.json y baja TOPE`)
    }
  }
  for (const [de, lista] of [['un caso', casos] as const, ['mcpViejasSinPrueba.json', sinPrueba] as const])
    for (const [nombre, datos] of Object.entries(lista))
      for (const dato of datos)
        if (!herramientas[nombre]?.some(d => d === dato || (d.endsWith('*') && dato.startsWith(d.slice(0, -1)))))
          falla.push(`${nombre} · ${dato}: está en ${de} y la herramienta no lo tiene`)
  return falla
}

const herramientas: Datos = {}
for (const isSuperAdmin of [true, false]) {
  const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), isSuperAdmin } as unknown as McpScope
  const todas = new Map<string, z.ZodRawShape>()
  const tool = (nombre: string, _descripcion: string, esquema: z.ZodRawShape) => todas.set(nombre, esquema ?? {})
  registerAllTools({ tool } as never, scope, { serializedEnabled: true, whiteLabelEnabled: true, catalogEnabled: true })
  // La que prepara lo que otra confirma (`preview_x` → `confirm_x`) recibe los datos: también cuenta.
  for (const [nombre, esquema] of todas)
    if (CONFIRMAR.some(k => k in esquema) || (nombre.startsWith('preview_') && todas.has(nombre.replace('preview_', 'confirm_'))))
      herramientas[nombre] = datosDelEsquema(esquema)
}

/** Lo que declara cada `ensena(…)`, leído del código: si no se puede leer tal cual, no cuenta. */
const casos: Datos = {}
const ilegibles: string[] = []
for (const archivo of readdirSync(CASOS).filter(f => f.endsWith('.test.ts'))) {
  const fuente = ts.createSourceFile(archivo, readFileSync(join(CASOS, archivo), 'utf8'), ts.ScriptTarget.Latest, true)
  const donde = (n: ts.Node) => `${archivo}:${fuente.getLineAndCharacterOfPosition(n.getStart()).line + 1}`
  const ver = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && /^(xit|xdescribe|xtest|fit|fdescribe)$/.test(n.text)) ilegibles.push(`${donde(n)}: apagado`)
    // Sólo si es de una prueba: `pagination.skip` no apaga nada.
    if (ts.isPropertyAccessExpression(n) && /^(it|test|describe)\b.*\.(skip|only|todo|failing)$/.test(n.getText()))
      ilegibles.push(`${donde(n)}: apagado`)
    if (ts.isCallExpression(n) && n.expression.getText() === 'ensena') {
      const [nombre, , datos] = n.arguments
      if (n.parent.parent !== fuente) ilegibles.push(`${donde(n)}: va suelto en el archivo, no adentro de otra cosa`)
      else if (!ts.isStringLiteral(nombre) || !datos || !ts.isArrayLiteralExpression(datos) || !datos.elements.every(ts.isStringLiteral))
        ilegibles.push(`${donde(n)}: escribe la herramienta y sus datos con todas sus letras`)
      else casos[nombre.text] = [...new Set([...(casos[nombre.text] ?? []), ...datos.elements.map(e => (e as ts.StringLiteral).text)])]
    }
    ts.forEachChild(n, ver)
  }
  ver(fuente)
}

it('cada dato de una herramienta que pide confirmar tiene su caso contra la base', () => {
  expect(Object.keys(herramientas).length).toBeGreaterThan(100)
  expect(loQueFalta(herramientas, casos, viejas as Datos)).toEqual([])
})

it('los casos se leen y ninguno está apagado', () => {
  expect(ilegibles).toEqual([])
})

it('lo viejo sin prueba sólo baja', () => {
  expect(Object.values(viejas as Datos).flat().length).toBe(TOPE)
})

describe('la guardia misma', () => {
  const esquema = {
    venueId: z.string(),
    accion: z.enum(['poner', 'quitar']).optional(),
    avisar: z.boolean().default(false),
    confirm: z.boolean(),
  }
  const deHoy = { x: datosDelEsquema(esquema) }

  it('cuenta aparte cada opción y cada sí/no', () => {
    expect(deHoy.x).toEqual(['venueId', 'accion=poner', 'accion=quitar', 'avisar=true', 'avisar=false'])
  })
  it('cuenta también los datos de adentro de una lista', () => {
    const renglon = z.object({ id: z.string(), tipo: z.enum(['a', 'b']).optional() })
    expect(datosDelEsquema({ renglones: z.array(renglon).min(1), nota: z.string() })).toEqual([
      'renglones[].id',
      'renglones[].tipo=a',
      'renglones[].tipo=b',
      'nota',
    ])
  })
  it('contenido abierto: en una nueva hay que escribir su forma; en una vieja, lo que se pruebe de adentro cuenta', () => {
    const abierta = {
      x: datosDelEsquema({
        destinos: z.array(z.record(z.string(), z.unknown())),
        nota: z.unknown().optional(),
        cuantos: z.record(z.string(), z.number()),
      }),
    }
    expect(abierta.x).toEqual(['destinos[].*', 'nota.*', 'cuantos'])
    const caso = { x: ['destinos[].decisiones[].campo', 'cuantos'] }
    expect(loQueFalta(abierta, caso, {})).toEqual([
      'x · destinos[].*: escribe su forma con z.object; así, lo que se le agregue adentro no se ve',
      'x · nota.*: escribe su forma con z.object; así, lo que se le agregue adentro no se ve',
    ])
    expect(loQueFalta(abierta, caso, { x: ['destinos[].*', 'nota.*'] })).toEqual([])
    const conMas = z.object({ id: z.string() }).passthrough()
    expect(datosDelEsquema({ destino: conMas })).toEqual(['destino.id', 'destino.*'])
  })
  it('una herramienta nueva sin caso no pasa, aunque no pida ningún dato', () => {
    expect(loQueFalta(deHoy, {}, {})).toHaveLength(6)
    expect(loQueFalta({ z: [] }, {}, {})).toHaveLength(1)
  })
  it('una opción nueva en una vieja no pasa', () => {
    const probada = { x: deHoy.x.filter(d => d !== 'accion=quitar') }
    expect(loQueFalta(deHoy, probada, {})).toEqual(['x · accion=quitar: escribe su caso en tests/integration/mcp/ensena'])
    expect(loQueFalta(deHoy, probada, { x: ['accion=quitar'] })).toEqual([])
  })
  it('lo que ya tiene caso, o ya no existe, sale de la lista', () => {
    expect(loQueFalta(deHoy, deHoy, { x: ['venueId'], y: ['venueId'] })).toHaveLength(2)
  })
})
