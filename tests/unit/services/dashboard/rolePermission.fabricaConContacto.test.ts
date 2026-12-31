/**
 * El puesto que nadie personalizó y que conserva «Ver teléfono y correo del cliente» (hz:e255fb63:D1, etapa A): la fila con
 * `fabricaConContacto` en `true` es otra lista de FÁBRICA, no la lista de nadie. Ninguna fila la trae hasta la etapa C.
 */
const getUserAccess = jest.fn()
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))

import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { PERMISO_ENTRAR_AL_PANEL } from '@/lib/permisosSinPrender'
import { CON_CONTACTO, CON_COSTOS, PERMISOS_SIN_PRENDER } from '@/lib/permissions'
import { losQueLoNecesitan } from '@/lib/dependenciasDelEditor'
import { DEFAULT_PERMISSIONS, getAllIndividualPermissions, permisosDeFabrica } from '@/lib/permissions'
import { efectivosDeFila, filaConcede, listaTrasCambios, permisosConocidos, SELECT_FILA_DE_ROL, type FilaDeRol } from '@/lib/permisosDelRol'
import {
  deleteRolePermissions,
  getAllRolePermissions,
  getRolePermissionsParaElEditor,
  guardarCambiosDelPuesto,
  versionDeFabrica,
  versionDelPuesto,
} from '@/services/dashboard/rolePermission.service'
import { update as guardarConjunto } from '@/services/dashboard/permissionSet.service'

const VENUE_ID = 'venue-1'
const { WAITER, CASHIER, OWNER, ADMIN } = StaffRole
type Fila = FilaDeRol & { updatedAt: Date }
/** Como la escribirá la etapa C: con una lista que el SERVIDOR anterior sabe leer, y que éste no lee mientras la marca esté. */
const deFabrica = (): Fila => ({ exactPermissions: ['menu:read'], fabricaConContacto: true, updatedAt: new Date('2026-12-29T10:00:00Z') })
let fila: Fila

beforeEach(() => {
  fila = deFabrica()
  prismaMock.platformSettings.findUnique.mockResolvedValue({ listasExactasDesde: new Date('2026-12-04') })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID, type: 'BOUTIQUE' } as any)
  prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
  prismaMock.venueRoleConfig.findMany.mockResolvedValue([] as any)
  prismaMock.venueRoleConfig.findUnique.mockResolvedValue(null as any)
  prismaMock.venueRolePermission.findUnique.mockImplementation(async () => fila as any)
  prismaMock.venueRolePermission.findMany.mockImplementation(async () => [{ role: WAITER, ...fila }] as any)
  prismaMock.venueRolePermission.upsert.mockImplementation(async (args: any) => {
    fila = { ...fila, ...args.update }
    return { updatedAt: fila.updatedAt } as any
  })
  getUserAccess.mockResolvedValue({ role: OWNER, corePermissions: permisosDeFabrica(OWNER) })
})

const restablecer = () => deleteRolePermissions(VENUE_ID, WAITER, OWNER, 'quien-edita', versionDelPuesto(fila, WAITER))
const guardar = (cambios: { marcar: string[]; desmarcar: string[] }, extra = {}) =>
  guardarCambiosDelPuesto({
    venueId: VENUE_ID,
    role: WAITER,
    cambios,
    version: versionDelPuesto(fila, WAITER),
    modifiedById: 'quien-edita',
    modifierRole: OWNER,
    ...extra,
  })

describe('el permiso en la etapa A: ni conocido, ni casilla, ni de fábrica', () => {
  it.each(PERMISOS_SIN_PRENDER)('%s no sale en el editor ni en la lista de ningún puesto', permiso => {
    expect(getAllIndividualPermissions()).not.toContain(permiso)
    expect(Object.values(DEFAULT_PERMISSIONS).flat()).not.toContain(permiso)
  })

  it('un conjunto que ya lo trae (regreso de la etapa C a la A) se puede guardar', async () => {
    const lista = ['customers:read', PERMISO_VER_CONTACTO]
    const conjunto = { id: 'ps-1', venueId: VENUE_ID, name: 'Barra', permissions: lista }
    prismaMock.permissionSet.findFirst.mockResolvedValue(conjunto as any)
    prismaMock.permissionSet.update.mockImplementation(async (a: any) => ({ ...conjunto, ...a.data }) as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([] as any)
    const r = await guardarConjunto(VENUE_ID, 'ps-1', { permissions: [...lista, 'menu:read'], basePermissions: lista }, ADMIN)
    expect(r.permissions).toEqual(expect.arrayContaining([PERMISO_VER_CONTACTO, 'menu:read']))
  })

  it('🔴 un GERENTE cambia otra casilla de un conjunto que ya lo trae; ponérselo a uno que no lo traía, no (Codex código r2 #3)', async () => {
    const conjunto = (permissions: string[]) => ({ id: 'ps-1', venueId: VENUE_ID, name: 'Barra', permissions })
    prismaMock.permissionSet.update.mockImplementation(async (a: any) => ({ ...conjunto([]), ...a.data }) as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([] as any)
    const guardarDesde = (lista: string[], nueva: string[]) => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(conjunto(lista) as any)
      return guardarConjunto(VENUE_ID, 'ps-1', { permissions: nueva, basePermissions: lista }, StaffRole.MANAGER)
    }
    for (const permiso of PERMISOS_SIN_PRENDER) {
      const conEl = ['customers:read', permiso]
      expect((await guardarDesde(conEl, [...conEl, 'menu:read'])).permissions).toContain(permiso)
      await expect(guardarDesde(['customers:read'], conEl)).rejects.toMatchObject({ code: 'TECHO_DE_PERMISOS' })
    }
  })
})

describe('la fila `fabricaConContacto`', () => {
  it('concede la fábrica de HOY más el permiso; no lee la lista guardada', () => {
    expect(SELECT_FILA_DE_ROL).toMatchObject({ fabricaConContacto: true })
    for (const role of [WAITER, CASHIER, StaffRole.KITCHEN]) {
      expect(efectivosDeFila(role, deFabrica())).toEqual([...permisosDeFabrica(role), ...CON_CONTACTO])
      expect(filaConcede(role, deFabrica(), PERMISO_VER_CONTACTO)).toBe(true)
      expect(filaConcede(role, null, PERMISO_VER_CONTACTO)).toBe(false)
    }
  })

  it('la versión lleva la huella de la fábrica: una pestaña de antes de un cambio de fábrica recibe 409', () => {
    const huella = versionDeFabrica(WAITER)
    expect(versionDelPuesto(fila, WAITER)).toBe(`${fila.updatedAt.toISOString()}|${huella}`)
    expect(versionDelPuesto({ ...fila, fabricaConContacto: false }, WAITER)).not.toContain(huella)
  })

  it('el editor: ni personalizado ni lista exacta, pero sí se puede restablecer', async () => {
    const lista = await getAllRolePermissions(VENUE_ID)
    const de = (role: StaffRole) => lista.find(p => p.role === role)!
    expect(de(WAITER)).toMatchObject({ isCustom: false, listaExacta: false, puedeRestablecer: true, admiteCambios: true })
    expect(de(WAITER).permisosAbiertos).toContain(PERMISO_VER_CONTACTO)
    expect(de(CASHIER)).toMatchObject({ isCustom: false, listaExacta: false, puedeRestablecer: false })
    expect(await getRolePermissionsParaElEditor(VENUE_ID, WAITER)).toMatchObject({ listaExacta: false, puedeRestablecer: true })
    fila.fabricaConContacto = false
    expect((await getAllRolePermissions(VENUE_ID)).find(p => p.role === WAITER)).toMatchObject({
      isCustom: true,
      listaExacta: true,
      puedeRestablecer: true,
    })
  })

  it('guardar una casilla deja la lista EXACTA de lo que se veía y apaga la marca', async () => {
    const seVeia = efectivosDeFila(WAITER, fila)
    const suelta = seVeia.find(p => !p.includes('*') && p !== PERMISO_VER_CONTACTO && losQueLoNecesitan(p).length === 0)!
    await guardar({ marcar: [], desmarcar: [suelta] })
    expect(fila.fabricaConContacto).toBe(false)
    expect(fila.exactPermissions).toEqual(seVeia.filter(p => p !== suelta).sort())
    expect(fila.exactPermissions).toContain(PERMISO_VER_CONTACTO)
  })

  it('cambiar sólo la Apariencia no la toca', async () => {
    prismaMock.venueRoleConfig.upsert.mockImplementation(
      async (a: any) => ({ description: null, color: null, showAsSeller: true, ...a.create }) as any,
    )
    const r = await guardar({ marcar: [], desmarcar: [] }, { apariencia: { displayName: 'Vendedor' }, versionApariencia: 'fabrica' })
    expect(r).toMatchObject({ cambio: false, cambioApariencia: true })
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    expect(fila.fabricaConContacto).toBe(true)
  })

  it('«Restablecer» escribe la fábrica nueva y apaga la marca, aunque las dos listas fueran iguales', async () => {
    await restablecer()
    expect(fila).toMatchObject({ fabricaConContacto: false, exactPermissions: [...permisosDeFabrica(WAITER)].sort() })
    // Un puesto al que la fábrica nueva también se lo da (GERENTE en la etapa C): misma lista, y la marca se apaga igual.
    fila = { ...deFabrica(), exactPermissions: [] }
    prismaMock.venueRolePermission.upsert.mockClear()
    DEFAULT_PERMISSIONS[WAITER].push(PERMISO_VER_CONTACTO)
    try {
      await restablecer()
    } finally {
      DEFAULT_PERMISSIONS[WAITER].pop()
    }
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
    expect(fila.fabricaConContacto).toBe(false)
  })
})

it('🔴 apagada no es un permiso conocido: abrir `customers:*` no lo guarda y el editor abierto antes de publicar sigue valiendo; el que ya venía se queda', () => {
  expect(permisosConocidos()).not.toContain(PERMISO_VER_CONTACTO)
  const sinEliminar = listaTrasCambios(['customers:*'], { marcar: [], desmarcar: ['customers:delete'] })
  expect(sinEliminar).toEqual({ lista: expect.not.arrayContaining([PERMISO_VER_CONTACTO]) })
  // De regreso de la etapa C: lo que ya estaba por su nombre no se pierde al cambiar otra casilla.
  const deC = listaTrasCambios(['customers:read', 'menu:read', PERMISO_VER_CONTACTO], { marcar: [], desmarcar: ['menu:read'] })
  expect(deC).toEqual({ lista: ['customers:read', PERMISO_VER_CONTACTO] })
})

it('la lista de permissions.ts son esos dos y el de costos, cada uno con su marca', () => {
  expect(CON_CONTACTO).toEqual([PERMISO_VER_CONTACTO, PERMISO_ENTRAR_AL_PANEL])
  expect(PERMISOS_SIN_PRENDER).toEqual([...CON_CONTACTO, ...CON_COSTOS, 'sales:view-today'])
})
