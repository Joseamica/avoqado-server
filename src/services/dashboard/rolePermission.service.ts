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
  conNombresNuevosAlGuardar,
  type CambiosDeCasillas,
  type FilaDeRol,
} from '../../lib/permisosDelRol'
import { listaDeMigracion } from '../../lib/migracionListaExacta'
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
    listaExacta: esListaExacta(fila),
    admiteCambios: escrituraAbierta && role !== StaffRole.SUPERADMIN,
    accesoTotal: efectivos.includes('*:*'),
    /** Los comodines ya abiertos en permisos concretos: con esto el editor pinta las casillas (`*:refund` marca «Reembolsar»). */
    permisosAbiertos: abrirComodines(efectivos),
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
  return {
    ...fila,
    ...(campos.listaExacta ? { permissions: efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS) } : {}),
    ...campos,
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
 * una lista con `*:*`), en vez de guardar con un mapa de dependencias viejo.
 */
export const versionDelPuesto = (fila: { updatedAt: Date } | null, role: StaffRole) =>
  fila ? `${fila.updatedAt.toISOString()}|${catalogoCanonico()}` : versionDeFabrica(role)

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
  const { venueId, role, version, modifiedById, modifierRole } = p
  // Una pestaña de antes de 4d marca o desmarca la cortesía con su nombre viejo: cuenta como la casilla que concede (Codex 4d código r2).
  const cambios: CambiosDeCasillas = {
    ...p.cambios,
    marcar: conNombresNuevosAlGuardar(p.cambios.marcar),
    desmarcar: p.cambios.desmarcar,
  }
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

  const efectivos = efectivosDeFila(role, { permissions: [], deniedPermissions: [], exactPermissions: r.lista, exactSince: new Date() })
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
    const abierta = await escrituraAbierta(tx)
    if (abierta && version === undefined) throw puestoConListaExacta()
    if (abierta && role === StaffRole.SUPERADMIN) {
      throw puestoNoEditable()
    }
    const fila = await tx.venueRolePermission.findUnique({
      where: { venueId_role: { venueId, role } },
      select: { ...SELECT_FILA_DE_ROL, updatedAt: true },
    })
    if (version !== undefined && versionDelPuesto(fila, role) !== version) throw editorDesactualizado()
    if (versionApariencia !== undefined) {
      const filaApariencia = await tx.venueRoleConfig.findUnique({
        where: { venueId_role: { venueId, role } },
        select: { updatedAt: true },
      })
      if (versionDeFila(filaApariencia) !== versionApariencia) throw editorDesactualizado()
    }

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
    if (yaEsLaFabrica) return { lista, version: versionDelPuesto(fila, role), cambio: false }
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
    return { lista, version: versionDelPuesto(r, role), cambio: true }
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
