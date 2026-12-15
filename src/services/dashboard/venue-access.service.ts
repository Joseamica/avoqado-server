import prisma from '@/utils/prismaClient'
import { Prisma, StaffRole } from '@prisma/client'
import { upsertVenueAssignment } from '@/services/superadmin/staff.superadmin.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { isDeadlockError } from '@/utils/serializableRetry'
import type { TerminalActor } from '@/services/dashboard/terminals.superadmin.service'
import { pinQueConserva, type KeepsPin } from '@/services/organization-dashboard/pinQueConserva'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'

export interface VenueAccessGrant {
  staffId: string
  role: StaffRole
  pin?: string
  /** La pantalla prometió «Conserva su PIN»: si al guardar ya no hay uno, se rechaza en vez de dar el acceso sin PIN. */
  keepPin?: boolean
  /** Interno: nombre de quien conserva su PIN (no lo escribió quien da el acceso). Para decir de quién es si choca (hz:c2c36bfb:D1). */
  conservaElPinDe?: string
}

/** Completa el lote con lo leído DENTRO de la transacción, antes de escribir. Se repite si la transacción se repite. */
export type PrepararAccesos = (tx: Prisma.TransactionClient, grants: VenueAccessGrant[]) => Promise<VenueAccessGrant[]>

export interface GrantResult {
  staffId: string
  role: StaffRole
  pin: string | null
}

/**
 * Una transacción con todas las asignaciones, con la red de «Dar acceso» (D8) y de «Asignar a sucursal» del SUPERADMIN (D11).
 * Devuelve quién soltó el PIN de cada persona (bajas conservan su ficha y, antes, su PIN; la llave única (venueId, pin) las cuenta).
 */
export async function upsertAssignmentsAtomically(
  venueId: string,
  grants: VenueAccessGrant[],
  preparar?: PrepararAccesos,
): Promise<Map<string, string>> {
  const freedPinByStaffId = new Map<string, string>()
  const otorgar = () =>
    prisma.$transaction(async tx => {
      freedPinByStaffId.clear()
      for (const g of preparar ? await preparar(tx, grants) : grants) {
        const result = await upsertVenueAssignment(tx, g.staffId, venueId, g.role, g.pin).catch(error => {
          throw g.conservaElPinDe && error instanceof ConflictError
            ? new ConflictError(`El PIN de ${g.conservaElPinDe} ya lo usa otra persona en esta sucursal. Escríbele uno nuevo.`)
            : error
        })
        if (result?.freedPin) {
          freedPinByStaffId.set(g.staffId, result.freedPin.staffId)
        }
      }
    })
  // Doble clic (dos POST a la vez): los dos leen «no existe» y el segundo choca con una llave única de la ficha al crearla (P2002,
  // antes un 500). Visto en la base: la del PIN en la sucursal (venueId, pin), que el upsert no cubre; puede ser también la de
  // persona + sucursal. Se repite UNA vez la transacción entera: ya encuentra la ficha y la actualiza, igual que un segundo clic
  // después del primero; si el PIN lo tomó otra persona, la revisión de arriba da su 409. Si vuelve a chocar, 409 con un motivo
  // que el panel pinta tal cual (hz:4f44541a:D8). Igual con un bloqueo mutuo (40P01: dos lotes con las mismas personas en orden
  // distinto, Codex r1 #1). El plazo vencido (P2028: un lote esperó al otro, o no hubo conexión a tiempo) NO se repite: pudo
  // vencer con el COMMIT ya hecho y repetir agrega carga cuando ya falta (Codex r3 #3 y #4); se dice tal cual, sin 500.
  const codigo = (e: unknown) => (e as { code?: unknown } | null)?.code
  const esChoque = (e: unknown) => codigo(e) === 'P2002' || isDeadlockError(e)
  const sinPlazo = (e: unknown) =>
    codigo(e) === 'P2028'
      ? new ServiceUnavailableError('No se pudo guardar a tiempo. Revisa la lista antes de volver a intentar: puede que sí haya quedado.')
      : e
  await otorgar().catch(async error => {
    if (!esChoque(error)) throw sinPlazo(error)
    await otorgar().catch(otraVez => {
      throw esChoque(otraVez)
        ? new ConflictError('Alguien más cambió este acceso al mismo tiempo. Revisa la lista y vuelve a intentarlo.')
        : sinPlazo(otraVez)
    })
  })
  return freedPinByStaffId
}

/**
 * Grant venue access to a batch of staff ATOMICALLY.
 *
 * Pre-validates the batch (no duplicate staff, no duplicate PINs), then upserts
 * all assignments in ONE transaction — all succeed or none do, so a destination
 * venue never ends up half-provisioned. Audit logs are written only AFTER the
 * transaction commits (best-effort, never throws).
 *
 * This is the primitive behind both the migration wizard's carry-over step and
 * the standalone "Dar acceso a una persona" action. Each upsert independently
 * re-checks staff ∈ org + PIN uniqueness (see upsertVenueAssignment).
 */
export async function grantVenueAccessBatch(
  venueId: string,
  grants: VenueAccessGrant[],
  actor: TerminalActor,
  preparar?: PrepararAccesos,
): Promise<GrantResult[]> {
  if (grants.length === 0) {
    throw new BadRequestError('Selecciona al menos una persona')
  }

  const ids = grants.map(g => g.staffId)
  if (new Set(ids).size !== ids.length) {
    throw new BadRequestError('Una persona aparece dos veces en la lista.')
  }

  const pins = grants.map(g => g.pin).filter((p): p is string => !!p)
  if (new Set(pins).size !== pins.length) {
    throw new BadRequestError('Dos personas tienen el mismo PIN. Cada PIN debe ser distinto.')
  }

  const conservaron = new Set<string>()
  const freedPinByStaffId = await upsertAssignmentsAtomically(
    venueId,
    grants,
    preparar &&
      (async (tx, lote) => {
        const listos = await preparar(tx, lote)
        conservaron.clear()
        listos.forEach(g => g.conservaElPinDe && conservaron.add(g.staffId))
        return listos
      }),
  )

  for (const g of grants) {
    const freedPinFromStaffId = freedPinByStaffId.get(g.staffId)
    await logAction({
      staffId: actor.staffId ?? null,
      venueId,
      action: 'STAFF_VENUE_ACCESS_GRANTED',
      entity: 'StaffVenue',
      entityId: g.staffId,
      data: {
        grantedStaffId: g.staffId,
        role: g.role,
        viaPin: !!g.pin,
        ...(conservaron.has(g.staffId) ? { pinKept: true } : {}),
        ...(freedPinFromStaffId ? { freedPinFromStaffId } : {}),
      },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    })
  }

  return grants.map(g => ({ staffId: g.staffId, role: g.role, pin: g.pin ?? null }))
}

export interface AccessCandidate {
  staffId: string
  name: string
  email: string
  inSourceVenue: boolean
  currentRoleAtSource: StaffRole | null
  alreadyAtDestination: boolean
  currentRoleAtDestination: StaffRole | null
  /** Sólo el asistente del superadmin. La dueña recibe siempre null: el PIN de otra persona no se ve sin «Mostrar» (hz:c2c36bfb:D1). */
  suggestedPin: string | null
  /** Sólo para la dueña: si al dar acceso sin escribir un PIN la persona conserva el suyo. */
  keepsPin?: KeepsPin
  rolesHeld: StaffRole[]
}

function mostCommon(arr: string[]): string | null {
  if (arr.length === 0) return null
  const counts = new Map<string, number>()
  for (const x of arr) counts.set(x, (counts.get(x) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
}

/**
 * List the candidate staff for granting access to a destination venue: everyone
 * in that venue's organization, annotated for the picker so the UI can pre-select
 * the role the person had at the source venue and pre-fill their existing PIN.
 */
export async function listVenueAccessCandidates(
  destVenueId: string,
  sourceVenueId?: string,
  ancla?: { organizationId: string },
): Promise<AccessCandidate[]> {
  const venue = await prisma.venue.findUnique({ where: { id: destVenueId }, select: { id: true, organizationId: true } })
  if (!venue) {
    throw new NotFoundError('Sucursal no encontrada')
  }
  // La ruta del dueño ancla todo a la organización que comprobó: si el destino ya no es de ella (lo trasladaron), no se lista a
  // nadie, y un origen trasladado no aporta PIN ni puesto. La del superadmin (migración de terminal) no ancla: su origen puede
  // ser de otra organización a propósito.
  if (ancla && venue.organizationId !== ancla.organizationId) {
    throw new ForbiddenError('La sucursal no pertenece a esta organización')
  }

  const staff = await prisma.staff.findMany({
    where: {
      active: true,
      organizations: { some: { organizationId: venue.organizationId, isActive: true } },
      // El dueño no ve ni preselecciona cuentas que son superadmin de verdad: no son personal que él maneje (Codex r3 #3).
      ...(ancla ? { NOT: { venues: { some: { role: StaffRole.SUPERADMIN, active: true } } } } : {}),
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      // Sólo filas de esta organización: el PIN o el rol que la persona tiene en OTRO negocio no se sugiere ni se ve.
      // La sucursal de origen pedida se conserva (la migración de terminal del superadmin puede venir de otra organización;
      // la ruta del dueño ya exige que el origen sea de la suya), y la del destino siempre (si alguien la traslada justo
      // ahora, «Ya tiene acceso» no se pierde; Codex r1 #2).
      venues: {
        where: {
          OR: [
            { venue: { organizationId: venue.organizationId } },
            { venueId: destVenueId },
            ...(sourceVenueId ? [{ venueId: sourceVenueId }] : []),
          ],
        },
        select: {
          venueId: true,
          role: true,
          pin: true,
          active: true,
          deactivatedBySeatCap: true,
          venue: { select: { organizationId: true } },
        },
      },
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
  })

  return staff.map(s => {
    const activeVenues = s.venues.filter(v => v.active)
    // PIN y puestos sólo de fichas que HOY son de esta organización (leído en la misma consulta), más el origen pedido por el
    // superadmin. La ficha del destino cuenta para «Ya tiene acceso» aunque la acaben de trasladar, pero no aporta su PIN.
    const deEstaOrg = activeVenues.filter(
      v => v.venue?.organizationId === venue.organizationId || (!ancla && sourceVenueId !== undefined && v.venueId === sourceVenueId),
    )
    const sourceRow = sourceVenueId ? deEstaOrg.find(v => v.venueId === sourceVenueId) : undefined
    const destRow = activeVenues.find(v => v.venueId === destVenueId)
    const pins = deEstaOrg.map(v => v.pin).filter((p): p is string => !!p)
    return {
      staffId: s.id,
      name: `${s.firstName} ${s.lastName}`.trim() || s.email,
      email: s.email,
      inSourceVenue: !!sourceRow,
      currentRoleAtSource: sourceRow?.role ?? null,
      alreadyAtDestination: !!destRow,
      // El puesto del destino se precarga sólo si la sucursal sigue siendo de esta organización (Codex r3 #1).
      currentRoleAtDestination: destRow && destRow.venue?.organizationId === venue.organizationId ? destRow.role : null,
      ...(ancla
        ? {
            suggestedPin: null,
            keepsPin: pinQueConserva(
              s.venues
                .filter(v => v.venue?.organizationId === venue.organizationId)
                .map(v => ({ ...v, active: v.active || v.deactivatedBySeatCap })),
              destVenueId,
              sourceVenueId,
            ).keepsPin,
          }
        : { suggestedPin: sourceRow?.pin ?? mostCommon(pins) }),
      rolesHeld: [...new Set(deEstaOrg.map(v => v.role))],
    }
  })
}
