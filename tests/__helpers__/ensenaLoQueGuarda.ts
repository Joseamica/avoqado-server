/**
 * hz:39ee10e9:D9 · Lo que el asistente enseña antes del «sí» es lo que ese «sí» guarda.
 *
 * El mensaje se escribe por PARTES y cada parte trae su comprobante: una fila que cambió, algo que sigue igual o una regla. Las partes unidas
 * son el mensaje completo, así que una frase de más no cabe sin comprobante; y todo lo que cambió en la base tiene que estar en alguna parte,
 * así que lo que se calla tampoco pasa.
 */
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { DIRECTORY_TOOLS } from '../../src/mcp/directory/catalog'
import type { conectarPorElCatalogo } from './mcp-por-el-catalogo'
import { type Cambio, type Fila, fotoDeLaBase, fotoQuieta, type Foto, loQueCambio } from './loQueCambio'
import { conFormaReal, datosDelPedido } from './datosDeLaHerramienta'

export interface Efecto {
  tabla: string
  /** De quién es la fila: columnas que la identifican, hayan cambiado o no. */
  es: Fila
  /** Cómo estaba. Obligatorio si la fila ya existía. */
  de?: Fila
  /** Cómo queda. `null`: la fila se borra. */
  a: Fila | null
  /** Cuántas filas quedan así; sin decirlo, una. Dos devoluciones de un «sí» dejan dos encargos iguales. */
  cuantas?: number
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
  /**
   * Cómo contesta al terminar, completo; sólo se callan la hora de ahora y el id que no se presta a duda (`paymentId`, si se habló de un solo
   * pago). Como función, recibe lo que se guardó: para repetir un dato que nace al guardarse (un folio).
   */
  contesta: Fila | ((guardado: Cambio[]) => Fila | Promise<Fila>)
  /**
   * Lo que contesta distinto al repetir la misma confirmación, si no guarda su primera respuesta (`alreadyRecorded` y su aviso).
   * `undefined`: ese dato ya no viene.
   */
  alRepetir?: Caso['contesta']
  /**
   * Lo que ya se conocía antes de pedir (quien pide, la sucursal), y los totales que se dicen y la base no guarda, tal como se leen
   * («$1,250.50»). Un nombre o una descripción con un precio adentro se declara COMPLETO («Vela (2 por $999.00)»): su importe sólo se
   * perdona ahí, no en las demás frases (Codex r10 del código #3).
   */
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
  /** Tablas que se escriben sin esperarlas: la foto no se toma hasta que llegue su fila. */
  llegaDespues?: string[]
  /** La que prepara y otra confirma (`preview_x` → `confirm_x`): con qué se confirma, y dónde deja lo preparado (no es lo que se autoriza). */
  loConfirma?: { herramienta: string; con: (vista: any) => Record<string, unknown>; borrador: string[] }
  /** La que trae su propio token en vez del que pone el catálogo: qué se copia de la vista previa a la confirmación, además de lo pedido. */
  copia?: string[]
}
type Conectado = Awaited<ReturnType<typeof conectarPorElCatalogo>>
/** `certificado`: el mismo asistente por `/mcp/directory`, que esconde algunos datos a propósito. */
type Conexion = Conectado & { certificado?: Conectado }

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
    ? Object.entries(dato)
        .flatMap(([k, v]) => (/id$/i.test(k) && typeof v === 'string' ? [`${camino}${k}=${v}`] : idsDe(v, `${camino}${k}.`)))
        // Una respuesta leída de la base trae sus llaves en otro orden.
        .sort()
    : []
const enLista = <T>(x: T | T[]) => (Array.isArray(x) ? x : [x])
const cambiosDe = (a: Foto, b: Foto, borrador: string[] = []) =>
  loQueCambio(a, b).filter(c => !APARTE.has(c.tabla) && !borrador.includes(c.tabla))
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

/** Cada valor de un dato con su camino (`pago.monto`). Un comparador de jest cuenta como un valor. */
const hojas = (dato: unknown, camino = ''): Array<[string, unknown]> =>
  dato && typeof dato === 'object' && typeof (dato as any).asymmetricMatch !== 'function' && !sinNada(dato)
    ? Object.entries(dato).flatMap(([k, v]) => hojas(v, camino ? `${camino}.${k}` : k))
    : [[camino, dato]]
/** En pesos y sin signo (una baja se guarda en negativo): los centavos se reconocen por su nombre (`…Cents`), nunca por si acaso. */
const enPesos = (camino: string, n: number) => Math.abs(/cents$/i.test(camino) ? n / 100 : n)
/** Los números de un dato, también los de adentro. */
const numerosDe = (dato: unknown) => hojas(dato).flatMap(([k, v]) => (typeof v === 'number' && v ? [enPesos(k, v)] : []))
const decimales = new Set(
  Prisma.dmmf.datamodel.models.flatMap(m =>
    m.fields.filter(f => f.type === 'Decimal').map(f => `${m.dbName ?? m.name}.${f.dbName ?? f.name}`),
  ),
)
/** El dinero de una fila, en pesos: 50 puntos, 50 piezas o un 50 % no respaldan un «$50.00» (Codex r5 del código #14). */
const dineroDe = (tabla: string, fila: Fila | null | undefined, tipo = fila?.type) =>
  Object.entries(fila ?? {}).flatMap(([k, v]) => {
    const esDinero =
      /cents$/i.test(k) ||
      (decimales.has(`${tabla}.${k}`) &&
        !/quantity|stock|percent|rate|weight|units/i.test(k) &&
        // El valor de un descuento es dinero sólo si es de importe fijo: el de una cortesía es 100 %.
        (k !== 'value' || /FIXED/.test(String(tipo))))
    return typeof v === 'number' && esDinero ? [enPesos(k, v)] : []
  })
/** Lo que va entre «» lo escribió una persona, y puede traer sus propias comillas: se quita de adentro hacia afuera. */
const sinLoCitado = (frase: string): string => {
  const sin = frase.replace(/«[^«»]*»/g, '')
  return sin === frase ? sin : sinLoCitado(sin)
}
/** De qué tabla dice ser un id, por su nombre: `payment.id`, `payments.0.id` y `paymentId` son de `Payment`. */
const tablaQueDice = (camino: string) =>
  (/(\w+?)s?\.\d+\.id$/.exec(camino) ?? /(\w+)\.id$/.exec(camino) ?? /(\w+)Id$/.exec(camino))?.[1].toLowerCase()

/**
 * Lo que se contesta al terminar, completo (Codex r3 del código #14): cada dato lo escribe el caso con su valor. Sólo se puede callar
 * una hora de ahora y un id sin duda de cuál es (`sinDuda`). `enLaBase`: si ese número existe en lo que se guardó.
 */
function comprobarRespuesta(
  respuesta: unknown,
  contesta: Fila,
  sinDuda: (camino: string, id: unknown) => boolean,
  enLaBase: (n: number) => boolean,
) {
  expect(respuesta).toMatchObject(contesta)
  const escrito = new Set(hojas(contesta).flatMap(([k, v]) => (typeof (v as any)?.asymmetricMatch === 'function' ? [] : [k])))
  const mal = hojas(respuesta).flatMap(([k, v]) => {
    if (typeof v === 'number' && v && !enLaBase(enPesos(k, v))) return [`  ${k}: ${v} no es de nada que se haya guardado`]
    if (escrito.has(k) || (typeof v === 'string' && esDeAhora(v.replace(/Z$/, '')))) return []
    if (sinDuda(k, v)) return []
    return [`  ${k}: ${JSON.stringify(v)} no está en \`contesta\``]
  })
  exigir(!mal.length, `Al terminar contestó algo sin comprobar:\n${mal.join('\n')}`)
}

const confirmar = (c: Conexion, herramienta: string, vista: any, otra?: Caso['loConfirma']) =>
  otra
    ? c.call(otra.herramienta, { ...otra.con(vista), confirm: true })
    : c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })

/** Pide la vista previa y comprueba que pedirla no guardó nada. */
async function pedirVista(
  c: Conexion,
  herramienta: string,
  { pedir, loConfirma: otra, copia }: Pick<Caso, 'pedir' | 'loConfirma' | 'copia'>,
) {
  const antes = await fotoDeLaBase()
  const vista = await c.call(herramienta, pedir)
  exigir((otra ? vista.canConfirm : vista.requiresConfirmation) === true, `No pidió confirmar: ${JSON.stringify(vista)}`)
  if (copia) {
    exigir(!vista.confirmationArguments, 'El catálogo ya dice con qué se confirma: quita `copia`')
    vista.confirmationArguments = { ...pedir, ...Object.fromEntries(copia.map(k => [k, vista[k]])) }
  }
  // La que dice en `confirmationPayload` con qué exactamente se confirma: se copia tal cual.
  if (vista.confirmationPayload) {
    exigir(!vista.confirmationArguments, 'Dice dos veces con qué se confirma')
    vista.confirmationArguments = vista.confirmationPayload
    delete vista.confirmationPayload
  }
  // Todo lo que pide la que confirma: así la guardia la da por probada junto con la que prepara.
  if (otra) expect(Object.keys({ ...otra.con(vista), confirm: true }).sort()).toEqual(Object.keys(c.esquema(otra.herramienta)).sort())
  const escribio = cambiosDe(antes, await fotoQuieta(), otra?.borrador)
  exigir(!escribio.length, `Pedir la vista previa ya guardó algo:\n${enCorto(escribio)}`)
  return vista
}

export async function comprobarQueEnsena(c: Conexion, herramienta: string, caso: Caso): Promise<void> {
  const borrador = caso.loConfirma?.borrador
  const vista = await pedirVista(c, herramienta, caso)
  const { message, mensaje, ...datos } = Object.fromEntries(Object.entries(vista).filter(([k]) => !PROTOCOLO.has(k)))
  expect(message ?? mensaje).toBe(caso.mensaje.map(p => p.dice).join(' '))
  expect(datos).toEqual(caso.datos ?? {})
  // La que también sale en el catálogo certificado dice ahí lo mismo antes del «sí», aunque ese catálogo esconda datos sueltos. Lo que ahí no
  // se puede pedir (surtir en cajas, el descuento automático) no aplica.
  const seOfrece = () => z.object(c.certificado!.esquema(herramienta)).strict().safeParse(caso.pedir).success
  if (c.certificado && DIRECTORY_TOOLS.has(herramienta) && seOfrece()) {
    const alla = await c.certificado.call(herramienta, caso.pedir)
    expect([alla.requiresConfirmation, alla.message ?? alla.mensaje]).toEqual([true, message ?? mensaje])
  }

  const antes = await fotoDeLaBase()
  const resultado = await confirmar(c, herramienta, vista, caso.loConfirma)
  const llego = (f: Foto) => (caso.llegaDespues ?? []).every(t => cambiosDe(antes, f).some(x => x.tabla === t))
  let despues = await fotoQuieta()
  for (let i = 0; i < 20 && !llego(despues); i++) despues = await fotoQuieta()
  exigir(llego(despues), `Nunca llegó lo de ${caso.llegaDespues}`)
  const cambios = cambiosDe(antes, despues, borrador)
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
      exigir(
        casan.length === (e.cuantas ?? 1),
        `«${parte.dice}» anuncia ${JSON.stringify(e)} y casan ${casan.length} filas de:\n${enCorto(cambios)}`,
      )
      for (const una of casan) {
        exigir(!deEstaFrase.has(una), `«${parte.dice}» anuncia dos cosas y las dos son la misma fila: ${JSON.stringify(e)}`)
        deEstaFrase.add(una)
        const vistas = ensenadas.get(una) ?? new Set<string>()
        Object.keys({ ...e.es, ...e.a }).forEach(k => vistas.add(k))
        ensenadas.set(una, vistas)
        conocidos.add(JSON.stringify(una.fila.id))
      }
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

  // Un importe que se dice, antes o al terminar, es dinero que se guardó, o un total que el caso declara tal como se lee («$1,250.50»).
  // Antes, el de ESA frase: el mínimo de compra no respalda un máximo falso.
  const deLaFrase = (p: Parte) => {
    if ('sigueIgual' in p) return dineroDe(p.sigueIgual.tabla, p.sigueIgual.es)
    if (!('guarda' in p)) return []
    return enLista(p.guarda).flatMap(e => [e.es, e.de, e.a].flatMap(f => dineroDe(e.tabla, f, { ...e.es, ...e.a }.type)))
  }
  // Al terminar, sólo lo que cambió: un saldo que ya estaba ahí y nadie tocó no es de lo que se habla.
  const alTerminar = [
    ...cambios.flatMap(x => [x.antes, x.despues].flatMap(f => dineroDe(x.tabla, f, x.fila.type))),
    ...caso.mensaje.flatMap(deLaFrase),
  ]
  const numeros = new Set([...cambios.flatMap(x => [x.fila, x.antes]), caso.conocidos, caso.mensaje].flatMap(numerosDe))
  const enLaBase = (n: number) => numeros.has(n)
  const conPrecio = caso.conocidos.filter((v): v is string => typeof v === 'string' && /[^\s]\s*\$\d|\$[\d,.]+\s*[^\s\d,.]/.test(v))
  const sinSusNombres = (frase: string) => conPrecio.reduce((f, nombre) => f.split(nombre).join(''), frase)
  for (const [frase, pesos] of [
    ...caso.mensaje.map(p => [p.dice, deLaFrase(p)] as const),
    [String(resultado.message ?? resultado.mensaje ?? ''), alTerminar] as const,
  ])
    for (const [importe] of sinLoCitado(sinSusNombres(frase)).matchAll(/\$[\d,]+(\.\d+)?/g)) {
      const n = Number(importe.replace(/[$,]/g, ''))
      exigir(pesos.includes(n) || caso.conocidos.includes(importe), `«${frase}»: ${importe} no es de nada que se haya guardado.`)
    }
  const con = async (f: Caso['contesta']) => (typeof f === 'function' ? await f(cambiosDe(antes, despues)) : f)
  const contesta = await con(caso.contesta)
  // Que un id ya se conozca no dice que sea el de esto: tiene que ser de la tabla que dice su nombre y el único de ella del que se habló.
  const tablaDe = new Map([...despues.values()].map(x => [x.fila.id, x.tabla]))
  const hablados = [...tablaDe].filter(([id]) => conocidos.has(JSON.stringify(id)))
  const sinDuda = (camino: string, id: unknown) => {
    const tabla = hablados.find(([suyo]) => suyo === id)?.[1]
    return tabla?.replace(/_/g, '').toLowerCase() === (tablaQueDice(camino) ?? '') && hablados.filter(([, t]) => t === tabla).length === 1
  }
  comprobarRespuesta(resultado, contesta, sinDuda, enLaBase)

  // 3. Repetir la misma confirmación (se perdió la respuesta) no guarda ni manda nada otra vez, y no contesta «ya cambió».
  const repetida = await confirmar(c, herramienta, vista, caso.loConfirma)
  // Repetir vuelve a preguntarle a Stripe cómo va ESA devolución: sólo se mueve la hora de la siguiente pregunta.
  const otraPregunta = (x: Cambio) =>
    x.tabla === 'OnlineOrderCardRefund' &&
    x.antes &&
    x.despues &&
    Object.keys(x.despues).every(k => k === 'updatedAt' || k === 'nextCheckAt')
  const otraVez = cambiosDe(despues, await fotoQuieta()).filter(x => !otraPregunta(x))
  exigir(!otraVez.length, `Repetir la confirmación volvió a guardar:\n${enCorto(otraVez)}`)
  exigir(!repetida.stale && !repetida.needsInput, `Repetir la confirmación contestó: ${JSON.stringify(repetida)}`)
  // Y contesta lo que ya se hizo: un error distinto también dejaría la base igual.
  if (repetida.primeraRespuesta) expect(repetida.primeraRespuesta).toEqual(resultado)
  else {
    const siguen = (f: Fila) => Object.fromEntries(Object.entries(f).filter(([k]) => !(k in ya) || ya[k] !== undefined))
    const ya = await con(caso.alRepetir ?? {})
    comprobarRespuesta(repetida, siguen({ ...contesta, ...ya }), sinDuda, enLaBase)
    // Lo que al repetir contesta `null` tampoco trae ya el id de la primera vez.
    expect(idsDe(repetida)).toEqual(idsDe(Object.fromEntries(Object.entries(siguen(resultado)).filter(([k]) => ya[k] !== null))))
  }
  if (caso.mandado) expect(caso.mandado.leer()).toEqual(caso.mandado.es)
}

/** Otra persona cambia algo mientras se lee la vista previa: el «sí» ya no aplica nada y se pide otra. */
export async function comprobarQueSeDetiene(
  c: Conexion,
  herramienta: string,
  { pedir, entretanto }: { pedir: Record<string, unknown>; entretanto: () => Promise<unknown> },
): Promise<void> {
  const vista = await pedirVista(c, herramienta, { pedir })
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
    expect([...datos].sort()).toEqual(datosDelPedido(conFormaReal(herramienta, c.esquema(herramienta)), caso.pedir).sort())
    await comprobarQueEnsena(c, herramienta, caso)
  })
}
