import { createHash } from 'crypto'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { Prisma, StaffRole } from '@prisma/client'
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
  esperarEscritoresDePuestos,
  PERMISOS_FUERA_DEL_CATALOGO,
  SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION,
  SELECT_FILA_DE_ROL,
  SIN_PERMISOS,
  candadoDelPuesto,
  efectivosDeFila,
  esComodin,
  esPermisoConocido,
  abrirComodines,
  escrituraAbierta,
  filaConcede,
  filaConcedeElCatalogoDeSucursal,
  listaTrasCambios,
  permisosConocidos,
  type CambiosDeCasillas,
  esDeFabrica,
  YA_NO_ES_DE_FABRICA,
} from '../../lib/permisosDelRol'
import { logAction } from './activity-log.service'
import { getUserAccess, hasPermission as accesoConcede } from '../access/access.service'
import { DEFAULT_ROLE_SORT_ORDER, nombreDeFabrica } from './venueRoleConfig.dashboard.service'

/** La Apariencia de un puesto como la pinta el editor (D12, rumbo C): la misma que contesta `/role-config`. */
export type AparienciaDelPuesto = { displayName: string; description: string | null; color: string | null; showAsSeller: boolean }
/** Lo que el editor manda de la Apariencia: SÓLO los campos que el dueño tocó. `color: null` lo quita. */
export type CambiosDeApariencia = { displayName?: string; description?: string; color?: string | null; showAsSeller?: boolean }

const SELECT_APARIENCIA = { displayName: true, description: true, color: true, showAsSeller: true, updatedAt: true } as const
type FilaDeApariencia = AparienciaDelPuesto & { updatedAt: Date }

const aparienciaDeFila = (
  role: StaffRole,
  fila: FilaDeApariencia | null | undefined,
  venueType: string | null | undefined,
): AparienciaDelPuesto =>
  fila
    ? { displayName: fila.displayName, description: fila.description || null, color: fila.color, showAsSeller: fila.showAsSeller }
    : { displayName: nombreDeFabrica(role, venueType), description: null, color: null, showAsSeller: true }

/** Recorta y valida lo que llega (el controlador ya revisó la forma). El SERVIDOR guarda «sin descripción» como `null`. */
function normalizarApariencia(a: CambiosDeApariencia): CambiosDeApariencia {
  const n: CambiosDeApariencia = {}
  if (a.displayName !== undefined) {
    n.displayName = a.displayName.trim()
    if (!n.displayName) throw new BadRequestError('El nombre del puesto es obligatorio.', 'CAMBIOS_INVALIDOS')
    if (n.displayName.length > 50) throw new BadRequestError('El nombre del puesto admite hasta 50 caracteres.', 'CAMBIOS_INVALIDOS')
  }
  if (a.description !== undefined) {
    const d = a.description.trim()
    if (d.length > 200) throw new BadRequestError('La descripción del puesto admite hasta 200 caracteres.', 'CAMBIOS_INVALIDOS')
    n.description = d
  }
  if (a.color !== undefined) {
    if (a.color !== null && !/^#[0-9A-Fa-f]{6}$/.test(a.color)) {
      throw new BadRequestError('El color debe ser un código hexadecimal válido, por ejemplo #7C3AED.', 'CAMBIOS_INVALIDOS')
    }
    n.color = a.color
  }
  if (a.showAsSeller !== undefined) n.showAsSeller = a.showAsSeller
  return n
}

/** Lo que de verdad cambia contra lo guardado (`description: ''` = quitarla). */
function cambiosRealesDeApariencia(pedido: CambiosDeApariencia, actual: AparienciaDelPuesto): CambiosDeApariencia {
  const r: CambiosDeApariencia = {}
  if (pedido.displayName !== undefined && pedido.displayName !== actual.displayName) r.displayName = pedido.displayName
  if (pedido.description !== undefined && (pedido.description || null) !== actual.description) r.description = pedido.description
  if (pedido.color !== undefined && pedido.color !== actual.color) r.color = pedido.color
  if (pedido.showAsSeller !== undefined && pedido.showAsSeller !== actual.showAsSeller) r.showAsSeller = pedido.showAsSeller
  return r
}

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
    listaExacta: !!fila && !esDeFabrica(fila),
    /** ¿Hay algo que «Restablecer»? Aparte de `isCustom`: un puesto con la fábrica de antes no está personalizado y sí se restablece. */
    puedeRestablecer: !!fila,
    admiteCambios: escrituraAbierta && role !== StaffRole.SUPERADMIN,
    accesoTotal: efectivos.includes('*:*'),
    /** Los comodines ya abiertos en permisos concretos: con esto el editor pinta las casillas (`*:refund` marca «Reembolsar»). */
    permisosAbiertos: abrirComodines(efectivos),
  }
}

/**
 * La ruta individual del panel: la fila más los campos del editor. Los nombres viejos (`permissions`, `deniedPermissions`,
 * `exactSince`) siguen en la respuesta aunque el SERVIDOR ya no lea esas columnas: nunca se quita un campo a un panel instalado.
 */
export async function getRolePermissionsParaElEditor(venueId: string, role: StaffRole) {
  // Antes que la fila: ver «getAllRolePermissions».
  const abierta = await escrituraAbierta(prisma)
  const fila = await getRolePermissions(venueId, role)
  if (!fila) return fila
  return {
    ...fila,
    permissions: efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS),
    deniedPermissions: [] as string[],
    exactSince: fila.updatedAt, // toda escritura del puesto avanzaba las dos fechas juntas
    ...camposDelEditor(role, fila, abierta),
    version: versionDelPuesto(fila, role),
  }
}

/**
 * Get all role permissions for a venue
 * Returns both custom and default permissions for each role
 */
export async function getAllRolePermissions(venueId: string, opciones: { verApariencia?: boolean } = {}) {
  // Sin `role-config:read` no se enseña la Apariencia (Codex r18 #4): sólo su versión, que no revela nada y que el editor manda
  // de regreso para que un guardado de casillas reciba 409 si otra persona cambió el puesto.
  const verApariencia = opciones.verApariencia !== false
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

  // Si un guardado de un puesto ya está escribiendo, se espera a que termine antes de la foto (Codex r19 #6).
  await esperarEscritoresDePuestos(prisma, venueId)

  // Get custom permissions and staff counts per role in parallel
  // Casillas y Apariencia en UNA foto de la base (Codex r18 #10): sin ella, un guardado que confirma entre las dos lecturas
  // enseñaba la Apariencia nueva con las casillas viejas.
  const [[customPermissions, apariencias], staffCounts] = await Promise.all([
    prisma.$transaction(
      tx =>
        Promise.all([
          tx.venueRolePermission.findMany({
            where: { venueId },
            take: 50, // una fila por puesto: a lo más 9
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
          // D12, rumbo C: la Apariencia viaja en la MISMA lectura que las casillas (una fila por puesto: a lo más 9).
          tx.venueRoleConfig.findMany({ where: { venueId }, select: { role: true, ...SELECT_APARIENCIA }, take: 50 }),
        ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    ),
    prisma.staffVenue.groupBy({
      by: ['role'],
      where: { venueId, active: true },
      _count: { role: true },
    }),
  ])

  // Build a map of role -> count
  const staffCountMap = new Map(staffCounts.map(sc => [sc.role, sc._count.role]))

  // Build response with all roles
  const roles = Object.values(StaffRole)
  return roles.map(role => {
    const custom = customPermissions.find(cp => cp.role === role)

    // Se devuelven los permisos EFECTIVOS con la MISMA función con la que el backend autoriza: lo que se pinta es lo que puede.
    const rawPermissions = efectivosDeFila(role, custom).filter(p => p !== SIN_PERMISOS)

    // Expand wildcards to individual permissions for frontend display
    const expandedPermissions = expandWildcards(rawPermissions)

    return {
      role,
      permissions: expandedPermissions,
      // Campo de compatibilidad: con lista exacta no hay negados, pero el panel ya instalado lo lee.
      deniedPermissions: [] as string[],
      isCustom: !!custom && !esDeFabrica(custom),
      modifiedBy: custom?.modifier || null,
      modifiedAt: custom?.updatedAt || null,
      staffCount: staffCountMap.get(role) || 0,
      // «Permisos como Square» (hz:e255fb63:D3), campos nuevos y opcionales: un panel viejo los ignora.
      ...camposDelEditor(role, custom, admiteCambios),
      /** Lo que el editor manda de regreso para saber si otra persona cambió el puesto mientras lo editaba. */
      version: versionDelPuesto(custom ?? null, role),
      // D12, rumbo C (campos nuevos y opcionales): la Apariencia del puesto y su versión, que el guardado único manda de regreso.
      ...(verApariencia
        ? {
            apariencia: aparienciaDeFila(
              role,
              apariencias.find(a => a.role === role),
              venue.type,
            ),
          }
        : {}),
      versionApariencia: versionDeFila(apariencias.find(a => a.role === role) ?? null),
    }
  })
}

const editorDesactualizado = () =>
  new ConflictError('Recarga la página: los permisos cambiaron desde que la abriste.', 'EDITOR_DESACTUALIZADO')

/** La `version` de la Apariencia: `updatedAt` de su fila, o `'fabrica'` si el puesto no tiene fila. */
const versionDeFila = (fila: { updatedAt: Date } | null) => (fila ? fila.updatedAt.toISOString() : 'fabrica')

const huellasDeFabrica = new Map<StaffRole, string>()
const sha12 = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 12)
/** El catálogo y las dependencias en orden fijo: la huella no cambia por el orden en que se escribieron (Codex r3 #8). */
export const huellaDelCatalogoPara = (permisos: readonly string[], deps: Readonly<Record<string, readonly string[]>>) =>
  sha12([
    [...permisos].sort(),
    Object.keys(deps)
      .sort()
      .map(k => [k, [...deps[k]].sort()]),
  ])
let huellaDelCatalogo: string | undefined
const catalogoCanonico = () => (huellaDelCatalogo ??= huellaDelCatalogoPara(permisosConocidos(), DEPENDENCIAS_DEL_EDITOR))
/**
 * La `version` de las casillas de un puesto SIN fila (hz:a3cf9914:D28, 4c, Codex r2 #10). Lleva la huella del catálogo, de las
 * dependencias y de la fábrica del puesto: el editor recibe el mapa de dependencias al abrir, y una pestaña abierta antes de
 * publicar permisos nuevos daba vueltas con «Apagar las dos» porque `'fabrica'` seguía coincidiendo. Ahora recibe «Recarga la
 * página» (409), como ya pasaba con un puesto con fila. Un panel viejo manda `'fabrica'` y también recibe el 409.
 */
export function versionDeFabrica(role: StaffRole): string {
  let huella = huellasDeFabrica.get(role)
  if (!huella) {
    huella = `fabrica:${sha12([catalogoCanonico(), [...(DEFAULT_PERMISSIONS[role] || [])].sort()])}`
    huellasDeFabrica.set(role, huella)
  }
  return huella
}

/**
 * La `version` que el GET le da al editor. Un puesto CON fila lleva su `updatedAt` y la huella del catálogo (Codex r3 #8): una
 * pestaña abierta antes de publicar permisos o dependencias nuevas recibe el 409 aunque la migración no haya tocado su fila (p. ej.
 * una lista con `*:*`), en vez de guardar con un mapa de dependencias viejo. Con una marca de fábrica (`esDeFabrica`) lo que se ve sale de ella:
 * lleva también su huella.
 */
export const versionDelPuesto = (
  fila: { updatedAt: Date; fabricaConContacto?: boolean; fabricaConCostos?: boolean } | null,
  role: StaffRole,
) => (fila ? `${fila.updatedAt.toISOString()}|${esDeFabrica(fila) ? versionDeFabrica(role) : catalogoCanonico()}` : versionDeFabrica(role))

/** Lo que el puesto no puede GANAR si quien edita no lo tiene: «Todos los permisos», lo de sistema y lo de fuera del catálogo. */
const SENSIBLES = [
  '*:*',
  ...PERMISOS_FUERA_DEL_CATALOGO.filter(p => !(SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION as readonly string[]).includes(p)),
]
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
  /** D12, rumbo C: la Apariencia del puesto en el MISMO guardado (sólo lo que el dueño tocó), con la versión que leyó. */
  apariencia?: CambiosDeApariencia
  versionApariencia?: string
}): Promise<{
  role: StaffRole
  permissions: string[]
  listaExacta: true
  cambio: boolean
  version: string
  apariencia?: AparienciaDelPuesto
  versionApariencia?: string
  cambioApariencia?: boolean
}> {
  // El nombre viejo de la cortesía nunca llega aquí: lo rechaza `exigirEditorDePermisosAlDia` en la ruta (4d-1, opción 3).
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
  // Sin la versión que leyó, la Apariencia pisaría a ciegas lo que otra persona guardó: se pide recargar.
  if (p.apariencia !== undefined && !p.versionApariencia) {
    throw new BadRequestError('Falta la versión de la apariencia que se leyó; recarga la página.', 'CAMBIOS_INVALIDOS')
  }
  const pedidoDeApariencia = p.apariencia !== undefined ? normalizarApariencia(p.apariencia) : undefined

  const r = await prisma.$transaction(async tx => {
    await candadoDelPuesto(tx, venueId, role)
    if (!(await escrituraAbierta(tx))) throw editorDesactualizado()
    const fila = await tx.venueRolePermission.findUnique({
      where: { venueId_role: { venueId, role } },
      select: { ...SELECT_FILA_DE_ROL, updatedAt: true },
    })
    if (versionDelPuesto(fila, role) !== version) throw editorDesactualizado()
    // La Apariencia se lee bajo el MISMO candado y con su propia versión: si otra persona la cambió, 409 y nada se escribe.
    // También sin Apariencia que guardar (Codex r18 #1): si el editor manda la versión que leyó, un cambio ajeno del nombre da 409.
    let filaApariencia: FilaDeApariencia | null = null
    let venueType: string | null | undefined
    if (p.versionApariencia !== undefined) {
      filaApariencia = await tx.venueRoleConfig.findUnique({ where: { venueId_role: { venueId, role } }, select: SELECT_APARIENCIA })
      if (versionDeFila(filaApariencia) !== p.versionApariencia) throw editorDesactualizado()
    }
    if (pedidoDeApariencia) {
      if (!filaApariencia) venueType = (await tx.venue.findUnique({ where: { id: venueId }, select: { type: true } }))?.type
    }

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

    // La Apariencia que de verdad cambia, y el permiso de cambiarla (el mismo que pide `/role-config`), ANTES de escribir nada.
    const aparienciaActual = pedidoDeApariencia ? aparienciaDeFila(role, filaApariencia, venueType) : undefined
    const nuevaApariencia = pedidoDeApariencia && aparienciaActual ? cambiosRealesDeApariencia(pedidoDeApariencia, aparienciaActual) : {}
    const cambiaApariencia = Object.keys(nuevaApariencia).length > 0
    if (cambiaApariencia) {
      const acceso = await getUserAccess(modifiedById, venueId, undefined, undefined, tx)
      if (!accesoConcede(acceso, 'role-config:update')) {
        throw new ForbiddenError('No tienes permiso para cambiar el nombre ni la apariencia de los puestos.')
      }
    }

    const igual = lista.length === new Set(antes).size && lista.every(x => antes.includes(x))
    let versionNueva = version
    if (!igual) {
      const updatedAt = siguienteVersion(fila)
      const escrita = await tx.venueRolePermission.upsert({
        where: { venueId_role: { venueId, role } },
        create: {
          venueId,
          role,
          exactPermissions: lista,
          modifiedBy: modifiedById,
          updatedAt,
        },
        update: { exactPermissions: lista, ...YA_NO_ES_DE_FABRICA, modifiedBy: modifiedById, updatedAt },
        select: { updatedAt: true },
      })
      versionNueva = versionDelPuesto(escrita, role)
    }

    let apariencia = aparienciaActual
    let versionApariencia = pedidoDeApariencia ? versionDeFila(filaApariencia) : undefined
    if (cambiaApariencia && aparienciaActual) {
      const descripcion = nuevaApariencia.description !== undefined ? nuevaApariencia.description || null : undefined
      const escrita = await tx.venueRoleConfig.upsert({
        where: { venueId_role: { venueId, role } },
        create: {
          venueId,
          role,
          displayName: nuevaApariencia.displayName ?? aparienciaActual.displayName,
          description: descripcion ?? null,
          color: nuevaApariencia.color ?? null,
          showAsSeller: nuevaApariencia.showAsSeller ?? true,
          isActive: true,
          sortOrder: DEFAULT_ROLE_SORT_ORDER[role],
          updatedAt: siguienteVersion(filaApariencia),
        },
        update: {
          ...(nuevaApariencia.displayName !== undefined ? { displayName: nuevaApariencia.displayName } : {}),
          ...(descripcion !== undefined ? { description: descripcion } : {}),
          ...(nuevaApariencia.color !== undefined ? { color: nuevaApariencia.color } : {}),
          ...(nuevaApariencia.showAsSeller !== undefined ? { showAsSeller: nuevaApariencia.showAsSeller } : {}),
          updatedAt: siguienteVersion(filaApariencia),
        },
        select: SELECT_APARIENCIA,
      })
      apariencia = aparienciaDeFila(role, escrita, venueType)
      versionApariencia = escrita.updatedAt.toISOString()
    }
    return {
      antes,
      lista,
      cambio: !igual,
      version: versionNueva,
      apariencia,
      versionApariencia,
      cambioApariencia: cambiaApariencia,
      nuevaApariencia,
    }
  })

  if (r.cambioApariencia) {
    logAction({
      staffId: modifiedById,
      venueId,
      action: 'ROLE_CONFIGS_UPDATED',
      entity: 'VenueRoleConfig',
      entityId: venueId,
      data: { role, campos: Object.keys(r.nuevaApariencia) },
    })
  }

  if (r.cambio) {
    logAction({
      staffId: modifiedById,
      venueId,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entity: 'VenueRolePermission',
      data: { role, marcar: cambios.marcar, desmarcar: cambios.desmarcar, antes: r.antes.length, despues: r.lista.length },
    })
  }

  const efectivos = efectivosDeFila(role, { exactPermissions: r.lista })
  return {
    role,
    permissions: expandWildcards(efectivos.filter(x => x !== SIN_PERMISOS)),
    listaExacta: true,
    cambio: r.cambio,
    version: r.version,
    ...(pedidoDeApariencia
      ? { apariencia: r.apariencia, versionApariencia: r.versionApariencia, cambioApariencia: r.cambioApariencia }
      : {}),
  }
}

/**
 * El guardado del panel VIEJO (la lista completa, sin `cambios`). Escribía «agregados y quitados», que ya no existen: contesta lo que
 * corresponde a quien pregunta y, si todo está bien, «Recarga la página». Nunca escribe.
 */
export async function updateRolePermissions(
  venueId: string,
  role: StaffRole,
  modifiedById: string,
  modifierRole: StaffRole,
): Promise<never> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })
  if (!venue) throw new NotFoundError('Venue not found')

  const modifier = await prisma.staff.findUnique({ where: { id: modifiedById }, select: { id: true } })
  if (!modifier) throw new NotFoundError('Modifier staff not found')

  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(
      `${modifierRole} cannot modify permissions for ${role}. ` +
        `You can only modify: ${MODIFIABLE_ROLES_BY_LEVEL[modifierRole].join(', ')}`,
    )
  }

  throw role === StaffRole.SUPERADMIN ? puestoNoEditable() : puestoConListaExacta()
}

/**
 * «Restablecer» (revert to defaults): NO borra la fila, escribe como lista exacta lo que la fábrica del puesto concede HOY. Así la
 * versión avanza y un guardado viejo recibe 409. Pasa por la misma revisión de lo sensible que el guardado del editor.
 * - Sin `version` (panel viejo): 409 `PUESTO_CON_LISTA_EXACTA`.
 * - Con `version` (la del GET): si cambió, 409 `EDITOR_DESACTUALIZADO`.
 */
export async function deleteRolePermissions(
  venueId: string,
  role: StaffRole,
  modifierRole: StaffRole,
  performedBy?: string,
  version?: string,
  /** D12, rumbo C (Codex r18 #1): la versión de la Apariencia que leyó el editor; si otra persona la cambió, 409. */
  versionApariencia?: string,
) {
  // Check hierarchy
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(`${modifierRole} cannot modify permissions for ${role}`)
  }

  // Bajo el candado del puesto, como todo escritor (hz:e255fb63:D3): la marca y la fila que se leen son las que se escriben.
  const escrita = await prisma.$transaction(async tx => {
    await candadoDelPuesto(tx, venueId, role)
    if (version === undefined) throw puestoConListaExacta()
    if (role === StaffRole.SUPERADMIN) throw puestoNoEditable()
    if (!(await escrituraAbierta(tx))) throw editorDesactualizado()
    const fila = await tx.venueRolePermission.findUnique({
      where: { venueId_role: { venueId, role } },
      select: { ...SELECT_FILA_DE_ROL, updatedAt: true },
    })
    if (versionDelPuesto(fila, role) !== version) throw editorDesactualizado()
    if (versionApariencia !== undefined) {
      const filaApariencia = await tx.venueRoleConfig.findUnique({
        where: { venueId_role: { venueId, role } },
        select: { updatedAt: true },
      })
      if (versionDeFila(filaApariencia) !== versionApariencia) throw editorDesactualizado()
    }

    if (!performedBy) throw new ForbiddenError('Falta quién restablece el puesto.')
    const lista = efectivosDeFila(role, null).sort()
    const antes = efectivosDeFila(role, fila).filter(x => x !== SIN_PERMISOS)
    // Ya es su fábrica como lista exacta: nada que escribir ni que auditar (Codex f3-código r1). Contesta éxito con su versión.
    const yaEsLaFabrica = fila !== null && !esDeFabrica(fila) && new Set(antes).size === lista.length && lista.every(x => antes.includes(x))
    if (yaEsLaFabrica) return { lista, version: versionDelPuesto(fila, role), cambio: false }
    await exigirQueQuienEditaTengaLoSensible(tx, performedBy, venueId, antes, lista)
    const updatedAt = siguienteVersion(fila)
    const r = await tx.venueRolePermission.upsert({
      where: { venueId_role: { venueId, role } },
      create: {
        venueId,
        role,
        exactPermissions: lista,
        modifiedBy: performedBy,
        updatedAt,
      },
      update: { exactPermissions: lista, ...YA_NO_ES_DE_FABRICA, modifiedBy: performedBy, updatedAt },
      select: { updatedAt: true },
    })
    return { lista, version: versionDelPuesto(r, role), cambio: true }
  })

  if (escrita.cambio)
    logAction({
      staffId: performedBy ?? null, // quién restableció el rol — sin esto el asiento no tenía autor
      venueId,
      action: 'ROLE_PERMISSIONS_RESET',
      entity: 'VenueRolePermission',
      data: { role, listaExacta: true, despues: escrita.lista.length },
    })

  logger.info(`Reset ${role} permissions to defaults for venue ${venueId}`, { venueId, role, cambio: escrita.cambio })

  return {
    role,
    permissions: expandWildcards(escrita.lista),
    isCustom: true,
    listaExacta: true as const,
    version: escrita.version,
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
