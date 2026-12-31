import { Prisma, VenueStatus } from '@prisma/client'
import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import prisma from '@/utils/prismaClient'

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

export const NO_RECIBE_PAGOS = 'Este negocio no está recibiendo pagos en línea por ahora. Comunícate con el negocio.'

/** 400 si la sucursal está suspendida o cerrada, para quien ya leyó su estado. Es 400 porque la página de pago sólo enseña ese mensaje. */
export function assertVenueOperational(status: VenueStatus | undefined): void {
  if (status && NON_OPERATIONAL_VENUE_STATUSES.includes(status)) {
    throw new BadRequestError(NO_RECIBE_PAGOS, 'VENUE_NOT_OPERATIONAL')
  }
}

/**
 * hz:77a30fe8:D1: el candado de las entradas donde un CLIENTE paga en línea: el de siempre más «suspendida o cerrada no cobra».
 * No va dentro de `assertVenueSalesEnabled` porque por ése pasan también el efectivo sin red que sube tarde y las tarjetas ya
 * aprobadas: rechazarlos perdería dinero que ya se cobró.
 *
 * hz:5889992b:D1: quien cobra con un canal YA guardado (el de su liga o su sesión) lo pasa, y si el dueño lo desactivó tampoco cobra: el
 * dinero caería en la cuenta que quiso dejar. Se lee aquí, y no del que ya trae quien llama, porque pudo apagarse mientras tanto. Va con
 * `VENUE_NOT_OPERATIONAL` porque la página de pago ya lo entiende como «no se cobró». Registrar, conciliar y devolver no pasan por aquí.
 */
export async function assertVenueTakesOnlinePayments(
  venueId: string,
  canalId?: string,
  siEstaApagado = 'Este pago ya no está disponible. Comunícate con el negocio.',
): Promise<void> {
  await assertVenueSalesEnabled(venueId)
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true } })
  assertVenueOperational(venue?.status)
  if (!canalId) return
  const canal = await prisma.ecommerceMerchant.findUnique({ where: { id: canalId }, select: { active: true } })
  if (canal?.active === false) throw new BadRequestError(siEstaApagado, 'VENUE_NOT_OPERATIONAL')
}

/**
 * hz:ddfcd1d0:D5 (rumbo A, 8-dic): «Ventas habilitadas» sólo se apaga (a mano o al volverla almacén) en una sucursal SIN ESTRENAR, que
 * nunca tuvo actividad. Así no queda nada (una cuenta, un cobro sin red en cola, una caja, un paquete, una liga, una terminal de cobro) que después
 * llegue a una sucursal que ya no vende. Convertir una tienda que ya vendió lo hace soporte. Prender no pide nada.
 */
export const VENUE_ALREADY_SOLD = 'VENUE_ALREADY_SOLD'
export const MENSAJE_YA_VENDIO = 'Esta sucursal ya ha vendido. Para convertirla en almacén, escribe a soporte de Avoqado.'
/** Con encargos y nada más todavía no ha vendido: decirle «ya ha vendido» sería falso. */
export const MENSAJE_YA_TIENE_ENCARGOS = 'Esta sucursal ya tiene encargos. Para convertirla en almacén, escribe a soporte de Avoqado.'

type ActividadDeLaSucursal = Record<string, boolean>

/**
 * 409 si la sucursal tuvo cualquier actividad (una lectura EXISTS por tabla, en una sola consulta), o nada si está sin estrenar. Cuenta todo
 * sistema y todo estado: una venta cancelada, una terminal de cobro retirada o un depósito de reserva ya devuelto también son haber vendido.
 * De `Terminal` sólo cuentan las de COBRO (`TPV_*`, o cualquiera con un comercio asignado: Codex r15, una terminal de cobro reclasificada
 * a impresora conserva su comercio y su sesión). La tablet del POS, una impresora o una pantalla de cocina no venden por sí solas y el
 * almacén las necesita para contar su inventario (se dan de alta solas al entrar al POS, muchas veces antes de marcarlo almacén).
 */
export async function exigirSucursalSinEstrenar(client: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string): Promise<void> {
  const filas = await client.$queryRaw<ActividadDeLaSucursal[]>`
    SELECT
      EXISTS (SELECT 1 FROM "Order" WHERE "venueId" = ${venueId}) AS "Order",
      EXISTS (SELECT 1 FROM "Payment" WHERE "venueId" = ${venueId}) AS "Payment",
      EXISTS (SELECT 1 FROM "Shift" WHERE "venueId" = ${venueId}) AS "Shift",
      EXISTS (SELECT 1 FROM "CashDrawerSession" WHERE "venueId" = ${venueId}) AS "CashDrawerSession",
      EXISTS (SELECT 1 FROM "CreditPackPurchase" WHERE "venueId" = ${venueId}) AS "CreditPackPurchase",
      EXISTS (
        SELECT 1 FROM "Terminal"
        WHERE "venueId" = ${venueId} AND (type IN ('TPV_ANDROID', 'TPV_IOS') OR cardinality("assignedMerchantIds") > 0)
      ) AS "Terminal",
      EXISTS (SELECT 1 FROM "GiftCard" WHERE "venueId" = ${venueId}) AS "GiftCard",
      EXISTS (SELECT 1 FROM "PaymentLink" WHERE "venueId" = ${venueId}) AS "PaymentLink",
      EXISTS (
        SELECT 1 FROM "CheckoutSession" cs JOIN "EcommerceMerchant" em ON em.id = cs."ecommerceMerchantId" WHERE em."venueId" = ${venueId}
      ) AS "CheckoutSession",
      EXISTS (SELECT 1 FROM "OnlineOrderCharge" WHERE "venueId" = ${venueId}) AS "OnlineOrderCharge",
      EXISTS (SELECT 1 FROM "ReservationCheckout" WHERE "venueId" = ${venueId}) AS "ReservationCheckout",
      EXISTS (SELECT 1 FROM "Reservation" WHERE "venueId" = ${venueId} AND "depositStatus" IS NOT NULL) AS "Reservation",
      EXISTS (SELECT 1 FROM "AreaTicket" WHERE "venueId" = ${venueId}) AS "AreaTicket",
      EXISTS (SELECT 1 FROM "TerminalPaymentRequest" WHERE "venueId" = ${venueId}) AS "TerminalPaymentRequest",
      EXISTS (SELECT 1 FROM "DeliveryChannelLink" WHERE "venueId" = ${venueId}) AS "DeliveryChannelLink",
      EXISTS (SELECT 1 FROM "WorkOrder" WHERE "venueId" = ${venueId}) AS "WorkOrder"`
  const fila = filas[0] ?? {}
  const actividad = Object.keys(fila).filter(tabla => fila[tabla])
  if (actividad.length === 0) return
  const soloEncargos = actividad.length === 1 && actividad[0] === 'WorkOrder'
  throw new ConflictError(soloEncargos ? MENSAJE_YA_TIENE_ENCARGOS : MENSAJE_YA_VENDIO, VENUE_ALREADY_SOLD, { actividad })
}

/** Las ventas y el papel de la sucursal tal como están, leídos con su fila tomada. */
export type VentasDeLaSucursal = { salesEnabled: boolean; operationalRole: string }

/**
 * El único camino que cambia las ventas o el papel de una sucursal. En UNA transacción: bloquea la fila de la sucursal (el mismo orden de
 * candados que un UPDATE) y le da a `escribir` las ventas y el papel releídos con ella tomada, para que decida con lo vigente (Codex r13
 * #4: prender ventas y «→ CEDIS» a la vez dejaban un CEDIS vendiendo). Si el guardado las pasa de prendidas a apagadas (su disparador
 * toma el candado exclusivo y espera a las ventas y cobros en curso), revisa con lo ya confirmado que la sucursal esté sin estrenar; si no,
 * el 409 deshace todo, también los otros campos del mismo guardado.
 */
export async function apagarVentasSoloSinEstrenar<T>(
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
      if (antes.salesEnabled !== false && despues?.salesEnabled === false) await exigirSucursalSinEstrenar(tx, venueId)
      return resultado
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
  )
}
