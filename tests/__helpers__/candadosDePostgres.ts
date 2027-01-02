/**
 * Cruces DETERMINISTAS contra Postgres real: detener una transacción con sus candados tomados y OBSERVAR quién la espera.
 *
 * 🔴 Por qué (revisión final y auditoría de Codex del código, 15-oct-2026): las primeras pruebas de concurrencia espiaban el
 * cliente Prisma exterior mientras las lecturas ya ocurrían dentro de `tx`, así que no demostraban que el cruce buscado
 * hubiera pasado. Aquí el cruce se fuerza y se COMPRUEBA en `pg_stat_activity` / `pg_blocking_pids`, no se supone por tiempos.
 */
import type { Prisma, PrismaClient } from '@prisma/client'

/** Rechaza a los `ms` con un mensaje claro: la prueba nunca se cuelga si algo no llega a donde se esperaba. */
export function aTiempo<T>(p: Promise<T>, ms: number, que: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout: ${que}`)), ms).unref())])
}

/**
 * La petición que se queda esperando el candado y se revisa DESPUÉS de esperar otra (`await cambiando`, `await sacando`): si su
 * rechazo llega primero, nadie lo escucha todavía, Node lo da por «rechazo sin manejar» y Jest pone la prueba en rojo con el error
 * suelto, aunque sea el rechazo que la prueba espera (hz:abdd85a0:D6, CI del 13-dic). Se escucha desde que nace; `expect(p).rejects`
 * ve el mismo rechazo.
 */
export function enEspera<T>(p: Promise<T>): Promise<T> {
  p.catch(() => undefined)
  return p
}

export interface TransaccionAparcada {
  /** El pid del backend de la transacción aparcada (resuelve cuando su cuerpo terminó y espera, sin commit). */
  pid: Promise<number>
  /** Deja que haga commit. */
  soltar: () => void
  /** Quita la espía (siempre en un `finally`). */
  restaurar: () => void
}

/**
 * La PRÓXIMA transacción interactiva de `prisma` corre su cuerpo completo y se queda esperando ANTES del commit, con todos sus
 * candados (filas, `pg_advisory_xact_lock`) tomados. Las transacciones siguientes pasan intactas. Su `timeout` sube a 30 s para que
 * Prisma no la corte mientras espera, y se apaga el tope de inactividad de Postgres que pudo poner su cuerpo (el sello de llegada
 * lo pone en 1 s, código r3 #1: una tx aparcada ES una tx inactiva). Salvo con `conSuTimeout`: así se prueba que sus propios topes
 * la cortan (y sueltan los candados).
 */
export function aparcarLaSiguienteTransaccion(prisma: PrismaClient, o: { conSuTimeout?: boolean } = {}): TransaccionAparcada {
  const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
  let soltar: () => void = () => undefined
  const puedeTerminar = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  let usada = false
  const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opciones?: Record<string, unknown>) => {
    if (usada || typeof arg !== 'function') return original(arg, opciones)
    usada = true
    const cuerpo = arg as (tx: any) => Promise<unknown>
    return original(
      async (tx: any) => {
        const r = await cuerpo(tx)
        if (!o.conSuTimeout) await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = 0`
        const [{ pid: propio }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`
        avisar(Number(propio))
        await puedeTerminar
        return r
      },
      o.conSuTimeout ? opciones : { ...(opciones ?? {}), timeout: 30_000 },
    )
  }) as never)
  return { pid, soltar: () => soltar(), restaurar: () => espia.mockRestore() }
}

export interface Espera {
  pid: number
  waitEventType: string | null
  waitEvent: string | null
  query: string
  bloqueadores: number[]
}

/**
 * Espera a que aparezca un backend ESPERANDO un candado que tenga a alguno de `bloqueadoPor` entre sus bloqueadores
 * (`pg_blocking_pids`) y cuya consulta case con `consulta`. Lo devuelve, o `null` si no aparece en `ms`.
 */
export async function esperarBloqueado(
  prisma: PrismaClient,
  e: { bloqueadoPor: number[]; consulta: RegExp; excepto?: number[]; ms?: number },
): Promise<Espera | null> {
  const limite = Date.now() + (e.ms ?? 10_000)
  while (Date.now() < limite) {
    const filas = await prisma.$queryRawUnsafe<
      Array<{ pid: number; wait_event_type: string | null; wait_event: string | null; query: string; bloqueadores: number[] }>
    >(
      `SELECT pid, wait_event_type, wait_event, query, pg_blocking_pids(pid) AS bloqueadores
         FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
    )
    const hallada = filas.find(
      f =>
        !(e.excepto ?? []).includes(Number(f.pid)) &&
        e.consulta.test(f.query) &&
        f.bloqueadores.map(Number).some(b => e.bloqueadoPor.includes(b)),
    )
    if (hallada) {
      return {
        pid: Number(hallada.pid),
        waitEventType: hallada.wait_event_type,
        waitEvent: hallada.wait_event,
        query: hallada.query,
        bloqueadores: hallada.bloqueadores.map(Number),
      }
    }
    await new Promise(r => setTimeout(r, 20))
  }
  return null
}

/**
 * Un cruce forzado: `primero` corre hasta dejar su transacción con los candados tomados y sin commit; entonces arranca `segundo` y se
 * COMPRUEBA en Postgres que espera a la primera en una consulta que case con `espera`. Luego se suelta y se devuelven los dos. Quien
 * llama se asegura de que no quede trabajo en segundo plano: la transacción aparcada tiene que ser la de `primero`.
 */
export async function cruzar<A, B>(
  prisma: PrismaClient,
  primero: () => Promise<A>,
  segundo: () => Promise<B>,
  espera: RegExp,
  antesDelSegundo?: () => void,
): Promise<readonly [A, B]> {
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  const corriendo: Promise<unknown>[] = []
  let a!: Promise<A>
  let b!: Promise<B>
  let bloqueado: unknown = null
  try {
    a = primero()
    corriendo.push(a)
    const pid = await aTiempo(aparcada.pid, 15_000, 'la primera transacción no llegó a su commit')
    antesDelSegundo?.()
    b = segundo()
    corriendo.push(b)
    bloqueado = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: espera })
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
    await Promise.allSettled(corriendo)
  }
  expect(bloqueado).not.toBeNull()
  return [await a, await b] as const
}

/** Las dos llegan con la fila de la cita ocupada y pasan en el orden en que se formaron. */
export const formadasEnLaCita = <A, B>(prisma: PrismaClient, id: string, primera: () => Promise<A>, segunda: () => Promise<B>) =>
  formadas(prisma, tx => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`, primera, segunda)

/**
 * Todas llegan con las filas que toma `tapar` ocupadas y pasan en el orden en que se formaron: cada una ya está detenida en Postgres cuando
 * sigue la otra. No toca el cliente de la aplicación: `prisma` sólo tapa y mira, y puede ser otro.
 */
export async function formadas<T extends readonly unknown[]>(
  prisma: PrismaClient,
  tapar: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ...enFila: { [K in keyof T]: () => Promise<T[K]> }
) {
  let soltar!: () => void
  const suelta = new Promise<void>(r => (soltar = r))
  let avisar!: (pid: number) => void
  const tomada = new Promise<number>(r => (avisar = r))
  const tapon = prisma.$transaction(
    async tx => {
      await tapar(tx)
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(pid)
      await suelta
    },
    { timeout: 30_000 },
  )
  const corriendo: Promise<unknown>[] = []
  try {
    const pids = [await aTiempo(tomada, 10_000, 'nadie tomó las filas')]
    for (const corre of enFila) {
      const suya = corre()
      corriendo.push(suya)
      suya.catch(() => undefined)
      const espera = await esperarBloqueado(prisma, { bloqueadoPor: pids, excepto: pids, consulta: /./ })
      if (!espera) throw new Error(`la ${corriendo.length}.ª no se detuvo en el candado de quien llegó antes`)
      pids.push(espera.pid)
    }
  } finally {
    soltar()
    await Promise.allSettled([...corriendo, tapon])
  }
  await tapon
  return Promise.allSettled(corriendo) as Promise<{ -readonly [K in keyof T]: PromiseSettledResult<T[K]> }>
}
