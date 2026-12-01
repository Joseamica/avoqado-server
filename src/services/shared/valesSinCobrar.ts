/**
 * Vales sin cobrar (hz:ddfcd1d0:D2).
 *
 * En un negocio con vales por área, cada mostrador emite un vale y el cliente lo paga en la caja. Un vale emitido que
 * nadie cobró y cuyo producto ya no está en el área es dinero que no llegó a la caja. Esta lectura le da al gerente,
 * al cerrar, la lista para ir a preguntar. Sólo lee: no vence, no cancela ni cobra nada.
 *
 * Qué entra:
 *   - Ruta AVOQADO nada más. El vale de ruta EXTERNAL se cobra en la caja de otro sistema y ya tiene su propia cola de
 *     confirmación; mezclarlo aquí lo contaría dos veces.
 *   - ISSUED (emitido), CLAIMED (una caja lo tiene a medio cobro) y EXPIRED. El vencido entra a propósito: sólo se
 *     marca así cuando alguien lo escanea en la caja ya vencido, o sea que llegó a la caja y no se cobró aquí.
 *     PAID y DELIVERED están cobrados; CANCELLED lo canceló alguien a propósito y queda en su bitácora.
 *   - Emitidos dentro de la ventana que pasa el llamador (el día del negocio que se cierra), no «todos los que siguen
 *     abiertos»: nadie vence los vales al cerrar el día, así que sin ventana saldrían también los de hace meses.
 *
 * Para qué negocio: el que tiene los vales por área PRENDIDOS. No se mira el plan: si el plan venció hoy, los vales que
 * ya se emitieron siguen siendo dinero por cobrar (mismo criterio que consultar o entregar un vale ya abierto).
 */
import { AreaSettlementRoute, AreaTicketStatus, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'

/** Tope de la lista. La cuenta y la suma son siempre del total, así que el llamador puede decir cuántos faltan. */
export const VALES_SIN_COBRAR_MAX = 100

export const ESTADOS_DE_VALE_SIN_COBRAR: AreaTicketStatus[] = [AreaTicketStatus.ISSUED, AreaTicketStatus.CLAIMED, AreaTicketStatus.EXPIRED]

export interface ValeSinCobrar {
  code: string
  areaName: string
  totalCents: number
  /** Instante ISO en que se emitió. */
  issuedAt: string
  /** Quién lo emitió; null si el vale no guarda empleado. */
  issuedByName: string | null
  /** Aparato que lo emitió; null si no tiene nombre. */
  terminalName: string | null
  status: AreaTicketStatus
}

export interface ValesSinCobrar {
  /** Cuántos hay en total (no cuántos vienen en `tickets`). */
  count: number
  /** Suma de todos, en centavos. */
  totalCents: number
  /** A lo más `VALES_SIN_COBRAR_MAX`, ordenados por área, hora de emisión e id. */
  tickets: ValeSinCobrar[]
}

function centavos(valor: Prisma.Decimal | number | null | undefined): number {
  return Math.round(Number(valor ?? 0) * 100)
}

/**
 * Los vales de ruta AVOQADO emitidos entre `desde` y `hasta` (instantes reales, ya convertidos de la zona del negocio)
 * que nadie ha cobrado. `null` cuando el negocio no usa vales por área: el llamador no enseña nada.
 *
 * 🔴 La cuenta (con su suma) y la lista se leen en UNA transacción RepeatableRead: las dos salen de la misma foto. Con dos
 * lecturas sueltas, un vale que se cobra entre una y otra deja «1 vale sin cobrar ($100)» con la lista vacía, o «sin vales»
 * con un vale en la lista. La transacción sólo lee: no toma candados ni puede chocar con un cobro.
 *
 * `entreLecturas` es sólo para la prueba de integración: corre después de contar y antes de listar, para cobrar un vale
 * justo ahí y comprobar que la foto aguanta. Nadie más la pasa.
 */
export async function valesSinCobrar(
  venueId: string,
  desde: Date,
  hasta: Date,
  tope: number = VALES_SIN_COBRAR_MAX,
  entreLecturas?: () => Promise<void>,
): Promise<ValesSinCobrar | null> {
  const ajustes = await prisma.venueAreaTicketSettings.findUnique({ where: { venueId }, select: { enabled: true } })
  if (!ajustes?.enabled) return null

  const where: Prisma.AreaTicketWhereInput = {
    venueId,
    settlementRoute: AreaSettlementRoute.AVOQADO,
    status: { in: ESTADOS_DE_VALE_SIN_COBRAR },
    issuedAt: { gte: desde, lte: hasta },
  }
  const cuantos = Math.min(Math.max(Math.trunc(tope) || 1, 1), VALES_SIN_COBRAR_MAX)

  const { resumen, vales } = await prisma.$transaction(
    async tx => {
      const resumen = await tx.areaTicket.aggregate({ where, _count: { _all: true }, _sum: { total: true } })
      await entreLecturas?.()
      const vales = await tx.areaTicket.findMany({
        where,
        select: {
          code: true,
          status: true,
          total: true,
          issuedAt: true,
          fulfillmentArea: { select: { name: true } },
          issuedByStaff: { select: { firstName: true, lastName: true } },
          sourceTerminal: { select: { name: true } },
        },
        // Por área primero: el gerente camina área por área. La hora y el id dejan el orden estable.
        orderBy: [{ fulfillmentArea: { name: 'asc' } }, { issuedAt: 'asc' }, { id: 'asc' }],
        take: cuantos,
      })
      return { resumen, vales }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  return {
    count: resumen._count._all,
    totalCents: centavos(resumen._sum.total),
    tickets: vales.map(vale => ({
      code: vale.code,
      areaName: vale.fulfillmentArea.name,
      totalCents: centavos(vale.total),
      issuedAt: vale.issuedAt.toISOString(),
      issuedByName: vale.issuedByStaff ? `${vale.issuedByStaff.firstName} ${vale.issuedByStaff.lastName}`.trim() || null : null,
      terminalName: vale.sourceTerminal.name.trim() || null,
      status: vale.status,
    })),
  }
}
