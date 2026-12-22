import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { closesAt, isValidOrderingHours, proximaApertura } from '../hours'
import { ventaDevuelta } from './lugarEnLaBarra'
import { clasesDeSalida, plazoDe, type ClaseDeSalida, type PlazosDeSalida } from './proyeccion'
import { ventanaDeSalida } from './ventanaDeSalida'

/** Lo que hay que revisar antes de prepararlo. Viaja como dato porque la barra y la clienta leen textos distintos. */
export type AvisoDeSalida = 'CLASE_CANCELADA' | 'BARRA_CERRADA' | 'CON_DEVOLUCION'

const PARA_LA_BARRA: Record<AvisoDeSalida, string> = {
  CLASE_CANCELADA: 'Clase cancelada: confirma antes de preparar',
  BARRA_CERRADA: 'Su clase termina con la barra cerrada: confirma antes de preparar',
  CON_DEVOLUCION: 'Tiene devolución: revisa qué se prepara',
}

/** Lo que leen la caja, el papel y la pantalla de cocina; `null` si no hay nada que revisar. A la clienta no se le manda. */
export const textoParaLaBarra = (avisos: AvisoDeSalida[]): string | null => avisos.map(a => PARA_LA_BARRA[a]).join(' · ') || null

export interface EsperaDeSalida {
  /** A qué hora sale a la cocina; `null` sólo si la reserva ya no existe: toca ya. */
  sale: Date | null
  /** Su clase de hoy; cancelada, con la hora que tenía. `undefined` sólo si la reserva ya no existe. */
  hoy: PlazosDeSalida | undefined
  /** Primero el de su clase (cancelada o, si sigue en pie, barra cerrada) y luego el de la devolución; vacío si no hay nada que revisar. */
  avisos: AvisoDeSalida[]
  /** La venta se devolvió completa: ya no se prepara. */
  devuelta: boolean
}

export const tocaPreparar = (e: EsperaDeSalida, ahora: Date): boolean => !e.sale || e.sale <= ahora

/**
 * Shake al salir (hz:a5bfc2b4:D1): a qué hora sale a la cocina cada pedido ya pagado, y con qué avisos. La hora no depende de cuándo se
 * pregunte: si dependiera, con la barra abierta en ese momento saldría horas antes de su clase. Dos lecturas por página, de uno o de varios
 * negocios, y sólo lee. Lo ya pagado nunca se queda sin hora: lo que no se entiende sale a la de su clase, y si falla la base, truena
 * (quien llama reintenta). Lo que no es de salida no está en el mapa.
 */
export async function esperasDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<{ id: string; venueId: string; orderId: string; salidaDeReservaId: string | null }>,
): Promise<Map<string, EsperaDeSalida>> {
  const deSalida = filas.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const clases = new Map((await clasesDeSalida(db, deSalida)).map(c => [c.id, c]))
  const ventas = new Map((await leerDevoluciones(db, deSalida)).map(v => [v.orderId, v]))
  return new Map(
    deSalida.map(f => {
      const [clase, venta] = [clases.get(f.id), ventas.get(f.orderId)]
      const deSuClase = clase ? horaDeSalir(clase, f.venueId) : { sale: null, hoy: undefined, avisos: [] }
      const devuelta = venta?.devuelta ?? false
      const deLaVenta: AvisoDeSalida[] = venta?.conDevolucion ? ['CON_DEVOLUCION'] : []
      // Devuelta completa ya no se prepara: no hay nada que revisar.
      return [f.id, { ...deSuClase, avisos: devuelta ? [] : [...deSuClase.avisos, ...deLaVenta], devuelta }]
    }),
  )
}

/** Su salida menos lo que tarda, nunca antes de que empiece la clase; con la barra cerrada a esa hora, cuando abra, aunque ella ya se haya ido. */
function horaDeSalir(c: ClaseDeSalida, venueId: string): Pick<EsperaDeSalida, 'sale' | 'hoy' | 'avisos'> {
  const quiere = new Date(Math.max(c.salida.getTime() - c.prepMinutes * 60_000, c.empieza.getTime()))
  const cancelada: AvisoDeSalida[] = c.enPie ? [] : ['CLASE_CANCELADA']
  try {
    if (!isValidOrderingHours(c.hours)) throw new Error('El horario de la tienda no se puede leer')
    // Si no abre en 7 días, a su salida: tarde o temprano sale.
    const sale = closesAt(c.hours, quiere, c.timezone) ? quiere : (proximaApertura(c.hours, quiere, c.timezone) ?? c.salida)
    const cerrada = c.enPie && !closesAt(c.hours, c.salida, c.timezone)
    return { sale, hoy: plazoDe(c, ventanaDeSalida(c)), avisos: cerrada ? ['BARRA_CERRADA'] : cancelada }
  } catch (error) {
    logger.error('[OnlineOrdering] horario o zona ilegibles: el pedido de salida sale a la hora de su clase', {
      id: c.id,
      venueId,
      timezone: c.timezone,
      error: error instanceof Error ? error.message : String(error),
    })
    return { sale: quiere, hoy: plazoDe(c, null), avisos: cancelada }
  }
}

/** De la venta de cada pedido: si se devolvió completa y si tiene alguna devolución (la de sólo propina no cuenta). */
const leerDevoluciones = (db: Prisma.TransactionClient, filas: Array<{ venueId: string; orderId: string }>) =>
  db.$queryRaw<Array<{ orderId: string; devuelta: boolean; conDevolucion: boolean }>>(Prisma.sql`
    SELECT o.id AS "orderId", (${ventaDevuelta}) AS devuelta,
      EXISTS (
        SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."venueId" = o."venueId" AND p.status = 'COMPLETED'
          AND p.type = 'REFUND' AND p.amount < 0
      ) AS "conDevolucion"
    FROM unnest(${filas.map(f => f.orderId)}::text[], ${filas.map(f => f.venueId)}::text[]) AS f("orderId", "venueId")
    JOIN "Order" o ON o.id = f."orderId" AND o."venueId" = f."venueId"`)
