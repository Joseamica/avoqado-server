import { Prisma } from '@prisma/client'
import { llaveDelCierre } from '@/lib/llaveDelCierre'
import { AutorizacionNoSirveError } from '@/services/mobile/permission-override.mobile.service'

/**
 * Permisos 4d-3 (hz:a3cf9914:D28, «como Square», plan v4.1): quien no tiene «Cerrar caja» cierra con el PIN de un gerente.
 * La autorización VALE AL DARLA: `createPermissionOverride` ya revisó al gerente y que la caja estaba abierta. Aquí sólo se comprueba que
 * existe la fila de ESA caja y ESE cierre (`cierre-caja:<shiftId>:<operationId>`), con ESE token, pedida por ESA cajera; sin mirar su
 * vencimiento ni el permiso de hoy del gerente (que lo revoquen después es el orden «autorizó y luego lo revocaron»). La cajera y el
 * gerente se leen aunque su membresía ya no esté activa: el cierre lo contó ella y lo autorizó él (Codex plan r4 #4).
 */
export type AutorizacionDelCierre = {
  token: string
  cajeraStaffVenueId: string
  autorizadoPorStaffVenueId: string
  autorizadoPor: string
  /** Quien contó (la cajera que pidió el PIN), para el comprobante (Codex código r1 #7). */
  contadoPor: string
}

type Db = Pick<Prisma.TransactionClient, 'permissionOverride' | 'staffVenue'>

export async function revisarAutorizacionDelCierre(
  db: Db,
  p: { venueId: string; shiftId: string; operationId: string; token: string; staffId: string | undefined },
): Promise<AutorizacionDelCierre> {
  const cajera = p.staffId
    ? await db.staffVenue.findFirst({
        where: { venueId: p.venueId, staffId: p.staffId },
        select: { id: true, staff: { select: { firstName: true, lastName: true } } },
      })
    : null
  const fila = cajera
    ? await db.permissionOverride.findFirst({
        where: {
          venueId: p.venueId,
          token: p.token,
          permission: 'tpv-shifts:close',
          operationKey: llaveDelCierre(p.shiftId, p.operationId),
          requestedById: cajera.id,
        },
        select: { authorizedById: true },
      })
    : null
  if (!cajera || !fila) throw new AutorizacionNoSirveError('CIERRE')
  const gerente = await db.staffVenue.findFirst({
    where: { id: fila.authorizedById, venueId: p.venueId },
    select: { staff: { select: { firstName: true, lastName: true } } },
  })
  return {
    token: p.token,
    cajeraStaffVenueId: cajera.id,
    autorizadoPorStaffVenueId: fila.authorizedById,
    autorizadoPor: gerente ? `${gerente.staff.firstName} ${gerente.staff.lastName}`.trim() : '',
    contadoPor: `${cajera.staff.firstName} ${cajera.staff.lastName}`.trim(),
  }
}

/** Se marca gastada en la transacción que firma el cierre. La llave lleva el `operationId`: un reenvío del mismo cierre la encuentra gastada y vale. */
export async function gastarAutorizacionDelCierreEnTx(tx: Db, venueId: string, token: string, now: Date): Promise<void> {
  await tx.permissionOverride.updateMany({
    where: { venueId, token, consumedAt: null },
    data: { consumedAt: now, consumedRoute: 'POST /api/v1/tpv/venues/:venueId/shifts/:shiftId/close' },
  })
}

/**
 * ¿Este token autorizó el cierre `operationId`? Para la consulta por llave tras una respuesta perdida (Codex plan r3 #5, r4 #3).
 * Devuelve la caja de la llave: quien consulta comprueba que la operación sea el CIERRE de ESA caja (Codex código r1 #4).
 */
export async function autorizacionAbreLaConsulta(
  db: Db,
  venueId: string,
  operationId: string,
  token: string,
): Promise<{ shiftId: string } | null> {
  const fila = await db.permissionOverride.findFirst({
    where: { venueId, token, permission: 'tpv-shifts:close', operationKey: { endsWith: `:${operationId}`, startsWith: 'cierre-caja:' } },
    select: { operationKey: true },
  })
  const partes = fila?.operationKey?.split(':') ?? []
  if (partes.length !== 3 || partes[2] !== operationId || !partes[1]) return null
  return { shiftId: partes[1] }
}
