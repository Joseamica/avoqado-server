/**
 * El puesto que nadie personalizó y que conserva «Ver teléfono y correo del cliente» (hz:e255fb63:D1): la fila con
 * `fabricaConContacto` en `true` es otra lista de FÁBRICA, no la lista de nadie. La escribe la migración que prende las dos casillas.
 */
const getUserAccess = jest.fn()
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))

import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { PERMISO_ENTRAR_AL_PANEL } from '@/lib/panelDelNegocio'
import { CON_CONTACTO, CON_COSTOS, PERMISOS_SIN_PRENDER } from '@/lib/permissions'
import { losQueLoNecesitan } from '@/lib/dependenciasDelEditor'
import { DEFAULT_PERMISSIONS, getAllIndividualPermissions, permisosDeFabrica } from '@/lib/permissions'
import { efectivosDeFila, filaConcede, listaTrasCambios, SELECT_FILA_DE_ROL, type FilaDeRol } from '@/lib/permisosDelRol'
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
const { WAITER, CASHIER, OWNER } = StaffRole
type Fila = FilaDeRol & { updatedAt: Date }
/** Como la escribe la migración: con una lista que el SERVIDOR anterior sabe leer, y que éste no lee mientras la marca esté. */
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

describe('las dos casillas prendidas', () => {
  it('de fábrica: gerente, recepción y lector; mesero, cajera y cocina no; dueño y administrador, siempre', () => {
    for (const permiso of CON_CONTACTO) {
      const conEl = Object.values(StaffRole).filter(r => filaConcede(r, null, permiso))
      expect([permiso, [...conEl].sort()]).toEqual([permiso, ['ADMIN', 'HOST', 'MANAGER', 'OWNER', 'SUPERADMIN', 'VIEWER']])
      expect(getAllIndividualPermissions()).toContain(permiso)
    }
  })

  it('un GERENTE puede darlas en un conjunto: él las tiene', async () => {
    const conjunto = { id: 'ps-1', venueId: VENUE_ID, name: 'Barra', permissions: ['customers:read'] }
    prismaMock.permissionSet.findFirst.mockResolvedValue(conjunto as any)
    prismaMock.permissionSet.update.mockImplementation(async (a: any) => ({ ...conjunto, ...a.data }) as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([] as any)
    const nueva = ['customers:read', ...CON_CONTACTO]
    const r = await guardarConjunto(VENUE_ID, 'ps-1', { permissions: nueva, basePermissions: conjunto.permissions }, StaffRole.MANAGER)
    expect(r.permissions).toEqual(expect.arrayContaining([...CON_CONTACTO]))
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

it('abrir `customers:*` para quitar una casilla conserva «Ver teléfono y correo»', () => {
  const sinEliminar = listaTrasCambios(['customers:*'], { marcar: [], desmarcar: ['customers:delete'] })
  expect(sinEliminar).toEqual({ lista: expect.arrayContaining([PERMISO_VER_CONTACTO]) })
})

it('cada marca tiene su lista, y sólo falta prender costos', () => {
  expect(CON_CONTACTO).toEqual([PERMISO_VER_CONTACTO, PERMISO_ENTRAR_AL_PANEL])
  expect(PERMISOS_SIN_PRENDER).toEqual([...CON_COSTOS])
})
