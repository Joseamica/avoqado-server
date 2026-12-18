import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { canAssignRole } from '@/lib/permissions'
import {
  grantVenueAccessBatch,
  listVenueAccessCandidates,
  type PrepararAccesos,
  type VenueAccessGrant,
} from '@/services/dashboard/venue-access.service'
import { pinQueConserva } from '@/services/organization-dashboard/pinQueConserva'
import type { TerminalActor } from '@/services/dashboard/terminals.superadmin.service'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { canAddSeat, comoSubirElTope, lockSeatCap, SEAT_CAP_REACHED_CODE } from '@/services/access/seatCap.service'

/**
 * Org-scoped wrappers around the venue-access service. Every venue touched by an
 * org-owner MUST belong to that owner's organization — this is the cross-tenant
 * guard (defense in depth: grantVenueAccessBatch → upsertVenueAssignment also
 * re-checks that each staff ∈ the venue's org).
 */

async function assertVenueInOrg(venueId: string, orgId: string) {
  const venue = await prisma.venue.findFirst({ where: { id: venueId, organizationId: orgId }, select: { id: true } })
  if (!venue) {
    throw new ForbiddenError('La sucursal no pertenece a este negocio')
  }
}

/**
 * Tope de usuarios del plan (hz:c2c36bfb:D4): cada persona que queda ACTIVA en la sucursal y hoy no lo está ocupa un lugar, como al
 * invitar o al dar sucursales, y con el MISMO mecanismo que ellos (founder, 15-dic, «A»): candado del tope → quién ya está → conteo.
 * Quien ya está activo (cambio de puesto o de PIN) no cuenta, y soporte (SUPERADMIN) nunca. Si no caben todos, 403 SEAT_CAP_REACHED
 * y no se da ninguno. Los cruces rarísimos que comparten todas las altas con tope (una baja a la vez, la 2.ª conexión) se arreglan en
 * un solo lugar: docs/audit/2026-12-15-tope-pin-perfil/direccion.md.
 */
async function respetarElTope(tx: Prisma.TransactionClient, venueId: string, grants: VenueAccessGrant[]) {
  await lockSeatCap(tx, [venueId])
  // El conteo ANTES de ver quién ya está: si alguien se da de baja entre las dos lecturas, se cuenta de más, nunca de menos.
  // `canAddSeat` y no el de lote: aquí llegan VARIAS personas a UNA sucursal, y el tope se compara contra todas juntas.
  // Por esta transacción: con el cliente global, muchas altas esperando el candado agotaban las conexiones (hz:fcd47470:D2).
  const { cap, current } = await canAddSeat(venueId, { db: tx })
  if (cap === null) return
  const ids = grants.map(g => g.staffId)
  const yaEstan = await tx.staffVenue.findMany({
    where: { venueId, staffId: { in: ids }, active: true, role: { not: StaffRole.SUPERADMIN } },
    select: { staffId: true },
    take: ids.length,
  })
  const nuevos = grants.filter(g => g.role !== StaffRole.SUPERADMIN && !yaEstan.some(f => f.staffId === g.staffId)).length
  if (current + nuevos <= cap) return
  const libres = Math.max(cap - current, 0)
  // Coherencia B1 r1 #10: el mismo «cómo subir el tope» que al invitar; sin él (apagado o con la v1), el texto de hoy.
  const subir = await comoSubirElTope(cap, venueId)
  throw new ForbiddenError(
    libres === 0
      ? `Llegaste al límite de ${cap} usuarios de tu plan en esta sucursal (incluye invitaciones pendientes). ${subir ?? 'Mejora a Pro para agregar usuarios ilimitados.'}`
      : `En esta sucursal ${libres === 1 ? 'sólo cabe 1 persona más' : `sólo caben ${libres} personas más`}: tu plan permite ${cap} usuarios (incluye invitaciones pendientes). ${subir ? `Quita a alguien de la lista. ${subir}` : 'Quita a alguien de la lista o mejora a Pro.'}`,
    SEAT_CAP_REACHED_CODE,
  )
}

/**
 * «Conserva su PIN» (hz:c2c36bfb:D1): a quien va sin PIN escrito se le deja el suyo, sin que el número viaje al panel. Todo se lee y
 * se escribe en la misma transacción y con candado, en el orden de los demás (sucursales → membresías → tope → fichas): si soporte traslada
 * la sucursal, o alguien cambia ese PIN o da de baja a la persona a la vez, uno espera al otro y nunca se copia un valor viejo.
 * La sucursal va con FOR KEY SHARE: choca con el traslado (FOR UPDATE) y no con sus cambios de diario, como el ajuste de cupos,
 * que toma las fichas primero (Codex r1 #5).
 */
const conservarSuPin =
  (orgId: string, venueId: string, sourceVenueId?: string): PrepararAccesos =>
  async (tx, grants) => {
    const sedes = [...new Set([venueId, ...(sourceVenueId ? [sourceVenueId] : [])])]
    const suyas = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Venue" WHERE id IN (${Prisma.join(sedes)}) AND "organizationId" = ${orgId} ORDER BY id FOR KEY SHARE`
    if (suyas.length !== sedes.length) throw new ForbiddenError('La sucursal no pertenece a este negocio')

    const miembros = await tx.$queryRaw<Array<{ staffId: string }>>`
      SELECT "staffId" FROM "StaffOrganization" WHERE "organizationId" = ${orgId} AND "staffId" IN (${Prisma.join(grants.map(g => g.staffId))})
      ORDER BY "staffId" FOR SHARE`
    await respetarElTope(tx, venueId, grants)

    const ids = grants.filter(g => !g.pin).map(g => g.staffId)
    if (ids.length === 0) return grants
    const fichas = await tx.$queryRaw<
      Array<{ staffId: string; venueId: string; pin: string | null; active: boolean; suspendida: boolean }>
    >`
      SELECT sv."staffId", sv."venueId", sv.pin, sv.active, sv."deactivatedBySeatCap" AS suspendida FROM "StaffVenue" sv JOIN "Venue" v ON v.id = sv."venueId"
      WHERE sv."staffId" IN (${Prisma.join(ids)}) AND v."organizationId" = ${orgId}
      ORDER BY sv.id FOR UPDATE OF sv`
    const personas = await tx.staff.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, lastName: true },
      take: ids.length,
    })
    const nombres = new Map(personas.map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]))

    const conservados = grants
      .filter(g => !g.pin)
      .map((g): VenueAccessGrant => {
        const nombre = nombres.get(g.staffId) || 'Esta persona'
        const { keepsPin, pin } = pinQueConserva(
          fichas.filter(f => f.staffId === g.staffId),
          venueId,
          sourceVenueId,
        )
        if (keepsPin === 'SEVERAL') {
          throw new BadRequestError(`${nombre} usa un PIN distinto en cada sucursal. Escríbele el que va a usar aquí.`)
        }
        if (g.keepPin && keepsPin === 'NO') throw new ConflictError(`${nombre} ya no tiene un PIN que conservar. Escríbele uno.`)
        return { staffId: g.staffId, role: g.role, pin, ...(keepsPin === 'YES' ? { conservaElPinDe: nombre } : {}) }
      })
    // Quien no tenía ficha en el destino la estrena AQUÍ, con `create`: si otro se la crea a la vez, choca (P2002), la transacción se
    // repite y entonces ya se ve su PIN. Con el puro upsert se lo pisaba (Codex r1 #1).
    const conFicha = new Set(fichas.filter(f => f.venueId === venueId).map(f => f.staffId))
    const nuevas = conservados.filter(g => !conFicha.has(g.staffId) && miembros.some(m => m.staffId === g.staffId))
    if (nuevas.length) await tx.staffVenue.createMany({ data: nuevas.map(g => ({ staffId: g.staffId, venueId, role: g.role })) })
    // Orden: quien se queda con el de ahí (`pin` sin tocar), quien lo trae de otra sucursal y, al final, los ESCRITOS. Así el que llega
    // no le quita el número a alguien suspendido que vuelve en el mismo lote (Codex r2 #1), y si uno escrito choca el aviso es el
    // genérico, que no confirma de quién es.
    const seQuedan = conservados.filter(g => g.pin === undefined)
    return [...seQuedan, ...conservados.filter(g => g.pin !== undefined), ...grants.filter(g => g.pin)]
  }

/**
 * `callerRole`: el de quien pide, leído de la BASE (la ruta lo saca como el cambio de rol de la organización). Sin él cuenta como
 * DUEÑO. Nadie da un puesto mayor al suyo: una fila SUPERADMIN activa da acceso a TODA la plataforma (checkPermission), y esta
 * ruta aceptaba cualquier puesto, así que un dueño se lo podía dar a sí mismo (hz:4f44541a:D1, Codex r1 #1).
 */
export async function grantVenueAccessForOrg(
  orgId: string,
  venueId: string,
  grants: VenueAccessGrant[],
  actor: TerminalActor,
  callerRole: StaffRole = StaffRole.OWNER,
  sourceVenueId?: string,
) {
  if (grants.some(g => !canAssignRole(callerRole, g.role))) {
    throw new ForbiddenError('No puedes dar un puesto mayor al tuyo.')
  }
  // Ni acceso ni PIN a alguien que ya es SUPERADMIN de verdad (en cualquier sucursal): ese PIN lo identificaría en una terminal
  // con permisos de toda la plataforma (Codex r2 #1). Sólo otro superadmin lo hace.
  if (callerRole !== StaffRole.SUPERADMIN) {
    const superadmin = await prisma.staff.findFirst({
      // Sólo entre miembros de esta organización: de alguien de fuera no se revela su puesto (lo rechaza la pertenencia; Codex r3 #5).
      where: {
        id: { in: grants.map(g => g.staffId) },
        active: true,
        venues: { some: { role: StaffRole.SUPERADMIN, active: true } },
        organizations: { some: { organizationId: orgId, isActive: true } },
      },
      select: { id: true },
    })
    if (superadmin) throw new ForbiddenError('No puedes cambiar el acceso de alguien con un rol mayor al tuyo.')
  }
  await assertVenueInOrg(venueId, orgId)
  return grantVenueAccessBatch(venueId, grants, actor, conservarSuPin(orgId, venueId, sourceVenueId))
}

export async function listVenueAccessCandidatesForOrg(orgId: string, venueId: string, sourceVenueId?: string) {
  await assertVenueInOrg(venueId, orgId)
  if (sourceVenueId) await assertVenueInOrg(sourceVenueId, orgId)
  // Anclada a ESTA organización: si un superadmin traslada una sucursal a media consulta, no se cuela nada de otro negocio (Codex r2 #4).
  return listVenueAccessCandidates(venueId, sourceVenueId, { organizationId: orgId })
}
