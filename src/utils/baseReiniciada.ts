/**
 * La base se reinicia y el SERVIDOR saca las conexiones muertas al primer error (hz:17c2d399:D1).
 *
 * Prisma 6 sólo revisa una conexión al prestarla si lleva 15 s sin revisarla, y una consulta suelta que falla la REGRESA al juego: tras un
 * corte corto (<15 s) de la base, con ella ya arriba, lo que tomaba una muerta contestaba P1017 hasta ~14 s (medido el 16-dic-2026). En
 * cambio, una transacción que no puede ni empezar en ella SÍ la saca. Así que al primer P1017 se abren tantas transacciones vacías como
 * conexiones caben en el juego: las muertas salen (1 a 40 ms) y las sanas ni se enteran.
 *
 * 🔴 No cambiarlo por `$disconnect()`: corta las transacciones interactivas sanas, y una puede ser un cobro. Tampoco por un cliente nuevo: un
 * lote cuyas consultas se prepararon con los dos clientes se parte y deja de ser todo o nada (Codex r1).
 * 🔴 Sólo se repite lo que no pudo escribir: una lectura suelta del ORM, y una transacción cuyo callback no llegó a correr (falló su BEGIN).
 * Un P1017 también puede ser un COMMIT que sí guardó: una escritura, un SQL a mano, un lote o una transacción empezada dan su error.
 */
import { Prisma, type PrismaClient } from '@prisma/client'
import logger from '../config/logger'
import { READ_OPERATIONS, refuseNewWork } from './requestCancellation'

/** Topes para no estorbar: con el juego lleno, la limpieza suelta su turno pronto, y quien espera la limpieza sigue aunque no acabe. */
const TURNO_MS = 250
const ESPERA_MS = 500

let cliente: Pick<PrismaClient, '$transaction'> | undefined
let conexiones = 0
let limpieza: Promise<void> | undefined
let limpiezas = 0

/** Con qué cliente se limpia (el base, sin extensiones) y cuántas conexiones caben en su juego. Lo llama `prismaClient.ts` al crearlo. */
export function limpiarCon(base: Pick<PrismaClient, '$transaction'>, url: string | undefined): void {
  cliente = base
  conexiones = Number(url?.match(/[?&]connection_limit=(\d+)/)?.[1] ?? 18)
}

/** Cuántas veces se ha limpiado en este proceso. */
export const vecesLimpiado = (): number => limpiezas

const esConexionMuerta = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'P1017'

/** Una sola limpieza a la vez: las que fallan juntas esperan la misma. Nunca lanza; si la base sigue abajo, no arregla nada y ya. */
function sacarLasMuertas(): Promise<void> {
  limpieza ??= (async () => {
    limpiezas++
    const inicio = Date.now()
    // Todas a la vez a propósito: de una en una, el juego prestaría varias veces la misma conexión sana.
    const resultados = await Promise.allSettled(
      Array.from({ length: conexiones }, async () => cliente?.$transaction(async () => undefined, { maxWait: TURNO_MS })),
    )
    limpieza = undefined
    logger.warn('[base-reiniciada] la base cerró conexiones: se sacaron las muertas', {
      muertas: resultados.filter(r => r.status === 'rejected' && esConexionMuerta(r.reason)).length,
      ms: Date.now() - inicio,
      limpiezas,
    })
  })()
  return limpieza
}

/** Corre la operación; si se topó con una conexión muerta, limpia, y si no alcanzó a escribir nada la repite UNA vez. */
async function conLimpieza<T>(operacion: () => Promise<T>, sePuedeRepetir: () => boolean): Promise<T> {
  try {
    return await operacion()
  } catch (error) {
    if (!esConexionMuerta(error)) throw error
    const limpia = sacarLasMuertas()
    if (!sePuedeRepetir()) throw error
    let reloj: NodeJS.Timeout | undefined
    await Promise.race([limpia, new Promise(seguir => (reloj = setTimeout(seguir, ESPERA_MS)))])
    clearTimeout(reloj)
    // La repetición entra por debajo del freno del MCP: si mientras tanto cancelaron la petición, se rechaza como cualquier lectura nueva.
    const cancelada = refuseNewWork()
    if (cancelada) throw cancelada
    return operacion()
  }
}

interface Operacion {
  model?: string
  operation: string
  args: unknown
  query: (args: unknown) => Promise<unknown>
  __internalParams?: { transaction?: unknown }
}

/**
 * En la cadena de `prismaClient.ts` va después de todas las de consultas y antes de la de transacciones: el `$transaction` de aquí abre con su
 * cliente padre, y sólo así el `tx` conserva el freno del MCP, el aparato y el candado de ventas apagadas.
 * Lo de adentro de una transacción o de un lote no se toca: responde por ello su `$transaction`.
 */
export const extensionBaseReiniciada = {
  name: 'base-reiniciada',
  query: {
    async $allOperations({ model, operation, args, query, __internalParams: interno }: Operacion) {
      if (interno?.transaction) return query(args)
      return conLimpieza(
        () => query(args),
        () => !!model && READ_OPERATIONS.has(operation),
      )
    },
  },
  client: {
    $transaction(this: unknown, ...args: unknown[]): Promise<unknown> {
      const { $parent } = Prisma.getExtensionContext(this) as unknown as {
        $parent: { $transaction: (...transactionArgs: unknown[]) => Promise<unknown> }
      }
      const [trabajo, ...opciones] = args
      const esLote = typeof trabajo !== 'function'
      let empezo = false
      const anotado = esLote
        ? trabajo
        : (tx: unknown) => {
            empezo = true
            return trabajo(tx)
          }
      return conLimpieza(
        () => $parent.$transaction(anotado, ...opciones),
        () => !esLote && !empezo,
      )
    },
  },
} as const
