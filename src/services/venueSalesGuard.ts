import { Prisma } from '@prisma/client'
import AppError, { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { openOrdersWhere } from '@/services/dashboard/openOrders.service'

type VenueReader = Pick<Prisma.TransactionClient, 'venue'>

/**
 * hz:ddfcd1d0:D5 · CEDIS fase 0: lo COMERCIAL (correo de ventas, ranking, metas, promedios, «tiendas activas») se salta los almacenes.
 * Es por la marca de almacén y no por `salesEnabled`: una tienda con las ventas apagadas por otra razón se sigue contando. Inventario,
 * existencia baja y asistencia NO usan este filtro: el almacén los necesita.
 */
// El literal (y no `VenueOperationalRole.CEDIS`): varias suites mockean `@prisma/client` y el enum llega `undefined` al importar.
export const SIN_ALMACENES = { operationalRole: { not: 'CEDIS' } } satisfies Prisma.VenueWhereInput

/**
 * Central sales choke-point for operational venues such as CEDIS.
 * The operational role is descriptive; salesEnabled is the authoritative switch.
 */
export async function assertVenueSalesEnabled(venueId: string, client: VenueReader = prisma): Promise<void> {
  const venue = await client.venue.findUnique({
    where: { id: venueId },
    select: { id: true, name: true, salesEnabled: true },
  })
  if (!venue) throw new AppError('Sucursal no encontrada', 404)
  if (!venue.salesEnabled) throw ventasApagadasEn(venue.name)
}

/** El 403 de siempre de una sucursal con las ventas apagadas, para quien ya leyó la sucursal. */
export const ventasApagadasEn = (nombre: string) =>
  new AppError(`La sucursal "${nombre}" no está habilitada para registrar ventas`, 403, true, 'VENUE_SALES_DISABLED')

/**
 * hz:ddfcd1d0:D5 (rumbo tras r12): «Ventas habilitadas» sólo se apaga en una sucursal QUIETA. Así, al apagarla no queda nada en
 * vuelo (una cuenta por cobrar, un cobro sin red en cola, una terminal cobrando) que después llegue a una sucursal que ya no vende.
 * Prender no pide nada.
 */
// ponytail: 24 h fijas cubren la cola sin red de un día de trabajo; si un negocio necesita apagar antes, se vuelve parámetro.
export const HORAS_SIN_COBROS_PARA_APAGAR = 24
export const VENUE_STILL_SELLING = 'VENUE_STILL_SELLING'

type LectorDeLaSucursal = Pick<Prisma.TransactionClient, 'shift' | 'cashDrawerSession' | 'order' | 'payment' | 'terminal'>

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`

/** 409 con lo que le falta a la sucursal para quedar quieta (sólo eso), o nada si ya lo está. Cuenta sólo lo de Avoqado. */
export async function exigirSucursalQuieta(client: LectorDeLaSucursal, venueId: string, ahora = new Date()): Promise<void> {
  const desde = new Date(ahora.getTime() - HORAS_SIN_COBROS_PARA_APAGAR * 3_600_000)
  const turnos = await client.shift.count({ where: { venueId, originSystem: 'AVOQADO', status: { not: 'CLOSED' } } })
  const cajones = await client.cashDrawerSession.count({ where: { venueId, status: 'OPEN' } })
  const cuentasAbiertas = await client.order.count({ where: { ...openOrdersWhere([venueId]), originSystem: 'AVOQADO' } })
  const cobrosRecientes = await client.payment.count({
    where: { venueId, originSystem: 'AVOQADO', createdAt: { gte: desde }, OR: [{ type: null }, { type: { not: 'REFUND' } }] },
  })
  // INACTIVE y MAINTENANCE también cobran (el inicio de sesión sólo frena RETIRED y el latido regresa INACTIVE a ACTIVE).
  const terminalesSinRetirar = await client.terminal.count({
    where: { venueId, type: { in: ['TPV_ANDROID', 'TPV_IOS'] }, status: { not: 'RETIRED' } },
  })

  const falta: string[] = []
  if (turnos + cajones > 0) falta.push('cerrar la caja')
  if (cuentasAbiertas > 0) falta.push(`cobrar o cancelar ${plural(cuentasAbiertas, 'cuenta abierta', 'cuentas abiertas')}`)
  if (cobrosRecientes > 0) falta.push(`tuvo cobros en las últimas ${HORAS_SIN_COBROS_PARA_APAGAR} horas`)
  if (terminalesSinRetirar > 0)
    falta.push(
      `tiene ${plural(terminalesSinRetirar, 'terminal de cobro sin retirar', 'terminales de cobro sin retirar')} ` +
        `(pide a soporte de Avoqado que ${terminalesSinRetirar === 1 ? 'la' : 'las'} retire)`,
    )
  if (falta.length === 0) return
  throw new ConflictError(
    `No se pueden apagar las ventas: esta sucursal sigue vendiendo. Falta: ${falta.join(' · ')}.`,
    VENUE_STILL_SELLING,
    {
      cajaAbierta: turnos + cajones > 0,
      cuentasAbiertas,
      cobrosRecientes,
      terminalesSinRetirar,
    },
  )
}

/** Las ventas y el papel de la sucursal tal como están, leídos con su fila tomada. */
export type VentasDeLaSucursal = { salesEnabled: boolean; operationalRole: string }

/**
 * El único camino que cambia las ventas o el papel de una sucursal. En UNA transacción: bloquea la fila de la sucursal (el mismo orden de
 * candados que un UPDATE) y le da a `escribir` las ventas y el papel releídos con ella tomada, para que decida con lo vigente (Codex r13
 * #4: prender ventas y «→ CEDIS» a la vez dejaban un CEDIS vendiendo). Si el guardado las pasa de prendidas a apagadas (su disparador
 * toma el candado exclusivo y espera a las ventas en curso), revisa con lo ya confirmado que la sucursal esté quieta; si no, el 409 deshace
 * todo, también los otros campos del mismo guardado.
 */
export async function apagarVentasSoloSiQuieta<T>(
  venueId: string,
  escribir: (tx: Prisma.TransactionClient, antes: VentasDeLaSucursal) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async tx => {
      const [antes] = await tx.$queryRaw<VentasDeLaSucursal[]>`
        SELECT "salesEnabled", "operationalRole"::text AS "operationalRole" FROM "Venue" WHERE id = ${venueId} FOR NO KEY UPDATE`
      if (!antes) throw new AppError('Sucursal no encontrada', 404)
      const resultado = await escribir(tx, antes)
      const [despues] = await tx.$queryRaw<{ salesEnabled: boolean }[]>`SELECT "salesEnabled" FROM "Venue" WHERE id = ${venueId}`
      if (antes.salesEnabled !== false && despues?.salesEnabled === false) await exigirSucursalQuieta(tx, venueId)
      return resultado
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
  )
}
