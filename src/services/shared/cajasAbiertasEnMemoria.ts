import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { SingleFlightCache, type PollWorkLimiter } from '@/services/customer-display/pollWork'
import logger from '@/config/logger'
import { leerVersionDeCajas } from './versionDeCajas'
import { NOMBRE_DE_LA_PRINCIPAL, NOMBRE_DE_NINGUNA, cajaDeLaFicha, type Caja } from './cajaDelAparato'

/**
 * Varias cajas (hz:de3ca3e4:D1, Task 9): qué caja de la sucursal está abierta, para el sondeo de cada aparato. UNA lectura por
 * sucursal por ventana, compartida por todos sus aparatos (sin N+1). Abrir y cerrar llaman `olvidarCajasAbiertas` tras su commit, así
 * que el siguiente sondeo ya ve el cambio; el TTL es sólo el respaldo de un escritor que no avise (renombrar una caja, borrar un negocio).
 *
 * ponytail: mapa en memoria de UNA instancia (el servidor corre una sola; sin Redis). Con dos instancias, el olvido de una no llega a la
 * otra y ésa serviría lo viejo hasta 30 s; el POS no lo aplica porque trae un número menor (S1/A1), sólo tarda en ver lo nuevo.
 */
export type SesionAbierta = { sesionId: string; abiertaPor: string; abiertaA: Date }
export type CajasDeLaSucursal = {
  /** Caja → su gaveta abierta. La principal va con la llave 'PRINCIPAL'; una extra, con su id. */
  abiertas: Map<string | 'PRINCIPAL', SesionAbierta>
  /** id de caja extra → su nombre (también las archivadas: un aparato pudo quedarse con una). */
  nombres: Map<string, string>
  /**
   * hz:de3ca3e4:D1 (salida A, S2): el número de las cajas de la sucursal en ESTA foto. Sale de la misma lectura que lo demás, y cada
   * cambio lo sube en su propia transacción (S1), así que es exactamente el de este estado. 0 = nunca cambió nada.
   */
  version: bigint
  /** id de cada aparato de la sucursal → su caja asignada, de la misma foto (el sondeo la toma de aquí, no de la fila leída antes). */
  terminales: Map<string, { cashRegisterId: string | null; sinCaja: boolean }>
}

const TTL_MS = 30_000
const cache = new SingleFlightCache<CajasDeLaSucursal>({ ttlMs: TTL_MS, maxEntradas: 2_000 })

/**
 * La foto de la sucursal: número, gavetas abiertas, nombres y la caja de cada aparato, en UNA transacción `REPEATABLE READ` (Postgres
 * fija la foto en la primera consulta: todo lo demás ve ese mismo instante). Exportada para S3 (/current arma su respuesta de aquí).
 */
export async function leerFotoDeLaSucursal(venueId: string): Promise<CajasDeLaSucursal> {
  return prisma.$transaction(tx => leerFotoEn(tx, venueId), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

type LectorDeLaFoto = Pick<Prisma.TransactionClient, '$queryRaw' | 'cashDrawerSession' | 'cashRegister' | 'terminal'>

/** La foto con una transacción ya abierta (S3: /current arma su respuesta y su foto en la MISMA `REPEATABLE READ`). */
export async function leerFotoEn(tx: LectorDeLaFoto, venueId: string): Promise<CajasDeLaSucursal> {
  const version = await leerVersionDeCajas(tx, venueId)
  return armar(version, ...(await leerLoDeLaFoto(tx, venueId)))
}

/**
 * Codex a-codigo r2 #1: la foto SIN transacción (cuando la de /current falló). Lee el número, la foto y otra vez el número: todo escritor
 * sube el número en la misma transacción que su cambio, así que si no se movió, la foto es exactamente la de ese número. Si se movió,
 * `null` (sin foto, como antes; el POS espera la siguiente).
 */
export async function leerFotoSinTransaccion(db: LectorDeLaFoto, venueId: string): Promise<CajasDeLaSucursal | null> {
  const antes = await leerVersionDeCajas(db, venueId)
  const lo = await leerLoDeLaFoto(db, venueId)
  return (await leerVersionDeCajas(db, venueId)) === antes ? armar(antes, ...lo) : null
}

function leerLoDeLaFoto(tx: LectorDeLaFoto, venueId: string) {
  return Promise.all([
    // Todas las abiertas de la sucursal: una por caja (índices únicos parciales). El tope sólo acota una base rota.
    tx.cashDrawerSession.findMany({
      where: { venueId, status: 'OPEN' },
      select: { id: true, cashRegisterId: true, openedByName: true, openedAt: true },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: 100,
    }),
    tx.cashRegister.findMany({ where: { venueId }, select: { id: true, name: true }, orderBy: { id: 'asc' }, take: 500 }),
    // ponytail: tope de 2,000 aparatos por sucursal; uno que no venga en la foto hace que el sondeo relea una vez y, si sigue sin
    // venir, omita su huella (nunca inventa su caja).
    tx.terminal.findMany({
      where: { venueId },
      select: { id: true, cashRegisterId: true, sinCaja: true },
      orderBy: { id: 'asc' },
      take: 2_000,
    }),
  ])
}

function armar(
  version: bigint,
  sesiones: Array<{ id: string; cashRegisterId: string | null; openedByName: string; openedAt: Date }>,
  cajas: Array<{ id: string; name: string }>,
  aparatos: Array<{ id: string; cashRegisterId: string | null; sinCaja: boolean }>,
): CajasDeLaSucursal {
  const abiertas = new Map<string | 'PRINCIPAL', SesionAbierta>()
  for (const s of sesiones) {
    const llave = s.cashRegisterId ?? 'PRINCIPAL'
    // La más reciente gana si una base rota trae dos de la misma caja (vienen ordenadas de la más nueva a la más vieja).
    if (!abiertas.has(llave)) abiertas.set(llave, { sesionId: s.id, abiertaPor: s.openedByName, abiertaA: s.openedAt })
  }
  return {
    abiertas,
    nombres: new Map(cajas.map(c => [c.id, c.name])),
    version,
    terminales: new Map(aparatos.map(t => [t.id, { cashRegisterId: t.cashRegisterId, sinCaja: t.sinCaja }])),
  }
}

/** Lo guardado y vigente, sin consultar. */
export function peekCajasDeLaSucursal(venueId: string): CajasDeLaSucursal | undefined {
  return cache.peek(venueId)
}

/** Con `limiter` (el sondeo) la lectura ocupa SU lugar del tope y, sin lugar, no corre (`PollWorkSaturated`). */
export function cajasDeLaSucursal(venueId: string, o: { limiter?: PollWorkLimiter } = {}): Promise<CajasDeLaSucursal> {
  return cache.get(venueId, () => leerFotoDeLaSucursal(venueId), o)
}

export async function cajasAbiertas(venueId: string): Promise<Map<string | 'PRINCIPAL', SesionAbierta>> {
  return (await cajasDeLaSucursal(venueId)).abiertas
}

/** Tras el COMMIT de un cambio de las cajas (S1): el siguiente sondeo de la sucursal vuelve a leer. Nunca lanza. */
export function olvidarCajasAbiertas(venueId: string): void {
  cache.olvidar(venueId)
}

export function resetCajasAbiertasForTests(): void {
  cache.clearForTests()
}

/** `cajaDelAparato` del sondeo (y `fotoDeLaCaja` de S3): la caja del aparato, su gaveta abierta si la hay, y el número de la foto. */
export interface CajaDelSondeo {
  id: string | null
  nombre: string
  ninguna: boolean
  abierta: { sesionId: string; abiertaPor: string; abiertaA: string } | null
  /**
   * hz:de3ca3e4:D1 (salida A, S2): el número de las cajas de la sucursal en esta foto, en TEXTO decimal (el `bigint` no se serializa
   * en JSON y un `number` perdería precisión). El POS aplica la foto sólo si el número no es menor que el que ya conoce.
   */
  version: string
}

/** S2/S3: lo que la foto dice de [caja]. Lanza si la caja no aparece en la sucursal (quien llama omite la huella o manda `null`). */
export function fotoDeLaCaja(caja: Caja, cajas: CajasDeLaSucursal): CajaDelSondeo {
  const version = cajas.version.toString()
  if (caja.tipo === 'NINGUNA') return { id: null, nombre: NOMBRE_DE_NINGUNA, ninguna: true, abierta: null, version }
  const llave = caja.tipo === 'EXTRA' ? caja.id : 'PRINCIPAL'
  const nombre = caja.tipo === 'EXTRA' ? cajas.nombres.get(caja.id) : NOMBRE_DE_LA_PRINCIPAL
  if (nombre === undefined) throw new Error('La caja del aparato no es de esta sucursal')
  const s = cajas.abiertas.get(llave)
  return {
    id: caja.tipo === 'EXTRA' ? caja.id : null,
    nombre,
    ninguna: false,
    abierta: s ? { sesionId: s.sesionId, abiertaPor: s.abiertaPor, abiertaA: s.abiertaA.toISOString() } : null,
    version,
  }
}

/** S2: la caja de [terminalId] tomada de la MISMA foto (no de la fila del aparato leída antes). Lanza si el aparato no viene en ella. */
export function fotoDelAparato(terminalId: string, cajas: CajasDeLaSucursal): CajaDelSondeo {
  const ficha = cajas.terminales.get(terminalId)
  if (!ficha) throw new Error('El aparato no viene en la foto de la sucursal')
  return fotoDeLaCaja(cajaDeLaFicha(ficha), cajas)
}

/**
 * S3: la foto de HOY de [caja], leída DESPUÉS del commit de un cambio (abrir, cerrar, el 409): se olvida lo guardado y se lee, así que
 * cualquier lectura que la sirva arrancó después del commit. 🔴 Nunca lanza (r2 #7): si no se pudo leer, `null` y la respuesta de la
 * operación ya guardada sale igual; el POS espera la siguiente foto.
 */
export async function fotoDeHoy(venueId: string, caja: Caja): Promise<CajaDelSondeo | null> {
  try {
    olvidarCajasAbiertas(venueId)
    return fotoDeLaCaja(caja, await cajasDeLaSucursal(venueId))
  } catch (error) {
    logger.warn('[caja] no se pudo leer la foto de las cajas tras el cambio; la respuesta sale sin ella', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
