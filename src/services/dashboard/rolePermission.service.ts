import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { type Prisma, StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  canModifyRole,
  MODIFIABLE_ROLES_BY_LEVEL,
  CRITICAL_PERMISSIONS,
  ROLE_HIERARCHY,
  validatePermissionFormat,
  expandWildcards,
  permissionListGrants,
} from '../../lib/permissions'
import logger from '@/config/logger'
import { DEPENDENCIAS_DEL_EDITOR } from '../../lib/dependenciasDelEditor'
import {
  PERMISOS_FUERA_DEL_CATALOGO,
  SELECT_FILA_DE_ROL,
  SIN_PERMISOS,
  candadoDelPuesto,
  efectivosDeFila,
  esComodin,
  esListaExacta,
  esPermisoConocido,
  abrirComodines,
  escrituraAbierta,
  filaConcede,
  filaConcedeElCatalogoDeSucursal,
  listaTrasCambios,
  permisosConocidos,
  type CambiosDeCasillas,
  type FilaDeRol,
} from '../../lib/permisosDelRol'
import { listaDeMigracion } from '../../lib/migracionListaExacta'
import { logAction } from './activity-log.service'
import { getUserAccess, hasPermission as accesoConcede } from '../access/access.service'
import { accesoPorFuncion, leerMarcaBlancaDeSucursales, quitaLaMarcaBlanca } from '../access/marcaBlanca'

/** El panel viejo (lista completa o «Restablecer» sin versión) no reescribe un puesto que ya es lista exacta. */
const puestoConListaExacta = () =>
  new ConflictError('Recarga la página: este puesto ya se guardó con la versión nueva de «Roles y permisos».', 'PUESTO_CON_LISTA_EXACTA')

/** SUPERADMIN no se guarda por casillas: el PUT nuevo, el viejo (después del script) y «Restablecer» contestan lo mismo. */
const puestoNoEditable = () => new BadRequestError('Este puesto no se edita desde «Roles y permisos».', 'PUESTO_NO_EDITABLE')

/**
 * `updatedAt` explícito de cada escritura del editor (Codex f3-código r1): nunca igual ni anterior al de la fila que reemplaza,
 * así la `version` siempre avanza aunque el reloj del servidor retroceda o dos escrituras caigan en el mismo milisegundo.
 */
const siguienteVersion = (anterior: { updatedAt: Date } | null) =>
  new Date(Math.max(Date.now(), anterior ? anterior.updatedAt.getTime() + 1 : 0))

/**
 * Get custom role permissions for a specific role in a venue
 * Returns null if no custom permissions are set (uses defaults)
 */
export async function getRolePermissions(venueId: string, role: StaffRole) {
  const rolePermission = await prisma.venueRolePermission.findUnique({
    where: {
      venueId_role: {
        venueId,
        role,
      },
    },
    include: {
      modifier: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
    },
  })

  return rolePermission
}

/** Campos que el editor nuevo necesita por puesto (opcionales para un panel viejo). SUPERADMIN no se guarda por casillas. */
function camposDelEditor(role: StaffRole, fila: Parameters<typeof efectivosDeFila>[1], escrituraAbierta: boolean) {
  const efectivos = efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS)
  return {
    listaExacta: esListaExacta(fila),
    admiteCambios: escrituraAbierta && role !== StaffRole.SUPERADMIN,
    accesoTotal: efectivos.includes('*:*'),
    /** Los comodines ya abiertos en permisos concretos: con esto el editor pinta las casillas (`*:refund` marca «Reembolsar»). */
    permisosAbiertos: abrirComodines(efectivos),
  }
}

/**
 * Codex f3-código r1 #4: por puesto, los permisos conocidos que la marca blanca de la sucursal le quita (la MISMA regla que
 * `getUserAccess`). Campo aditivo `quitaLaMarcaBlanca`, sólo cuando quita algo: el editor lo avisa al apagar «Todos los permisos».
 */
async function avisoDeMarcaBlanca(venueId: string): Promise<(role: StaffRole) => { quitaLaMarcaBlanca?: string[] }> {
  const modulo = (await leerMarcaBlancaDeSucursales(prisma, [venueId])).get(venueId) ?? null
  return role => {
    const quita = modulo ? quitaLaMarcaBlanca(role, accesoPorFuncion(modulo, role)).sort() : []
    return quita.length ? { quitaLaMarcaBlanca: quita } : {}
  }
}

/**
 * La ruta individual del panel: igual que `getRolePermissions` más los campos del editor. Una fila de lista exacta devuelve sus
 * EFECTIVOS en `permissions` (no las columnas viejas congeladas). La TPV sigue leyendo `getRolePermissions`, sin cambios.
 */
export async function getRolePermissionsParaElEditor(venueId: string, role: StaffRole) {
  // Antes que la fila: ver «getAllRolePermissions».
  const abierta = await escrituraAbierta(prisma)
  const fila = await getRolePermissions(venueId, role)
  if (!fila) return fila
  const campos = camposDelEditor(role, fila, abierta)
  const marcaBlanca = await avisoDeMarcaBlanca(venueId)
  return {
    ...fila,
    ...(campos.listaExacta ? { permissions: efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS) } : {}),
    ...campos,
    ...marcaBlanca(role),
    version: fila.updatedAt.toISOString(),
  }
}

/**
 * Get all role permissions for a venue
 * Returns both custom and default permissions for each role
 */
export async function getAllRolePermissions(venueId: string) {
  // Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError('Venue not found')
  }

  // Se lee ANTES de las filas: un GET que cruza el momento de la migración nunca junta casillas viejas con
  // `admiteCambios: true` (la migración también mueve `updatedAt`, así que una versión vieja recibe 409).
  const admiteCambios = await escrituraAbierta(prisma)

  // Get custom permissions and staff counts per role in parallel
  const [customPermissions, staffCounts, marcaBlanca] = await Promise.all([
    prisma.venueRolePermission.findMany({
      where: { venueId },
      include: {
        modifier: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    }),
    prisma.staffVenue.groupBy({
      by: ['role'],
      where: { venueId, active: true },
      _count: { role: true },
    }),
    avisoDeMarcaBlanca(venueId),
  ])

  // Build a map of role -> count
  const staffCountMap = new Map(staffCounts.map(sc => [sc.role, sc._count.role]))

  // Build response with all roles
  const roles = Object.values(StaffRole)
  return roles.map(role => {
    const custom = customPermissions.find(cp => cp.role === role)

    // 🔴 Se devuelven los permisos EFECTIVOS, no la lista cruda guardada.
    //
    // Antes esto mandaba `custom.permissions` tal cual cuando el venue tenía fila propia. Y
    // como ese campo es ADITIVO —se suma a los de fábrica, no los reemplaza—, la pantalla
    // mentía: un venue que guardó `['menu:read']` veía UNA casilla marcada mientras su rol
    // tenía en realidad los ~50 de fábrica más ésa. El admin creía haber recortado el rol y
    // no había recortado nada.
    //
    // `getEffectiveRolePermissions` es la MISMA función con la que el backend autoriza, así
    // que lo que se pinta es exactamente lo que el rol puede hacer — exclusiones incluidas.
    const rawPermissions = efectivosDeFila(role, custom).filter(p => p !== SIN_PERMISOS)

    // Expand wildcards to individual permissions for frontend display
    const expandedPermissions = expandWildcards(rawPermissions)

    return {
      role,
      permissions: expandedPermissions,
      // Lo que este venue QUITÓ explícitamente. La pantalla lo necesita para distinguir
      // "nunca lo tuvo" de "se lo quitaron", y para no re-mandarlo como si fuera nuevo.
      deniedPermissions: (custom?.deniedPermissions as string[] | undefined) ?? [],
      isCustom: !!custom,
      modifiedBy: custom?.modifier || null,
      modifiedAt: custom?.updatedAt || null,
      staffCount: staffCountMap.get(role) || 0,
      // «Permisos como Square» (hz:e255fb63:D3), campos nuevos y opcionales: un panel viejo los ignora.
      ...camposDelEditor(role, custom, admiteCambios),
      ...marcaBlanca(role),
      /** Lo que el editor manda de regreso para saber si otra persona cambió el puesto mientras lo editaba. */
      version: custom ? custom.updatedAt.toISOString() : 'fabrica',
    }
  })
}

const editorDesactualizado = () =>
  new ConflictError('Recarga la página: los permisos cambiaron desde que la abriste.', 'EDITOR_DESACTUALIZADO')

/** La `version` que el GET le da al editor: `updatedAt` de la fila, o `'fabrica'` si el puesto no tiene fila. */
const versionDeFila = (fila: { updatedAt: Date } | null) => (fila ? fila.updatedAt.toISOString() : 'fabrica')

/** Lo que el puesto no puede GANAR si quien edita no lo tiene: «Todos los permisos», lo de sistema y lo de fuera del catálogo. */
const SENSIBLES = ['*:*', ...PERMISOS_FUERA_DEL_CATALOGO]
const esComodinSensible = (p: string) => p === '*:*' || (esComodin(p) && p.startsWith('system:'))

/** Un nombre que el editor puede mandar: un permiso conocido, o un comodín que cubre alguno. */
const nombreValido = (p: string) =>
  esComodin(p) ? /^[^:]+:[^:]+$/.test(p) && permisosConocidos().some(q => permissionListGrants([p], q)) : esPermisoConocido(p)

/**
 * Lo sensible que el puesto GANA al pasar de `antes` a `lista` se mide contra la PERSONA que edita (`getUserAccess`, el mismo lector
 * que `checkPermission`: su Conjunto manda). Lo usan el guardado del editor y «Restablecer»: devolver la fábrica también puede
 * regalar algo (`orders:delete` por `orders:*`).
 */
async function exigirQueQuienEditaTengaLoSensible(
  tx: Prisma.TransactionClient,
  modifiedById: string,
  venueId: string,
  antes: string[],
  lista: string[],
): Promise<void> {
  const gana = [
    ...new Set([
      ...SENSIBLES.filter(x => permissionListGrants(lista, x) && !permissionListGrants(antes, x)),
      ...lista.filter(x => esComodinSensible(x) && !permissionListGrants(antes, x)),
    ]),
  ]
  if (gana.length === 0) return
  const acceso = await getUserAccess(modifiedById, venueId, undefined, undefined, tx)
  const noLosTiene = gana.filter(x => !accesoConcede(acceso, x))
  if (noLosTiene.length > 0) throw new ForbiddenError(`No puedes otorgar permisos que tú no posees: ${noLosTiene.join(', ')}`)
}

/**
 * El editor nuevo de «Roles y permisos» (hz:e255fb63:D3, fase 3): aplica `cambios` sobre lo guardado y lo guarda como LISTA
 * EXACTA. Una transacción con el candado del puesto; si la fila cambió desde que el panel la leyó (`version`), 409 y nada se
 * escribe: otra pestaña o un reintento tras una respuesta perdida nunca deshacen lo que guardó otro. Lo sensible que el
 * puesto GANA se mide contra la PERSONA que edita (`getUserAccess`, el mismo lector que `checkPermission`: su Conjunto manda).
 */
export async function guardarCambiosDelPuesto(p: {
  venueId: string
  role: StaffRole
  cambios: CambiosDeCasillas
  version: string
  modifiedById: string
  modifierRole: StaffRole
}): Promise<{ role: StaffRole; permissions: string[]; listaExacta: true; cambio: boolean; version: string }> {
  const { venueId, role, cambios, version, modifiedById, modifierRole } = p
  // `efectivosDeFila` no lee listas exactas en SUPERADMIN: guardarla volvería exacta una fila que nadie lee.
  if (role === StaffRole.SUPERADMIN) {
    throw puestoNoEditable()
  }
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(`No puedes cambiar los permisos del puesto ${role}.`)
  }
  const desconocidos = [...cambios.marcar, ...cambios.desmarcar].filter(x => !nombreValido(x))
  if (desconocidos.length > 0) {
    throw new BadRequestError(`Permisos desconocidos: ${desconocidos.join(', ')}.`, 'PERMISO_DESCONOCIDO')
  }

  const r = await prisma.$transaction(async tx => {
    await candadoDelPuesto(tx, venueId, role)
    if (!(await escrituraAbierta(tx))) throw editorDesactualizado()
    const fila = await tx.venueRolePermission.findUnique({
      where: { venueId_role: { venueId, role } },
      select: { ...SELECT_FILA_DE_ROL, updatedAt: true },
    })
    if (versionDeFila(fila) !== version) throw editorDesactualizado()

    const antes = efectivosDeFila(role, fila).filter(x => x !== SIN_PERMISOS)
    const resultado = listaTrasCambios(antes, cambios, role)
    if ('error' in resultado) {
      if (resultado.error === 'EDITOR_DESACTUALIZADO') throw editorDesactualizado()
      throw new BadRequestError(
        `No se puede quitar «${resultado.permiso}»: lo necesita «${resultado.loNecesita}». Quita las dos.`,
        'PERMISO_NECESARIO',
        { permiso: resultado.permiso, loNecesita: resultado.loNecesita },
      )
    }
    const lista = resultado.lista

    await exigirQueQuienEditaTengaLoSensible(tx, modifiedById, venueId, antes, lista)

    if (modifierRole === role) {
      const criticos = CRITICAL_PERMISSIONS.filter(cp => !permissionListGrants(lista, cp))
      if (criticos.length > 0) {
        throw new BadRequestError(`No puedes quitarle a tu propio puesto: ${criticos.join(', ')}. Te quedarías sin acceso a Ajustes.`)
      }
    }

    const igual = lista.length === new Set(antes).size && lista.every(x => antes.includes(x))
    if (igual) return { antes, lista, cambio: false, version }
    const ahora = new Date()
    const updatedAt = siguienteVersion(fila)
    const escrita = await tx.venueRolePermission.upsert({
      where: { venueId_role: { venueId, role } },
      create: {
        venueId,
        role,
        permissions: [],
        deniedPermissions: [],
        exactPermissions: lista,
        exactSince: ahora,
        modifiedBy: modifiedById,
        updatedAt,
      },
      update: { exactPermissions: lista, exactSince: ahora, modifiedBy: modifiedById, updatedAt },
      select: { updatedAt: true },
    })
    return { antes, lista, cambio: true, version: escrita.updatedAt.toISOString() }
  })

  if (r.cambio) {
    logAction({
      staffId: modifiedById,
      venueId,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entity: 'VenueRolePermission',
      data: { role, marcar: cambios.marcar, desmarcar: cambios.desmarcar, antes: r.antes.length, despues: r.lista.length },
    })
  }

  const efectivos = efectivosDeFila(role, { permissions: [], deniedPermissions: [], exactPermissions: r.lista, exactSince: new Date() })
  return {
    role,
    permissions: expandWildcards(efectivos.filter(x => x !== SIN_PERMISOS)),
    listaExacta: true,
    cambio: r.cambio,
    version: r.version,
  }
}

/**
 * Update permissions for a specific role in a venue
 * Includes validation for hierarchy and self-lockout protection
 */
export async function updateRolePermissions(
  venueId: string,
  role: StaffRole,
  permissions: string[],
  modifiedById: string,
  modifierRole: StaffRole,
  /**
   * Lo que este venue QUITA. Va aparte de `permissions` porque ese campo es ADITIVO a
   * propósito —así un venue que personalizó hace meses sigue recibiendo los permisos que
   * la plataforma agregue después—, y con él solo era IMPOSIBLE quitar: el dashboard
   * prometía reemplazo y el backend hacía suma. Ver `getEffectiveRolePermissions`.
   */
  deniedPermissions: string[] = [],
) {
  // 1. Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError('Venue not found')
  }

  // 2. Verify modifier exists
  const modifier = await prisma.staff.findUnique({
    where: { id: modifiedById },
  })

  if (!modifier) {
    throw new NotFoundError('Modifier staff not found')
  }

  // 3. Check hierarchy: can modifier modify target role?
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(
      `${modifierRole} cannot modify permissions for ${role}. ` +
        `You can only modify: ${MODIFIABLE_ROLES_BY_LEVEL[modifierRole].join(', ')}`,
    )
  }

  // 3a. «Permisos como Square» (hz:e255fb63:D3): si el puesto ya es lista exacta, el panel viejo recibe «Recarga» ANTES de que
  // se revise lo que manda (Codex f1-r3 #2: antes podía salirle un 403 por `*:*` y un mensaje que no ayuda). Se vuelve a
  // revisar bajo el candado al escribir.
  const destino = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role } },
    select: SELECT_FILA_DE_ROL,
  })
  const yaAbierta = await escrituraAbierta(prisma)
  if (yaAbierta && role === StaffRole.SUPERADMIN) throw puestoNoEditable()
  if (esListaExacta(destino) || yaAbierta) throw puestoConListaExacta()

  // 3b. Privilege-escalation guard: a modifier may not GRANT an elevated permission
  // they do not themselves hold. Scoped to the escalation-sensitive tier — the
  // global wildcard `*:*` and the `system:*` namespace that gates
  // /dashboard/superadmin/* — because ordinary role defaults are NOT strict
  // supersets of one another (e.g. MANAGER holds `tpv-payments:pay-later` that
  // OWNER's defaults omit), so a blanket subset check would wrongly block
  // legitimate edits. Without this an ADMIN could add `system:manage`/`*:*` to a
  // role and then reach the superadmin API. Only SUPERADMIN holds `*:*`, so only
  // they can grant these. NOTE: `modifierRole` MUST be the caller's role resolved
  // for THIS venue (controller passes req.resolvedRole), not their raw JWT role.
  // 🔴 Con lo que el negocio le QUITÓ al rol del que edita (`deniedPermissions`), igual que `checkPermission`: un
  // permiso retirado ya no es suyo y no lo puede otorgar (hermano del P1 #2 de Codex en B3b, el PIN que lo ignoraba).
  const modifierPermRow = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role: modifierRole } },
    select: SELECT_FILA_DE_ROL,
  })
  const isEscalationSensitive = (p: string) => p === '*:*' || p.startsWith('system:')
  const escalatedPermissions = permissions.filter(p => isEscalationSensitive(p) && !filaConcede(modifierRole, modifierPermRow, p))
  if (escalatedPermissions.length > 0) {
    throw new ForbiddenError(`No puedes otorgar permisos que tú no posees: ${escalatedPermissions.join(', ')}`)
  }

  // 4. Self-lockout protection: if modifying own role, ensure critical permissions remain
  if (modifierRole === role) {
    const hasCriticalPermissions = CRITICAL_PERMISSIONS.every(cp => permissions.includes(cp) || permissions.includes('*:*'))

    if (!hasCriticalPermissions) {
      const missingCritical = CRITICAL_PERMISSIONS.filter(cp => !permissions.includes(cp) && !permissions.includes('*:*'))

      throw new BadRequestError(
        `Cannot remove critical permissions from your own role: ${missingCritical.join(', ')}. ` +
          `This would lock you out of the settings.`,
      )
    }
  }

  // 5. Override mode protection: prevent privilege escalation
  // If target role is wildcard (OWNER/ADMIN/SUPERADMIN) and permissions are being restricted,
  // ensure modifier has sufficient hierarchy level
  const defaultPerms = DEFAULT_PERMISSIONS[role] || []
  const isWildcardRole = defaultPerms.includes('*:*')
  const isOverrideMode = isWildcardRole && !permissions.includes('*:*')

  if (isOverrideMode) {
    // Verify modifier can handle override mode for this role
    const modifierLevel = ROLE_HIERARCHY[modifierRole] || 0
    const targetLevel = ROLE_HIERARCHY[role] || 0

    // Extra validation: ensure modifier is same level or higher
    if (modifierLevel < targetLevel) {
      throw new ForbiddenError(
        `${modifierRole} cannot use override mode to restrict ${role} permissions. ` +
          `Override mode for wildcard roles requires equal or higher hierarchy level.`,
      )
    }

    // Log override mode usage for audit trail
    logger.info(`Override mode activated for ${role} in venue ${venueId}`, {
      venueId,
      role,
      modifiedById,
      modifierRole,
      permissionsCount: permissions.length,
      message: 'Wildcard role permissions replaced with custom permissions (override mode)',
    })
  }

  // 6. Validate permission format and detect unknown permissions
  const invalidPermissions: string[] = []
  const unknownPermissions: string[] = []

  permissions.forEach(p => {
    const validationError = validatePermissionFormat(p)
    if (validationError) {
      // Check if it's a format error or just unknown permission
      // Valid formats: "resource:action" (2 parts) or "resource:action:subaction" (3 parts)
      const parts = p.split(':')
      const hasValidFormat = (parts.length === 2 || parts.length === 3) && parts.every(part => part.length > 0)
      if (!hasValidFormat) {
        invalidPermissions.push(p)
      } else {
        unknownPermissions.push(p)
      }
    }
  })

  // Block invalid formats (critical error)
  if (invalidPermissions.length > 0) {
    throw new BadRequestError(
      `Invalid permission format: ${invalidPermissions.join(', ')}. Expected format: "resource:action" or "resource:action:subaction"`,
    )
  }

  // Warn about unknown permissions (may be typos, but don't block)
  if (unknownPermissions.length > 0) {
    logger.warn(`Unknown permissions detected for role ${role} in venue ${venueId}`, {
      venueId,
      role,
      unknownPermissions,
      modifiedById,
      message: 'These permissions may be typos or deprecated. Please verify.',
    })
  }

  // 7. Check if reverting to defaults (same as default permissions)
  const defaultPermissions = DEFAULT_PERMISSIONS[role] || []
  const isSameAsDefault = permissions.length === defaultPermissions.length && permissions.every(p => defaultPermissions.includes(p))

  // 🔴 «Permisos como Square» (hz:e255fb63:D3): el panel VIEJO escribe por aquí. Bajo el candado del puesto, y nunca sobre una
  // fila que ya es lista exacta (la guardó el editor nuevo): la reescribiría con la regla vieja y el dueño perdería lo que vio.
  const escribirComoAntes = <T>(escribir: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async tx => {
      await candadoDelPuesto(tx, venueId, role)
      // Después del script sólo existe la lista exacta: el panel viejo nunca escribe una heredada, tampoco en un puesto sin fila.
      if (await escrituraAbierta(tx)) throw role === StaffRole.SUPERADMIN ? puestoNoEditable() : puestoConListaExacta()
      const actual = await tx.venueRolePermission.findUnique({ where: { venueId_role: { venueId, role } }, select: SELECT_FILA_DE_ROL })
      if (esListaExacta(actual)) {
        throw puestoConListaExacta()
      }
      return escribir(tx)
    })

  // If same as default, delete custom permissions (revert to defaults)
  if (isSameAsDefault) {
    await escribirComoAntes(tx =>
      tx.venueRolePermission.deleteMany({
        where: {
          venueId,
          role,
        },
      }),
    )

    logAction({
      staffId: modifiedById,
      venueId,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entity: 'VenueRolePermission',
      data: { role, permissionCount: permissions.length },
    })

    logger.info(`Reverted ${role} permissions to defaults for venue ${venueId}`, {
      venueId,
      role,
      modifiedById,
    })

    return {
      role,
      permissions: expandWildcards(defaultPermissions),
      isCustom: false,
    }
  }

  // 8. Upsert custom permissions
  const rolePermission = await escribirComoAntes(tx =>
    tx.venueRolePermission.upsert({
      where: {
        venueId_role: {
          venueId,
          role,
        },
      },
      create: {
        venueId,
        role,
        permissions,
        deniedPermissions,
        modifiedBy: modifiedById,
      },
      update: {
        permissions,
        deniedPermissions,
        modifiedBy: modifiedById,
      },
      include: {
        modifier: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    }),
  )

  logAction({
    staffId: modifiedById,
    venueId,
    action: 'ROLE_PERMISSIONS_UPDATED',
    entity: 'VenueRolePermission',
    data: { role, permissionCount: permissions.length },
  })

  logger.info(`Updated ${role} permissions for venue ${venueId}`, {
    venueId,
    role,
    permissionsCount: permissions.length,
    modifiedById,
  })

  return {
    role: rolePermission.role,
    permissions: rolePermission.permissions,
    isCustom: true,
    modifiedBy: rolePermission.modifier,
    modifiedAt: rolePermission.updatedAt,
  }
}

/** Una fila heredada sin nada propio: lo que la fábrica del puesto concede hoy (con sus dependencias). */
const FILA_DE_FABRICA: FilaDeRol = { permissions: [], deniedPermissions: [], exactPermissions: [], exactSince: null }

/**
 * «Restablecer» (revert to defaults).
 * - Sin `version` (panel viejo): antes del script borra la fila heredada como hoy; después, 409 `PUESTO_CON_LISTA_EXACTA`.
 * - Con `version` (la del GET): si cambió, 409 `EDITOR_DESACTUALIZADO`. Antes del script borra como hoy; después NO borra:
 *   escribe como lista exacta lo que la fábrica del puesto concede HOY (`listaDeMigracion` sobre una fila sin nada propio, y las
 *   casillas del catálogo de sucursal como las contesta su ruta para un puesto sin fila), así la versión avanza y un guardado
 *   viejo recibe 409. Pasa por la misma revisión de lo sensible que el guardado del editor.
 */
export async function deleteRolePermissions(
  venueId: string,
  role: StaffRole,
  modifierRole: StaffRole,
  performedBy?: string,
  version?: string,
) {
  // Check hierarchy
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(`${modifierRole} cannot modify permissions for ${role}`)
  }

  // Bajo el candado del puesto, como todo escritor (hz:e255fb63:D3): la marca y la fila que se leen son las que se escriben.
  const escrita = await prisma.$transaction(async tx => {
    await candadoDelPuesto(tx, venueId, role)
    const abierta = await escrituraAbierta(tx)
    if (abierta && version === undefined) throw puestoConListaExacta()
    if (abierta && role === StaffRole.SUPERADMIN) {
      throw puestoNoEditable()
    }
    const fila = await tx.venueRolePermission.findUnique({
      where: { venueId_role: { venueId, role } },
      select: { ...SELECT_FILA_DE_ROL, updatedAt: true },
    })
    if (version !== undefined && versionDeFila(fila) !== version) throw editorDesactualizado()

    if (!abierta) {
      // Antes del script, como hoy. Nunca borra una lista exacta (otra persona la guardó con el editor nuevo; Codex v6-r1 C1).
      if (esListaExacta(fila)) throw puestoConListaExacta()
      await tx.venueRolePermission.deleteMany({ where: { venueId, role } })
      return null
    }

    if (!performedBy) throw new ForbiddenError('Falta quién restablece el puesto.')
    const catalogo = {
      read: filaConcedeElCatalogoDeSucursal(role, null, 'catalog-venue:read'),
      requestOverride: filaConcedeElCatalogoDeSucursal(role, null, 'catalog-venue:request-override'),
    }
    const lista = listaDeMigracion(role, FILA_DE_FABRICA, catalogo).sort()
    const antes = efectivosDeFila(role, fila).filter(x => x !== SIN_PERMISOS)
    // Ya es su fábrica como lista exacta: nada que escribir ni que auditar (Codex f3-código r1). Contesta éxito con su versión.
    const yaEsLaFabrica = esListaExacta(fila) && new Set(antes).size === lista.length && lista.every(x => antes.includes(x))
    if (yaEsLaFabrica) return { lista, version: versionDeFila(fila), cambio: false }
    await exigirQueQuienEditaTengaLoSensible(tx, performedBy, venueId, antes, lista)
    const ahora = new Date()
    const updatedAt = siguienteVersion(fila)
    const r = await tx.venueRolePermission.upsert({
      where: { venueId_role: { venueId, role } },
      create: {
        venueId,
        role,
        permissions: [],
        deniedPermissions: [],
        exactPermissions: lista,
        exactSince: ahora,
        modifiedBy: performedBy,
        updatedAt,
      },
      update: { exactPermissions: lista, exactSince: ahora, modifiedBy: performedBy, updatedAt },
      select: { updatedAt: true },
    })
    return { lista, version: r.updatedAt.toISOString(), cambio: true }
  })

  if (escrita?.cambio !== false)
    logAction({
      staffId: performedBy ?? null, // quién restableció el rol — sin esto el asiento no tenía autor
      venueId,
      action: 'ROLE_PERMISSIONS_RESET',
      entity: 'VenueRolePermission',
      data: escrita ? { role, listaExacta: true, despues: escrita.lista.length } : { role },
    })

  logger.info(`Reset ${role} permissions to defaults for venue ${venueId}`, {
    venueId,
    role,
    listaExacta: !!escrita,
    cambio: escrita?.cambio ?? true,
  })

  if (escrita) {
    const efectivos = efectivosDeFila(role, { ...FILA_DE_FABRICA, exactPermissions: escrita.lista, exactSince: new Date() })
    return {
      role,
      permissions: expandWildcards(efectivos.filter(x => x !== SIN_PERMISOS)),
      isCustom: true,
      listaExacta: true as const,
      version: escrita.version,
    }
  }
  return {
    role,
    permissions: expandWildcards(DEFAULT_PERMISSIONS[role]),
    isCustom: false,
  }
}

/**
 * Get modifiable roles for a user based on their role
 */
export function getModifiableRoles(modifierRole: StaffRole): StaffRole[] {
  return MODIFIABLE_ROLES_BY_LEVEL[modifierRole] || []
}

/**
 * Get role hierarchy information for UI display
 */
export function getRoleHierarchyInfo() {
  return {
    hierarchy: ROLE_HIERARCHY,
    modifiableRoles: MODIFIABLE_ROLES_BY_LEVEL,
    criticalPermissions: CRITICAL_PERMISSIONS,
    defaultPermissions: DEFAULT_PERMISSIONS,
    dependenciasDelEditor: DEPENDENCIAS_DEL_EDITOR,
  }
}
