/**
 * La base se reinicia y el SERVIDOR deja de usar las conexiones muertas al primer error (hz:17c2d399:D1).
 *
 * Prisma 6 sólo revisa una conexión al prestarla si lleva 15 s sin revisarla, y la que falla regresa al juego: tras un reinicio, con la base ya
 * arriba, todo lo que tomaba una de las muertas contestaba P1017 durante ~14 s (medido el 16-dic-2026). Al primer P1017 se crea otro cliente
 * para lo NUEVO; lo que ya iba termina en el suyo, que se cierra al quedar vacío.
 *
 * 🔴 No cambiarlo por `$disconnect()` del cliente vigente: corta las transacciones interactivas sanas («Response from the Engine was empty»), y
 * una de ésas puede ser un cobro.
 * 🔴 Sólo se repite lo que no pudo escribir: una lectura suelta del ORM, y una transacción cuyo callback no llegó a correr (falló su BEGIN).
 * Un P1017 también puede ser un COMMIT que sí guardó, así que una escritura, un SQL a mano, un lote o una transacción empezada dan su error.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Prisma, type PrismaClient } from '@prisma/client'
import logger from '../config/logger'
import { READ_OPERATIONS } from './requestCancellation'

/** Un cliente de Prisma con su juego de conexiones, y cuánto trabajo suyo sigue vivo. */
interface Juego {
  cliente: PrismaClient
  enCurso: number
  retirado: boolean
}

/** Cada cliente nuevo retiene el hilo ~60 ms y deja ~11 MB: con la base cayéndose en bucle no se crea uno por error. */
const ENTRE_RENOVACIONES_MS = 5_000

let crear: () => PrismaClient
let vigente: Juego
let compartido: PrismaClient
let ultimaRenovacion = -Infinity
let renovaciones = 0

/** Lo repetido no se repite otra vez: una lectura que tumba a la base no debe tumbarla en bucle. */
const repitiendo = new AsyncLocalStorage<true>()

const esConexionMuerta = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'P1017'

function cerrarSiQuedoVacio(juego: Juego): void {
  if (!juego.retirado || juego.enCurso > 0) return
  juego.cliente.$disconnect().catch(error => logger.warn('[base-reiniciada] no se pudo cerrar el juego viejo', { error: String(error) }))
}

/** ¿Ya hay otro juego para repetir? Síncrono a propósito: 18 fallas a la vez hacen un solo cambio. */
function renovarSiMurio(error: unknown, juego: Juego): boolean {
  if (!esConexionMuerta(error)) return false
  if (juego !== vigente) return true
  if (Date.now() - ultimaRenovacion < ENTRE_RENOVACIONES_MS) return false
  ultimaRenovacion = Date.now()
  renovaciones++
  vigente = { cliente: crear(), enCurso: 0, retirado: false }
  juego.retirado = true
  logger.warn('[base-reiniciada] la base cerró una conexión: lo nuevo usa conexiones nuevas', { renovaciones, terminando: juego.enCurso })
  return true
}

/** Corre `trabajo` contándolo en el juego vigente; si se topó con una conexión muerta y se puede, lo repite UNA vez en el nuevo. */
async function conJuego<T>(trabajo: () => Promise<T>, repetir: () => Promise<T> | null): Promise<T> {
  const juego = vigente
  juego.enCurso++
  try {
    return await trabajo()
  } catch (error) {
    const otraVez = renovarSiMurio(error, juego) && !repitiendo.getStore() ? repitiendo.run(true, repetir) : null
    if (!otraVez) throw error
    return await otraVez
  } finally {
    juego.enCurso--
    cerrarSiQuedoVacio(juego)
  }
}

/**
 * El cliente que importa toda la app: un solo objeto que entrega siempre lo del juego vigente. Mientras no haya renovación es el primero, tal cual.
 */
export function clienteQueSeRenueva(crearCliente: () => PrismaClient): PrismaClient {
  crear = crearCliente
  const primero = crear()
  vigente = { cliente: primero, enCurso: 0, retirado: false }
  // El blanco va vacío: Prisma tiene propiedades fijas, y un Proxy sobre el primer cliente no podría entregar las del siguiente.
  compartido = new Proxy({} as PrismaClient, {
    get: (_blanco, llave) => Reflect.get(vigente.cliente, llave),
    set: (_blanco, llave, valor) => Reflect.set(vigente.cliente, llave, valor),
    has: (_blanco, llave) => Reflect.has(vigente.cliente, llave),
    ownKeys: () => Reflect.ownKeys(vigente.cliente),
    getOwnPropertyDescriptor: (_blanco, llave) => {
      const propiedad = Reflect.getOwnPropertyDescriptor(vigente.cliente, llave)
      return propiedad && { ...propiedad, configurable: true }
    },
    defineProperty: (_blanco, llave, propiedad) => Reflect.defineProperty(vigente.cliente, llave, propiedad),
    deleteProperty: (_blanco, llave) => Reflect.deleteProperty(vigente.cliente, llave),
  })
  return compartido
}

/** Cuántas veces se ha renovado en este proceso. */
export const vecesRenovado = (): number => renovaciones

interface Operacion {
  model?: string
  operation: string
  args: unknown
  query: (args: unknown) => Promise<unknown>
  __internalParams?: { transaction?: unknown; dataPath?: string[] }
}

/**
 * Va AL FINAL de la cadena de `prismaClient.ts`: cuenta la transacción completa, con la espera del freno del MCP incluida, en el mismo
 * juego donde va a correr. Lo de adentro de una transacción o de un lote no se toca: responde por ello su `$transaction`.
 */
export const extensionBaseReiniciada = {
  name: 'base-reiniciada',
  query: {
    async $allOperations({ model, operation, args, query, __internalParams: interno }: Operacion) {
      if (interno?.transaction) return query(args)
      return conJuego(
        () => query(args),
        () => {
          // Con `dataPath` (API fluida: `venue.findUnique().staff()`) el resultado se recorta después: repetirla por fuera daría otra forma.
          if (!model || !READ_OPERATIONS.has(operation) || interno?.dataPath?.length) return null
          const delegado = (compartido as any)[model[0].toLowerCase() + model.slice(1)]
          return (async () => await delegado[operation](args))()
        },
      )
    },
  },
  client: {
    $transaction(this: unknown, ...args: unknown[]): Promise<unknown> {
      const { $parent } = Prisma.getExtensionContext(this) as unknown as {
        $parent: { $transaction: (...transactionArgs: unknown[]) => Promise<unknown> }
      }
      const [trabajo, ...opciones] = args
      if (typeof trabajo !== 'function')
        return conJuego(
          () => $parent.$transaction(...args),
          () => null,
        )
      let empezo = false
      const anotado = (tx: unknown) => {
        empezo = true
        return trabajo(tx)
      }
      return conJuego(
        () => $parent.$transaction(anotado, ...opciones),
        () => (empezo ? null : (compartido.$transaction as any)(trabajo, ...opciones)),
      )
    },
  },
} as const
