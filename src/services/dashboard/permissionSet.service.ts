import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import {
  DEFAULT_PERMISSIONS,
  NIVELES_DE_PARTIDA,
  validatePermissionFormat,
  ungrantablePermissions,
  conHistorialDelEquipo,
  permissionListGrants,
} from '../../lib/permissions'
import { permisosConocidos, sinNombresQueNoSeGuardan } from '../../lib/permisosDelRol'
import { PERMISO_VER_CONTACTO } from '../../lib/contactoDelCliente'
import { loQueNecesita } from '../../lib/dependenciasDelEditor'
import { Prisma } from '@prisma/client'
import type { StaffRole } from '@prisma/client'
import logger from '@/config/logger'
import { exigirRangoSobreConjunto } from '@/services/access/rangoEnLaSucursal'
import type { CreatePermissionSetInput, UpdatePermissionSetInput } from '../../schemas/dashboard/permissionSet.schema'
import { logAction } from './activity-log.service'
import { getContext } from '@/observability/executionContext'

const MAX_PERMISSION_SETS_PER_VENUE = 20

/**
 * hz:1c2e2347:D3: el editor prende y apaga juntas las casillas que se necesitan (`DEPENDENCIAS_DEL_EDITOR`, como el de puestos).
 * Si el guardado DEJA una casilla sin lo que necesita y la lista de partida no estaba así, el editor que lo mandó tiene un mapa
 * viejo (o no lo tiene): «Recarga la página» y no se escribe. Lo que ya venía así no bloquea (un conjunto guardado antes con un
 * hueco no se revisa por cambiarle otra casilla). Las plantillas de nivel ya vienen cerradas (`plantillaDelNivel`).
 */
function exigirDependencias(partida: readonly string[], lista: readonly string[]): void {
  for (const p of permisosConocidos()) {
    if (!permissionListGrants(lista, p)) continue
    const yaVenia = permissionListGrants(partida, p)
    // Una dependencia que un conjunto no puede guardar (no es casilla) no se exige: el editor tampoco la ofrece (Codex r1 #2). Desde
    // hz:58b9ff48:D1 no queda ninguna en el mapa, y una prueba lo vigila (dashboard.comandosDeTerminal.routes.permissions.test.ts).
    const falta = loQueNecesita(p).find(
      d => validatePermissionFormat(d) === null && !permissionListGrants(lista, d) && !(yaVenia && !permissionListGrants(partida, d)),
    )
    if (falta) {
      throw new ConflictError(`Recarga la página: «${p}» necesita «${falta}» y no venía marcado.`, 'EDITOR_DESACTUALIZADO')
    }
  }
}

/**
 * La lista con la que el editor abre un nivel: su fábrica con las dependencias YA marcadas (hz:58b9ff48:D2). Un conjunto es lista
 * exacta, así que lo que el nivel necesita para funcionar tiene que venir marcado y verse; la fábrica cruda («Inicio» sin
 * «Analítica») sólo la manda un panel de antes de este cambio, y recibe «Recarga la página».
 */
const plantillaDelNivel = (nivel: (typeof NIVELES_DE_PARTIDA)[number]): string[] => [...DEFAULT_PERMISSIONS[nivel]]

/** Sin nivel (panel viejo): pasa si cuadra con alguno de los niveles de fábrica; si con ninguno, el error del primero. */
function exigirContraAlgunNivel(lista: readonly string[]): void {
  let primerError: unknown
  for (const nivel of NIVELES_DE_PARTIDA) {
    try {
      exigirDependencias(plantillaDelNivel(nivel), lista)
      return
    } catch (e) {
      primerError ??= e
    }
  }
  throw primerError
}

/**
 * Privilege-escalation guard: a caller may only put permissions in a set that their own
 * role, or a level the editor offers them, grants. Without this, an ADMIN could fold `*:*` (or OWNER-only perms) into
 * a set and assign it to exceed their level — the same escalation `canAssignRole` blocks
 * on the role path. `callerRole` is optional: absent = internal/system caller (no ceiling).
 */
function assertCanGrant(callerRole: StaffRole | undefined, permissions: string[]): void {
  if (!callerRole) return
  const ungrantable = ungrantablePermissions(callerRole, permissions)
  if (ungrantable.length > 0) {
    // El código le dice al panel que este motivo sí se enseña junto al título (hz:76b83345:D1).
    throw new ForbiddenError(`No puedes otorgar permisos que tu rol no tiene: ${ungrantable.join(', ')}`, 'TECHO_DE_PERMISOS')
  }
}

/**
 * Regreso de la etapa C a la A (hz:e255fb63:D1): el conjunto conserva «Ver teléfono y correo» aunque hoy ningún puesto lo tenga de fábrica. Quien
 * guarda otra casilla no lo está otorgando. Con la etapa C ya no hace falta.
 */
const sinElQueYaTraia = (antes: string[], lista: string[]) => lista.filter(p => p !== PERMISO_VER_CONTACTO || !antes.includes(p))

export async function getAll(venueId: string) {
  return prisma.permissionSet.findMany({
    where: { venueId },
    include: {
      _count: { select: { staffVenues: true } },
    },
    orderBy: { name: 'asc' },
  })
}

export async function getById(venueId: string, id: string) {
  const permissionSet = await prisma.permissionSet.findFirst({
    where: { id, venueId },
    include: {
      _count: { select: { staffVenues: true } },
    },
  })

  if (!permissionSet) {
    throw new NotFoundError('Conjunto de permisos no encontrado')
  }

  return permissionSet
}

/**
 * El nombre viejo de la cortesía de la terminal no se guarda (4d-1, opción 3): se quita de lo que llega antes de validar, revisar
 * el rango o comparar. Un conjunto que ya lo traía guardado lo devuelve el panel de hoy en sus listas (Codex 4d código r4).
 */
const sinNombresViejos = <T extends { permissions?: string[]; basePermissions?: string[] }>(data: T): T => ({
  ...data,
  ...(data.permissions && { permissions: sinNombresQueNoSeGuardan(data.permissions) }),
  ...(data.basePermissions && { basePermissions: sinNombresQueNoSeGuardan(data.basePermissions) }),
})

// hz:58b9ff48:D4: la base tiene un nombre único por sucursal (venueId + name). Si alguien repite uno, el choque (P2002) sale como un 409
// con su motivo y no como un 500 «inesperado»; el panel muestra ese texto.
const nombreRepetido = (err: unknown): never => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('Ya existe un conjunto de permisos con ese nombre. Elige otro.', 'NOMBRE_REPETIDO')
  }
  throw err
}

export async function create(venueId: string, recibido: CreatePermissionSetInput, createdBy: string, callerRole?: StaffRole) {
  const data = sinNombresViejos(recibido)
  // Check venue limit
  const count = await prisma.permissionSet.count({ where: { venueId } })
  if (count >= MAX_PERMISSION_SETS_PER_VENUE) {
    throw new BadRequestError(`No se pueden crear más de ${MAX_PERMISSION_SETS_PER_VENUE} conjuntos de permisos por sucursal`)
  }

  // Validate all permissions
  validatePermissions(data.permissions)
  // Privilege-escalation guard: can't grant permissions above the caller's own role.
  assertCanGrant(callerRole, data.permissions)
  // Contra el nivel de fábrica del que partió el editor, con la lista del SERVIDOR (quien llama no puede decir «ya venía así»; Codex
  // r1 #1). Un panel que no lo dice (el de antes de este cambio) pasa sólo si cuadra con alguno de los niveles (Codex r2 #1). Desde
  // hz:58b9ff48:D2 los niveles son la plantilla cerrada: la fábrica cruda de un panel viejo recibe «Recarga la página».
  if (data.nivel) exigirDependencias(plantillaDelNivel(data.nivel), data.permissions)
  else exigirContraAlgunNivel(data.permissions)
  // Después del candado: lo que agrega el servidor no es algo que el llamador se esté otorgando, es lo que ya se veía.
  const permissions = conHistorialDelEquipo(data.permissions, data.withoutTeamSalesHistory === true)

  const permissionSet = await prisma.permissionSet
    .create({
      data: {
        venueId,
        name: data.name,
        description: data.description,
        permissions,
        color: data.color,
        createdBy,
      },
      include: {
        _count: { select: { staffVenues: true } },
      },
    })
    .catch(nombreRepetido)

  logger.info('Permission set created', {
    venueId,
    permissionSetId: permissionSet.id,
    name: data.name,
    permissionsCount: permissions.length,
    createdBy,
  })

  void logAction({
    staffId: createdBy,
    venueId,
    action: 'PERMISSION_SET_CREATED',
    entity: 'permission-set',
    entityId: permissionSet.id,
    data: {
      name: data.name,
      description: data.description,
      permissionsCount: permissions.length,
      permissions,
      color: data.color,
    },
  })

  return permissionSet
}

const mismaLista = (a: readonly string[], b: readonly string[]) => {
  const sb = new Set(b)
  return new Set(a).size === sb.size && a.every(p => sb.has(p))
}

export async function update(venueId: string, id: string, data: UpdatePermissionSetInput, callerRole?: StaffRole) {
  const { existing, permissionSet } = await prisma.$transaction(tx => actualizar(tx, venueId, id, data, callerRole)).catch(nombreRepetido)

  logger.info('Permission set updated', {
    venueId,
    permissionSetId: id,
    name: permissionSet.name,
  })

  void logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'PERMISSION_SET_UPDATED',
    entity: 'permission-set',
    entityId: id,
    data: {
      name: permissionSet.name,
      previousName: existing.name,
      permissionsCount: permissionSet.permissions.length,
      changedFields: Object.keys(data),
      previousPermissionsCount: existing.permissions.length,
    },
  })

  return permissionSet
}

async function actualizar(
  tx: Prisma.TransactionClient,
  venueId: string,
  id: string,
  recibido: UpdatePermissionSetInput,
  callerRole?: StaffRole,
) {
  const data = sinNombresViejos(recibido)
  // La fila se aparta ANTES de leerla (4d-1): dos guardados del mismo conjunto no se cruzan; el segundo compara contra lo que dejó
  // el primero.
  await tx.$queryRaw`SELECT 1 FROM "PermissionSet" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
  const existing = await tx.permissionSet.findFirst({
    where: { id, venueId },
  })

  if (!existing) {
    throw new NotFoundError('Conjunto de permisos no encontrado')
  }

  // Quien guarda sin decir nada no cambia el historial del equipo: se queda como lo tenía el conjunto (ver la regla).
  // Si el editor no tocó la lista desde que la abrió, no hay lista que guardar, aunque la guardada haya cambiado (Codex r4 #1).
  const sinTocar = data.permissions && data.basePermissions && mismaLista(data.permissions, data.basePermissions)
  // 4d-1, opción 3 (founder, 15-dic): quien sí tocó la lista la editó sobre la que abrió. Si otra persona la cambió mientras tanto,
  // guardar pisaría ese cambio sin verlo: «Recarga la página», como el editor de puestos, y no se escribe nada.
  if (
    data.permissions &&
    data.basePermissions &&
    !sinTocar &&
    !mismaLista(data.basePermissions, sinNombresQueNoSeGuardan(existing.permissions))
  ) {
    throw new ConflictError('Recarga la página: los permisos cambiaron desde que la abriste.', 'EDITOR_DESACTUALIZADO')
  }
  const pedida =
    data.permissions && !sinTocar && conHistorialDelEquipo(data.permissions, data.withoutTeamSalesHistory === true, existing.permissions)
  // El editor manda la lista completa aunque sólo cambie el nombre o el color: si la lista no cambia, ni se revisa ni se vuelve a
  // escribir (un renombre no pisa un cambio de permisos que el dueño acaba de hacer; hz:4f44541a:D3, Codex r2 #4 y r3 #4).
  const permissions = pedida && !mismaLista(pedida, existing.permissions) ? pedida : undefined
  if (permissions && data.permissions) {
    validatePermissions(data.permissions)
    // Privilege-escalation guard: can't grant permissions above the caller's own role.
    assertCanGrant(callerRole, sinElQueYaTraia(existing.permissions, data.permissions))
    exigirDependencias(existing.permissions, permissions)
    // Ni cambiarle los permisos a alguien de rango mayor que lo usa (hz:4f44541a:D3).
    // Con la MISMA transacción: pedir otra conexión mientras ésta retiene la fila puede agotar el grupo (Codex 4d código r4 #5).
    await exigirRangoSobreConjunto(venueId, id, callerRole, tx)
  }

  const permissionSet = await tx.permissionSet.update({
    where: { id },
    data: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.description !== undefined && { description: data.description }),
      ...(permissions !== undefined && { permissions }),
      ...(data.color !== undefined && { color: data.color }),
    },
    include: {
      _count: { select: { staffVenues: true } },
    },
  })
  return { existing, permissionSet }
}

export async function remove(venueId: string, id: string, callerRole?: StaffRole) {
  const existing = await prisma.permissionSet.findFirst({
    where: { id, venueId },
    include: { _count: { select: { staffVenues: true } } },
  })

  if (!existing) {
    throw new NotFoundError('Conjunto de permisos no encontrado')
  }
  // Borrarlo también le cambia los permisos a quien lo usa (hz:4f44541a:D3).
  await exigirRangoSobreConjunto(venueId, id, callerRole)

  await prisma.permissionSet.delete({ where: { id } })

  logger.info('Permission set deleted', {
    venueId,
    permissionSetId: id,
    name: existing.name,
    affectedStaff: existing._count.staffVenues,
  })

  void logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'PERMISSION_SET_DELETED',
    entity: 'permission-set',
    entityId: id,
    data: {
      name: existing.name,
      affectedStaff: existing._count.staffVenues,
      permissionsCount: existing.permissions.length,
    },
  })

  return { deleted: true, affectedStaff: existing._count.staffVenues }
}

export async function duplicate(venueId: string, id: string, newName: string, createdBy: string, callerRole?: StaffRole) {
  const existing = await prisma.permissionSet.findFirst({
    where: { id, venueId },
  })

  if (!existing) {
    throw new NotFoundError('Conjunto de permisos no encontrado')
  }

  // Privilege-escalation guard: can't duplicate a set whose permissions exceed the caller's
  // role (e.g. an ADMIN duplicating an OWNER-made `*:*` set to then assign it to themselves).
  const permissions = sinNombresQueNoSeGuardan(existing.permissions)
  assertCanGrant(callerRole, sinElQueYaTraia(existing.permissions, permissions))

  // Check venue limit
  const count = await prisma.permissionSet.count({ where: { venueId } })
  if (count >= MAX_PERMISSION_SETS_PER_VENUE) {
    throw new BadRequestError(`No se pueden crear más de ${MAX_PERMISSION_SETS_PER_VENUE} conjuntos de permisos por sucursal`)
  }

  const permissionSet = await prisma.permissionSet
    .create({
      data: {
        venueId,
        name: newName,
        description: existing.description,
        permissions,
        color: existing.color,
        createdBy,
      },
      include: {
        _count: { select: { staffVenues: true } },
      },
    })
    .catch(nombreRepetido)

  logger.info('Permission set duplicated', {
    venueId,
    sourceId: id,
    newId: permissionSet.id,
    newName,
    createdBy,
  })

  void logAction({
    staffId: createdBy,
    venueId,
    action: 'PERMISSION_SET_DUPLICATED',
    entity: 'permission-set',
    entityId: permissionSet.id,
    data: {
      sourceId: id,
      sourceName: existing.name,
      newName,
      permissionsCount: permissionSet.permissions.length,
    },
  })

  return permissionSet
}

function validatePermissions(permissions: string[]) {
  for (const perm of permissions) {
    const error = validatePermissionFormat(perm)
    if (error) {
      throw new BadRequestError(`Permiso inválido: ${error}`)
    }
  }
}
