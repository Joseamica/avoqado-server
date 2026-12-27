/**
 * hz:39ee10e9:D9 · Lo que el asistente enseña antes del «sí» es lo que ese «sí» guarda.
 *
 * El mensaje se escribe por PARTES y cada parte trae su comprobante: una fila que cambió, algo que sigue igual o una regla. Las partes unidas
 * son el mensaje completo, así que una frase de más no cabe sin comprobante; y todo lo que cambió en la base tiene que estar en alguna parte,
 * así que lo que se calla tampoco pasa.
 */
import { Prisma } from '@prisma/client'
import type { conectarPorElCatalogo } from './mcp-por-el-catalogo'
import { type Cambio, type Fila, fotoDeLaBase, fotoQuieta, type Foto, loQueCambio } from './loQueCambio'

export interface Efecto {
  tabla: string
  /** De quién es la fila: columnas que la identifican, hayan cambiado o no. */
  es: Fila
  /** Cómo estaba. Obligatorio si la fila ya existía. */
  de?: Fila
  /** Cómo queda. `null`: la fila se borra. */
  a: Fila | null
}
export type Parte = { dice: string } & (
  | { guarda: Efecto | Efecto[] }
  /** Filas que existen antes y después con esto mismo. Lo demás de esas filas, si cambió, se declara aparte. */
  | { sigueIgual: { tabla: string; es: Fila } }
  /** Lo que depende de lo que pase después: por qué no se puede comprobar aquí y dónde se comprueba. */
  | { regla: string }
)
export interface Caso {
  pedir: Record<string, unknown>
  mensaje: Parte[]
  /** Todo lo demás que trae la vista previa, completo: un dato suelto también puede mentir. */
  datos?: Record<string, unknown>
  /** Cómo contesta al terminar. */
  contesta: Record<string, unknown>
  /** Personas y sucursales que ya se conocían antes de pedir (quien pide, la sucursal). */
  conocidos: unknown[]
  /**
   * Lo que se guarda y no se enseña, y por qué. 'Tabla': una fila nueva de la que ninguna frase habla. 'Tabla.columna': una columna de una
   * fila que ya existía o de la que ya se habló. Un número, un id o un sí/no interno tiene que repetir algo ya enseñado.
   * De quién es (`servedById`, `customerId`…) y en qué estado queda (`status`) dicen además su valor, `[valor, por qué]`: que ya se conozca no
   * dice que esté en la persona correcta (Codex r1 y r2 del código #14).
   */
  interno?: Record<string, string | [valor: unknown, porque: string]>
  /** Lo que se le mandó a un proveedor (Stripe, la terminal): se revisa al confirmar y otra vez después de repetir. */
  mandado?: { leer: () => unknown; es: unknown }
}
type Conexion = Awaited<ReturnType<typeof conectarPorElCatalogo>>

/** Lo que agrega el catálogo para confirmar: no es lo que se enseña. */
const PROTOCOLO = new Set([
  'ok',
  'requiresConfirmation',
  'confirmationArguments',
  'confirmationToken',
  'confirmationInstruction',
  'expiresInSeconds',
  'avisoDeRepeticion',
])
const TECNICAS = new Set(['id', 'updatedAt', 'version'])
/** De quién es y en qué estado queda. */
const DE_QUIEN_O_COMO =
  /^(status|\w+Status|(\w*(staff|customer|waiter|promoter|supervisor)|served|processed|created|reviewed|updated|authorized|applied)(By)?Id)$/i
/** Con qué nace cada columna si nadie dice nada: eso no hay que explicarlo; un «no» o un 0 que alguien escribió, sí. */
const deFabrica = new Map<string, unknown>(
  Prisma.dmmf.datamodel.models.flatMap(m => m.fields.map(f => [`${m.dbName ?? m.name}.${f.dbName ?? f.name}`, f.default] as const)),
)
const sinNada = (v: unknown) => v === '' || igual(v, []) || igual(v, {})
/** Una hora de ahora la pone el sistema; otra fecha la eligió alguien. */
const esDeAhora = (v: unknown) => typeof v === 'string' && Math.abs(Date.parse(`${v}Z`) - Date.now()) < 5 * 60_000
/** La bitácora y el recibo de la confirmación: no son lo que la persona autoriza. */
const APARTE = new Set(['ActivityLog', 'mcp_confirmation_receipts'])
const igual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** Igual, o como pida un comparador de jest (`expect.objectContaining(…)`), para un dato guardado adentro de otro. */
const cumple = (valor: unknown, pedido: any) =>
  typeof pedido?.asymmetricMatch === 'function' ? pedido.asymmetricMatch(valor) : igual(valor, pedido)
const tiene = (fila: Fila | null, piezas: Fila | undefined) => Object.entries(piezas ?? {}).every(([k, v]) => !!fila && cumple(fila[k], v))
/** Los ids de una respuesta, con su camino: al repetir tienen que ser los mismos (el mismo pago, no otro igual). */
const idsDe = (dato: unknown, camino = ''): string[] =>
  dato && typeof dato === 'object'
    ? Object.entries(dato).flatMap(([k, v]) =>
        /id$/i.test(k) && typeof v === 'string' ? [`${camino}${k}=${v}`] : idsDe(v, `${camino}${k}.`),
      )
    : []
const enLista = <T>(x: T | T[]) => (Array.isArray(x) ? x : [x])
const cambiosDe = (a: Foto, b: Foto) => loQueCambio(a, b).filter(c => !APARTE.has(c.tabla))
const enCorto = (cambios: Cambio[]) =>
  cambios.map(c => `  ${c.tabla} ${c.id} ${JSON.stringify(c.antes)} → ${JSON.stringify(c.despues)}`).join('\n')

/** Los valores de un dato, también los de adentro. Lo que se pidió y NO se aplica (`requested…`) no cuenta como dicho. */
const sueltos = (dato: unknown): unknown[] =>
  dato && typeof dato === 'object'
    ? Object.entries(dato)
        .filter(([k]) => !k.startsWith('requested'))
        .flatMap(([, v]) => sueltos(v))
    : [dato]

function exigir(cumple: boolean, falla: string): asserts cumple {
  if (!cumple) throw new Error(falla)
}

/** Nombre de cada dato que se pide, como lo cuenta la guardia: los de adentro con su camino y los que eligen entre opciones con su opción. */
export function datosDe(pedir: Record<string, unknown>, opciones: (dato: string) => boolean, dentro = ''): string[] {
  const todos = Object.entries(pedir).flatMap(([k, valor]) => {
    const dato = `${dentro}${k}`
    if (Array.isArray(valor) && valor.some(v => v && typeof v === 'object')) return valor.flatMap(v => datosDe(v, opciones, `${dato}[].`))
    if (valor && typeof valor === 'object' && !Array.isArray(valor)) return datosDe(valor as Record<string, unknown>, opciones, `${dato}.`)
    return [opciones(dato) ? `${dato}=${valor}` : dato]
  })
  return [...new Set(todos)]
}

const confirmar = (c: Conexion, herramienta: string, vista: any) =>
  c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })

/** Pide la vista previa y comprueba que pedirla no guardó nada. */
async function pedirVista(c: Conexion, herramienta: string, pedir: Record<string, unknown>) {
  const antes = await fotoDeLaBase()
  const vista = await c.call(herramienta, pedir)
  exigir(vista.requiresConfirmation === true, `No pidió confirmar: ${JSON.stringify(vista)}`)
  const escribio = cambiosDe(antes, await fotoQuieta())
  exigir(!escribio.length, `Pedir la vista previa ya guardó algo:\n${enCorto(escribio)}`)
  return vista
}

export async function comprobarQueEnsena(c: Conexion, herramienta: string, caso: Caso): Promise<void> {
  const vista = await pedirVista(c, herramienta, caso.pedir)
  const { message, mensaje, ...datos } = Object.fromEntries(Object.entries(vista).filter(([k]) => !PROTOCOLO.has(k)))
  expect(message ?? mensaje).toBe(caso.mensaje.map(p => p.dice).join(' '))
  expect(datos).toEqual(caso.datos ?? {})

  const antes = await fotoDeLaBase()
  const resultado = await confirmar(c, herramienta, vista)
  expect(resultado).toMatchObject(caso.contesta)
  const despues = await fotoQuieta()
  const cambios = cambiosDe(antes, despues)
  if (caso.mandado) expect(caso.mandado.leer()).toEqual(caso.mandado.es)

  // 1. Lo anunciado pasó: cada efecto es UNA fila distinta, con su dueño, cómo estaba y cómo quedó.
  const ensenadas = new Map<Cambio, Set<string>>()
  const conocidos = new Set([...caso.conocidos, ...sueltos(datos)].map(v => JSON.stringify(v)))
  const conocer = (f: Fila | null | undefined) => Object.values(f ?? {}).forEach(v => conocidos.add(JSON.stringify(v)))
  for (const parte of caso.mensaje) {
    if ('sigueIgual' in parte) {
      const { tabla, es } = parte.sigueIgual
      const filas = (f: Foto) => [...f.values()].filter(x => x.tabla === tabla && tiene(x.fila, es)).map(x => x.id)
      exigir(filas(antes).length > 0, `«${parte.dice}»: antes de confirmar no hay ninguna fila de ${tabla} así.`)
      exigir(igual(filas(antes), filas(despues)), `«${parte.dice}»: sí cambió.`)
      filas(antes).forEach(id => conocidos.add(JSON.stringify(id)))
    }
    if (!('guarda' in parte)) continue
    const deEstaFrase = new Set<Cambio>()
    for (const e of enLista(parte.guarda)) {
      const casan = cambios.filter(
        x =>
          x.tabla === e.tabla &&
          tiene(x.fila, e.es) &&
          // De una fila nueva también se puede exigir que algo quede vacío (`columna: null`).
          (e.a === null ? x.despues === null : tiene(x.antes === null ? x.fila : x.despues, e.a)) &&
          (x.antes === null ? !e.de : x.despues === null || (!!e.de && tiene(x.antes, e.de))),
      )
      exigir(casan.length === 1, `«${parte.dice}» anuncia ${JSON.stringify(e)} y casan ${casan.length} filas de:\n${enCorto(cambios)}`)
      exigir(!deEstaFrase.has(casan[0]), `«${parte.dice}» anuncia dos cosas y las dos son la misma fila: ${JSON.stringify(e)}`)
      deEstaFrase.add(casan[0])
      const vistas = ensenadas.get(casan[0]) ?? new Set<string>()
      Object.keys({ ...e.es, ...e.a }).forEach(k => vistas.add(k))
      ensenadas.set(casan[0], vistas)
      conocidos.add(JSON.stringify(casan[0].fila.id))
      ;[e.es, e.de, e.a].forEach(conocer)
    }
  }

  // 2. Lo que pasó se anunció: cada columna que cambió está en una parte, o es interna y no dice nada nuevo.
  cambios.filter(x => x.antes === null).forEach(x => conocidos.add(JSON.stringify(x.fila.id))) // una fila nueva se cita desde otras nuevas
  const callado: string[] = []
  // Con otra fecha anunciada (una venta de julio), una hora de ahora puede ser la que se quedó sin ponerle esa fecha.
  const conOtraFecha = [...ensenadas].some(([x, columnas]) => columnas.has('createdAt') && !esDeAhora(x.fila.createdAt))
  for (const x of cambios) {
    const vistas = ensenadas.get(x)
    exigir(!!x.despues || !!vistas, `Se borró sin decirlo:\n${enCorto([x])}`)
    for (const [columna, valor] of Object.entries(x.despues ?? {})) {
      if (TECNICAS.has(columna) || vistas?.has(columna)) continue
      const nueva = x.antes === null
      const donde = `${x.tabla}.${columna}`
      const suRazon = caso.interno?.[donde]
      const razon = suRazon ?? (nueva && !vistas ? caso.interno?.[x.tabla] : undefined)
      if (columna === 'createdAt' && esDeAhora(valor) && !conOtraFecha) continue
      if (nueva && igual(valor, deFabrica.get(donde))) continue
      // `[valor, por qué]`: se comprueba tal cual.
      if (Array.isArray(suRazon) && cumple(valor, suRazon[0])) continue
      if (Array.isArray(suRazon) || DE_QUIEN_O_COMO.test(columna)) {
        callado.push(`  ${donde}: ${JSON.stringify(x.antes?.[columna])} → ${JSON.stringify(valor)}: ¿de quién es o cómo queda?`)
        continue
      }
      if (nueva && sinNada(valor) && (vistas || razon)) continue
      const yaDicho = conocidos.has(JSON.stringify(valor))
      // Un 0 o un «no» que alguien escribió en una fila nueva no repite nada: pide su razón.
      if (nueva && (valor === 0 || valor === false)) {
        if (!razon) callado.push(`  ${donde}: ${JSON.stringify(valor)} (${x.id})`)
        continue
      }
      const delicada = typeof valor === 'number' || typeof valor === 'boolean' || /Id$/.test(columna)
      if (delicada ? !(yaDicho && (razon || vistas)) : !razon && !(yaDicho && vistas))
        callado.push(`  ${donde}: ${JSON.stringify(x.antes?.[columna])} → ${JSON.stringify(valor)} (${x.id})`)
    }
    // Una fila que ya existía y nadie anunció es de alguien: tiene que ser de quien ya se habló.
    if (!vistas && x.antes && !conocidos.has(JSON.stringify(x.fila.id))) callado.push(`  ${x.tabla} ${x.id}: ¿de quién es?`)
  }
  exigir(!callado.length, `Se guardó y no se enseñó:\n${callado.join('\n')}`)

  // 3. Repetir la misma confirmación (se perdió la respuesta) no guarda ni manda nada otra vez, y no contesta «ya cambió».
  const repetida = await confirmar(c, herramienta, vista)
  const otraVez = cambiosDe(despues, await fotoQuieta())
  exigir(!otraVez.length, `Repetir la confirmación volvió a guardar:\n${enCorto(otraVez)}`)
  exigir(!repetida.stale && !repetida.needsInput, `Repetir la confirmación contestó: ${JSON.stringify(repetida)}`)
  // Y contesta lo que ya se hizo: un error distinto también dejaría la base igual.
  if (repetida.primeraRespuesta) expect(repetida.primeraRespuesta).toEqual(resultado)
  else {
    expect(repetida).toMatchObject(caso.contesta)
    expect(idsDe(repetida)).toEqual(idsDe(resultado))
  }
  if (caso.mandado) expect(caso.mandado.leer()).toEqual(caso.mandado.es)
}

/** Otra persona cambia algo mientras se lee la vista previa: el «sí» ya no aplica nada y se pide otra. */
export async function comprobarQueSeDetiene(
  c: Conexion,
  herramienta: string,
  { pedir, entretanto }: { pedir: Record<string, unknown>; entretanto: () => Promise<unknown> },
): Promise<void> {
  const vista = await pedirVista(c, herramienta, pedir)
  await entretanto()
  const antes = await fotoQuieta()
  expect(await confirmar(c, herramienta, vista)).toMatchObject({ ok: false, stale: true })
  const guardo = cambiosDe(antes, await fotoQuieta())
  exigir(!guardo.length, `Dijo que no aplicaba y guardó:\n${enCorto(guardo)}`)
}

/**
 * Un caso. `datos`: lo que se le pide, con su opción si elige entre varias (`method=cash`); la guardia
 * (`tests/unit/architecture/mcp-ensena-lo-que-guarda.test.ts`) los lee de aquí para saber qué falta probar.
 */
export function ensena(herramienta: string, modalidad: string, datos: string[], armar: () => Promise<{ c: Conexion } & Caso>): void {
  it(`${herramienta} · ${modalidad}`, async () => {
    const { c, ...caso } = await armar()
    const conOpcion = new Set(datos.filter(d => d.includes('=')).map(d => d.split('=')[0]))
    expect([...datos].sort()).toEqual(datosDe(caso.pedir, d => conOpcion.has(d)).sort())
    await comprobarQueEnsena(c, herramienta, caso)
  })
}
