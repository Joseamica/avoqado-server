import prisma from '@/utils/prismaClient'
import { relojDelNegocio, zonaValida } from '@/utils/datetime'

/**
 * D13.3 (Codex r6, r7): each row carries the venue's zone, read ONCE per call (never the raw text repeated in every row), as the
 * DASHBOARD reads it to build the range the file was asked for: any zone Intl knows («+05:30», «GMT»); anything else (or a text
 * longer than a zone name) is America/Mexico_City.
 */
export async function conZona<T>(venueId: string, filas: Promise<T[]>): Promise<Array<T & { zona: string }>> {
  const [lista, venue] = await Promise.all([filas, prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })])
  const guardada = venue?.timezone
  const zona = guardada && guardada.length <= 64 ? zonaValida(guardada) : 'America/Mexico_City'
  return lista.map(f => ({ ...f, zona }))
}

/**
 * «2026-11-21 20:30:00», la hora del negocio, para la columna «Fecha» de un archivo. Con `toISOString()`, una venta de las 20:30 se
 * leía como las 02:30 del día siguiente (hz:fe08a09c:D3). `zona` ya viene normalizada por `conZona`: nunca lanza `RangeError`.
 */
export function fechaEnElArchivo(instante: Date, zona: string): string {
  const h = relojDelNegocio(instante, zona)
  return `${h.anio}-${h.mes}-${h.dia} ${h.hora}:${h.minuto}:${h.segundo}`
}
