import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { closesAt, isValidOrderingHours, proximaApertura } from '../hours'
import { ventaDevuelta } from './lugarEnLaBarra'
import { clasesDeSalida, plazoDe, type ClaseDeSalida, type PlazosDeSalida } from './proyeccion'
import { ventanaDeSalida } from './ventanaDeSalida'

/** Lo que lee la barra junto a lo que sale con algo por revisar. */
const AVISO_CANCELADA = 'Clase cancelada: confirma antes de preparar'
const AVISO_CAMBIO_DE_HORA = 'Su clase cambió de hora: confirma antes de preparar'
const AVISO_DEVOLUCION = 'Tiene devolución: revisa qué se prepara'

export interface EsperaDeSalida {
  /** A qué hora sale a la cocina; `null` = toca ya. Vale para este momento: quien espera la vuelve a pedir. */
  sale: Date | null
  /** Su clase de hoy; cancelada, con la hora que tenía. `undefined` sólo si la reserva ya no existe. */
  hoy: PlazosDeSalida | undefined
  aviso: string | null
  /** La venta se devolvió completa: ya no se prepara. */
  devuelta: boolean
}

export const tocaPreparar = (e: EsperaDeSalida, ahora: Date): boolean => !e.sale || e.sale <= ahora

/**
 * Shake al salir (hz:a5bfc2b4:D1): a qué hora sale a la cocina cada pedido ya pagado, y con qué aviso. Dos lecturas por página, de uno o de
 * varios negocios, y sólo lee. Lo ya pagado nunca se queda sin hora: lo que no se entiende sale a la de su clase, y si falla la base,
 * truena (quien llama reintenta). Lo que no es de salida no está en el mapa.
 */
export async function esperasDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<{ id: string; venueId: string; orderId: string; salidaDeReservaId: string | null }>,
  ahora: Date,
): Promise<Map<string, EsperaDeSalida>> {
  const deSalida = filas.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const clases = new Map((await clasesDeSalida(db, deSalida)).map(c => [c.id, c]))
  const ventas = new Map((await leerDevoluciones(db, deSalida)).map(v => [v.orderId, v]))
  return new Map(
    deSalida.map(f => {
      const [clase, venta] = [clases.get(f.id), ventas.get(f.orderId)]
      const { aviso, ...hora } = clase ? horaDeSalir(clase, f.venueId, ahora) : { sale: null, hoy: undefined, aviso: null }
      const devuelta = venta?.devuelta ?? false
      // Devuelta completa ya no se prepara: no hay nada que revisar.
      const avisos = [aviso, venta?.conDevolucion && !devuelta ? AVISO_DEVOLUCION : null].filter(Boolean)
      return [f.id, { ...hora, aviso: avisos.join(' · ') || null, devuelta }]
    }),
  )
}

function horaDeSalir(c: ClaseDeSalida, venueId: string, ahora: Date): Pick<EsperaDeSalida, 'sale' | 'hoy' | 'aviso'> {
  const cancelada = c.enPie ? null : AVISO_CANCELADA
  try {
    if (!isValidOrderingHours(c.hours)) throw new Error('El horario de la tienda no se puede leer')
    const ventana = ventanaDeSalida(c)
    const hoy = plazoDe(c, ventana)
    if (ventana) return { sale: ventana.prepararDesde, hoy, aviso: cancelada }
    // Sin barra a esa hora: ya, si está abierta; si no, cuando abra, aunque ya haya pasado su salida. Nunca sale con la barra cerrada, salvo
    // que no vuelva a abrir en 7 días: entonces, a su salida y no nunca.
    const sale = closesAt(c.hours, ahora, c.timezone) ? null : (proximaApertura(c.hours, ahora, c.timezone) ?? c.salida)
    return { sale, hoy, aviso: cancelada ?? AVISO_CAMBIO_DE_HORA }
  } catch (error) {
    logger.error('[OnlineOrdering] horario o zona ilegibles: el pedido de salida sale a la hora de su clase', {
      id: c.id,
      venueId,
      timezone: c.timezone,
      error: error instanceof Error ? error.message : String(error),
    })
    const sale = new Date(Math.max(c.salida.getTime() - c.prepMinutes * 60_000, c.empieza.getTime()))
    return { sale, hoy: plazoDe(c, null), aviso: cancelada }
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
