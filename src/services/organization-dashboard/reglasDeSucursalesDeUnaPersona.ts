/**
 * Quién puede cambiarle a quién las sucursales asignadas, en UN solo lugar.
 *
 * Lo usan las dos puertas que lo hacen:
 *   · `PATCH /dashboard/venues/:venueId/stores-analysis/team/:staffId/venues` (panel white-label de la sucursal)
 *   · `PATCH /dashboard/organizations/:orgId/team/:staffId/venues`             (panel de la organización)
 * La segunda no tenía ninguna de estas reglas: un OWNER de UNA sucursal se agregaba otras sucursales como OWNER
 * (auditoría de Codex de la rama, 15-oct-2026, P1-4). Dos copias de la misma regla es cómo una puerta se queda atrás.
 *
 * Todo se revisa ANTES de escribir:
 *   1. la persona tiene que ser de ESTA org (fila activa) — 404;
 *   2. al DUEÑO de la org sólo lo toca el dueño de la org (comprobación estricta: `StaffOrganization` OWNER) — 403;
 *   3. nadie toca a alguien de rol mayor que el suyo (cuenta el rol más alto que la persona tiene o TUVO en la org,
 *      porque el `upsert` reactiva filas, y su rol de org OWNER/ADMIN) — 403. A quien actúa su registro sólo le suma mientras cuenta
 *      (`registroQueCuenta`): bajada a gerente puede lo que cualquier gerente (hz:4ee4657b:D3);
 *   3b. y en CADA sucursal que se agrega o se quita, si quien actúa tiene o TUVO ficha ahí, cuenta esa ficha: un ADMIN de
 *      A que en B es gerente no le quita B a la ADMIN de B ni le da B con un rol mayor al suyo de B, como en el «Equipo»
 *      de B (hz:4f44541a:D3). Cuenta también la ficha apagada: si no, bastaba quitarse B uno mismo y repetir. Sin ninguna
 *      ficha ahí sigue la regla del panel de toda la org, como antes (hz:4f44541a:D5). En la sucursal cuenta SÓLO la ficha
 *      de cada quien, como en `checkPermission`: el ADMIN de la org con ficha de gerente en B es gerente en B — 403;
 *   4. nadie se quita su último acceso — 409;
 *   5. nadie se da sucursales a sí mismo, salvo el dueño de la org — 403;
 *   5b. a una dueña de la org no se le quita ninguna: entra a todas aunque no tenga ficha, así que quitársela no le quitaba nada
 *      (hz:0817eb11:D2). Primero se le cambia el puesto — 409. Ella misma sí puede: sabe que sigue entrando;
 *   6. no se le devuelven sucursales a quien está dado de baja (`Staff.active=false`); quitárselas sí — 409.
 */
import { StaffRole } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { ROLE_HIERARCHY } from '../../lib/permissions'
import { esDuenoDeEstaOrganizacionOSuperadmin } from '../access/duenoDeEstaOrganizacion'
import { registroQueCuenta } from '../access/registroQueCuenta'

export interface RechazoDeSucursales {
  status: 403 | 404 | 409
  body: { success: false; error: string; message: string }
}

const rechazo = (status: RechazoDeSucursales['status'], error: string, message: string): RechazoDeSucursales => ({
  status,
  body: { success: false, error, message },
})

type Ficha = { venueId: string; role: StaffRole; active: boolean }

/**
 * El puesto con que queda en una sucursal que se le da: el que su ficha de ahí ya guardaba, aunque esté apagada (quitarle la sucursal no se
 * lo borra); `rolNuevo`, sólo si nunca tuvo ficha ahí. Antes se pisaba, y quitarle todas y devolvérselas la dejaba de «Sólo consulta»
 * (hz:52db422d:D4).
 *
 * Nunca por encima del puesto más alto que tiene HOY en sus fichas activas: bajarla de puesto en una sucursal, o reinvitarla con menos, no
 * toca sus fichas apagadas, y devolverle otra le regresaba el puesto de antes.
 */
export const puestoAlDarle = (filas: readonly Ficha[], venueId: string, rolNuevo: StaffRole): StaffRole => {
  const guardado = filas.find(f => f.venueId === venueId)?.role
  if (!guardado) return rolNuevo
  const deHoy = filas.filter(f => f.active).map(f => f.role)
  if (!deHoy.length) return guardado
  const tope = deHoy.reduce((alto, r) => (ROLE_HIERARCHY[r] > ROLE_HIERARCHY[alto] ? r : alto))
  return ROLE_HIERARCHY[guardado] > ROLE_HIERARCHY[tope] ? tope : guardado
}

/** El puesto que hay que escribir al prender una ficha que ya existía: sólo si baja. Si no, nada: se respeta el que le hayan cambiado a la vez. */
export const puestoSiBaja = (filas: readonly Ficha[], venueId: string, rolNuevo: StaffRole): { role?: StaffRole } => {
  const role = puestoAlDarle(filas, venueId, rolNuevo)
  return filas.some(f => f.venueId === venueId && f.role !== role) ? { role } : {}
}

/** Mientras sea Propietario del negocio entra a todas sus sucursales: quitarle o apagarle una no le quita nada (hz:0817eb11:D2). */
export const MENSAJE_ES_DUENA = 'Es Propietario del negocio y entra a todas sus sucursales. Primero cámbiale el rol.'

const nivelEnLaOrg = (rolDeOrg?: string | null) =>
  rolDeOrg === 'OWNER' ? ROLE_HIERARCHY.OWNER : rolDeOrg === 'ADMIN' ? ROLE_HIERARCHY.ADMIN : 0

/** `null` = puede seguir; si no, la respuesta HTTP que hay que devolver (nada se escribió). */
export async function revisarCambioDeSucursales(p: {
  orgId: string
  staffId: string
  sesion: { userId: string; role?: string }
  /** El nivel del que actúa por su sucursal (p. ej. el rol que `checkPermission` resolvió en la sucursal de la petición). */
  nivelDelActorEnSucursal: number
  /** Las filas `StaffVenue` de la persona en las sucursales de la org, activas o apagadas. */
  filasDelObjetivo: readonly Ficha[]
  /** Las sucursales que quedarían, ya filtradas a las de la org. */
  sucursalesPedidas: readonly string[]
  /** El rol con que la puerta da de alta una sucursal que la persona nunca tuvo (ver `puestoAlDarle`). */
  rolNuevo: StaffRole
}): Promise<RechazoDeSucursales | null> {
  const { orgId, staffId, sesion } = p

  const [membresiaDelObjetivo, persona, membresiaDelActor, actorEsDuenoDeLaOrg] = await Promise.all([
    prisma.staffOrganization.findFirst({ where: { staffId, organizationId: orgId, isActive: true }, select: { role: true } }),
    prisma.staff.findUnique({ where: { id: staffId }, select: { active: true } }),
    prisma.staffOrganization.findFirst({
      where: { staffId: sesion.userId, organizationId: orgId, isActive: true, ...registroQueCuenta(orgId) },
      select: { role: true },
    }),
    esDuenoDeEstaOrganizacionOSuperadmin(sesion, orgId),
  ])
  if (!membresiaDelObjetivo || !persona) {
    return rechazo(404, 'not_found', 'Esa persona no es parte de este negocio.')
  }

  if (membresiaDelObjetivo.role === 'OWNER' && !actorEsDuenoDeLaOrg) {
    return rechazo(403, 'owner_required', 'Sólo el dueño del negocio puede cambiar las sucursales de un dueño del negocio.')
  }

  const nivelDelActor = Math.max(p.nivelDelActorEnSucursal, nivelEnLaOrg(membresiaDelActor?.role))
  const nivelDelObjetivo = Math.max(
    nivelEnLaOrg(membresiaDelObjetivo.role),
    ...p.filasDelObjetivo.map(f => ROLE_HIERARCHY[f.role as keyof typeof ROLE_HIERARCHY] ?? 0),
    0,
  )
  // Consigo misma no se compara: bajada a gerente, su registro la protegería de ella misma (hz:4ee4657b:D3). La 4 y la 5 siguen abajo.
  if (staffId !== sesion.userId && nivelDelObjetivo > nivelDelActor) {
    return rechazo(403, 'role_above', 'No puedes cambiar las sucursales de alguien con un rol mayor al tuyo.')
  }

  const activas = new Set(p.filasDelObjetivo.filter(f => f.active).map(f => f.venueId))
  const agrega = p.sucursalesPedidas.some(id => !activas.has(id))

  // La dueña de la org y el superadmin de verdad (aunque su token sea viejo: lo resolvió `checkPermission`) no pasan por 3b.
  if (!actorEsDuenoDeLaOrg && p.nivelDelActorEnSucursal < ROLE_HIERARCHY.SUPERADMIN) {
    const pedidas = new Set(p.sucursalesPedidas)
    const tocadas = [...pedidas].filter(id => !activas.has(id)).concat([...activas].filter(id => !pedidas.has(id))) // sin repetidas (Codex r2)
    const fichasDelActor = tocadas.length
      ? await prisma.staffVenue.findMany({
          where: { staffId: sesion.userId, venueId: { in: tocadas } }, // también la apagada (ver 3b)
          select: { venueId: true, role: true },
          take: tocadas.length, // una ficha por sucursal (@@unique staffId+venueId)
        })
      : []
    for (const ficha of fichasDelActor) {
      const rolDelObjetivoAhi = puestoAlDarle(p.filasDelObjetivo, ficha.venueId, p.rolNuevo)
      const nivelAhi = ROLE_HIERARCHY[ficha.role as keyof typeof ROLE_HIERARCHY] ?? 0
      const nivelDelObjetivoAhi = ROLE_HIERARCHY[rolDelObjetivoAhi] ?? 0
      if (nivelDelObjetivoAhi > nivelAhi) {
        return rechazo(
          403,
          'role_above',
          'En una de esas sucursales tu rol es menor al que esa persona tendría ahí: pídeselo a quien la administra.',
        )
      }
    }
  }

  if (staffId === sesion.userId) {
    if (activas.size > 0 && p.sucursalesPedidas.length === 0) {
      return rechazo(409, 'last_access', 'No puedes quitarte tu último acceso al negocio.')
    }
    if (agrega && !actorEsDuenoDeLaOrg) {
      return rechazo(403, 'self_assignment', 'No puedes darte acceso a otras sucursales: pídeselo al dueño del negocio.')
    }
  }

  if (staffId !== sesion.userId && membresiaDelObjetivo.role === 'OWNER' && [...activas].some(id => !p.sucursalesPedidas.includes(id))) {
    return rechazo(409, 'org_owner', MENSAJE_ES_DUENA)
  }

  if (!persona.active && agrega) {
    return rechazo(409, 'staff_deactivated', 'Esa persona está dada de baja. Reactívala antes de asignarle sucursales.')
  }

  return null
}
