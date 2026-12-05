import prisma from '@/utils/prismaClient'
import { SingleFlightCache, type PollWorkLimiter } from '@/services/customer-display/pollWork'

/**
 * Varias cajas (hz:de3ca3e4:D1, Task 9): qué caja de la sucursal está abierta, para el sondeo de cada aparato. UNA lectura por
 * sucursal por ventana, compartida por todos sus aparatos (sin N+1). Abrir y cerrar llaman `olvidarCajasAbiertas` tras su commit, así
 * que el siguiente sondeo ya ve el cambio; el TTL es sólo el respaldo de un escritor que no avise (renombrar una caja, borrar un negocio).
 *
 * ponytail: mapa en memoria de UNA instancia (el servidor corre una sola; sin Redis). Con dos instancias, el olvido de una no llega a la
 * otra y ésa vería lo viejo hasta 30 s: pasar a una fila con versión por sucursal.
 */
export type SesionAbierta = { sesionId: string; abiertaPor: string; abiertaA: Date }
export type CajasDeLaSucursal = {
  /** Caja → su gaveta abierta. La principal va con la llave 'PRINCIPAL'; una extra, con su id. */
  abiertas: Map<string | 'PRINCIPAL', SesionAbierta>
  /** id de caja extra → su nombre (también las archivadas: un aparato pudo quedarse con una). */
  nombres: Map<string, string>
}

const TTL_MS = 30_000
const cache = new SingleFlightCache<CajasDeLaSucursal>({ ttlMs: TTL_MS, maxEntradas: 2_000 })

async function leer(venueId: string): Promise<CajasDeLaSucursal> {
  const [sesiones, cajas] = await Promise.all([
    // Todas las abiertas de la sucursal: una por caja (índices únicos parciales). El tope sólo acota una base rota.
    prisma.cashDrawerSession.findMany({
      where: { venueId, status: 'OPEN' },
      select: { id: true, cashRegisterId: true, openedByName: true, openedAt: true },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: 100,
    }),
    prisma.cashRegister.findMany({ where: { venueId }, select: { id: true, name: true }, orderBy: { id: 'asc' }, take: 500 }),
  ])
  const abiertas = new Map<string | 'PRINCIPAL', SesionAbierta>()
  for (const s of sesiones) {
    const llave = s.cashRegisterId ?? 'PRINCIPAL'
    // La más reciente gana si una base rota trae dos de la misma caja (vienen ordenadas de la más nueva a la más vieja).
    if (!abiertas.has(llave)) abiertas.set(llave, { sesionId: s.id, abiertaPor: s.openedByName, abiertaA: s.openedAt })
  }
  return { abiertas, nombres: new Map(cajas.map(c => [c.id, c.name])) }
}

/** Lo guardado y vigente, sin consultar. */
export function peekCajasDeLaSucursal(venueId: string): CajasDeLaSucursal | undefined {
  return cache.peek(venueId)
}

/** Con `limiter` (el sondeo) la lectura ocupa SU lugar del tope y, sin lugar, no corre (`PollWorkSaturated`). */
export function cajasDeLaSucursal(venueId: string, o: { limiter?: PollWorkLimiter } = {}): Promise<CajasDeLaSucursal> {
  return cache.get(venueId, () => leer(venueId), o)
}

export async function cajasAbiertas(venueId: string): Promise<Map<string | 'PRINCIPAL', SesionAbierta>> {
  return (await cajasDeLaSucursal(venueId)).abiertas
}

/** Tras el COMMIT de una apertura o un cierre: el siguiente sondeo de la sucursal vuelve a leer. Nunca lanza. */
export function olvidarCajasAbiertas(venueId: string): void {
  cache.olvidar(venueId)
}

export function resetCajasAbiertasForTests(): void {
  cache.clearForTests()
}
