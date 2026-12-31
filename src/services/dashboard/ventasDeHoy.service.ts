import { NotFoundError } from '@/errors/AppError'
import { getSalesSummary, type PaymentMethodDetailedBreakdown } from '@/services/dashboard/sales-summary.dashboard.service'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'

/** Quien puede ver lo de hoy: la casilla que sólo da hoy, o cualquiera de las que ya dan todas las ventas (hz:e255fb63:D1, fase 6). */
export const PERMISO_VENTAS_DE_HOY = 'sales:view-today'
export const PERMISOS_PARA_VENTAS_DE_HOY = [PERMISO_VENTAS_DE_HOY, 'analytics:read', 'reports:read']

export interface VentasDeHoy {
  /** Día de negocio (de 4:00 a 4:00, en la zona de la sucursal). */
  dia: string
  desde: string
  hasta: string
  /** Suma de `formasDePago`: con propina y ya sin devoluciones; negativo si hoy se devolvió más de lo que entró. */
  cobrado: number
  cobros: number
  devoluciones: number
  formasDePago: Array<{ clave: PaymentMethodDetailedBreakdown['bucket']; importe: number }>
  /** Faltan los cobros del QR anterior: el total puede estar incompleto. */
  legacyUnavailable?: true
}

const centavos = (n: number) => Math.round(n * 100)

/**
 * Las ventas de HOY y de ningún otro día: el rango lo pone el servidor, nunca quien pregunta.
 * Las cifras salen de una sola lectura para que «cobrado + devoluciones» sea siempre lo que entró. «Cobrado» no es el «Neto cobrado»
 * del Resumen (`totalCollected`), que descuenta comisiones: esta persona no las ve y no le cuadraría con sus formas de pago.
 */
export async function ventasDeHoy(venueId: string, ahora = new Date()): Promise<VentasDeHoy> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError('Sucursal no encontrada')
  const timezone = zonaDelCalculo(venue.timezone)
  const dia = hoyDeNegocio(timezone, ahora)
  const desde = inicioDelDiaDeNegocio(dia, timezone).toISOString()
  const hasta = finDelDiaDeNegocio(dia, timezone).toISOString()

  const { byPaymentMethodDetailed: cajones, legacyUnavailable } = await getSalesSummary(venueId, {
    startDate: desde,
    endDate: hasta,
    groupBy: 'paymentMethod',
    reportType: 'summary',
    timezone,
    skipStaffCommissions: true,
  })
  if (!cajones) throw new Error('El resumen llegó sin formas de pago') // nunca «$0» por algo que no se leyó

  // `foreignAmount`: cobros en otra moneda, que el resumen suma tal cual; aquí todo son pesos. Lo devuelto es lo que entró menos lo que
  // quedó, y no `refunds`: ése sale de otra consulta e incluye otras monedas.
  const enCentavos = cajones.map(c => {
    const importe = centavos(c.amount - (c.foreignAmount ?? 0))
    return { clave: c.bucket, importe, devuelto: centavos(c.chargedAmount ?? c.amount) - importe }
  })
  return {
    dia,
    desde,
    hasta,
    cobrado: enCentavos.reduce((s, c) => s + c.importe, 0) / 100,
    cobros: cajones.reduce((s, c) => s + (c.chargedCount ?? 0), 0),
    devoluciones: enCentavos.reduce((s, c) => s + c.devuelto, 0) / 100,
    formasDePago: enCentavos.map(({ clave, importe }) => ({ clave, importe: importe / 100 })),
    ...(legacyUnavailable ? { legacyUnavailable: true as const } : {}),
  }
}
