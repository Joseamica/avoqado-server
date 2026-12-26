import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE } from '@/lib/permissions'
import { accesoPorFuncion, filtrarPorMarcaBlanca } from '@/services/access/marcaBlanca'

/**
 * hz:125405d5:D1, auditoría r2 #1: en marca blanca, apagar el menú le quitaba al puesto ver, crear, borrar e importar, pero no EDITAR
 * (faltaba en el mapa). Importa más desde que la IA conectada pide `menu:update` para cambiar un precio.
 */
const MENU = INDIVIDUAL_PERMISSIONS_BY_RESOURCE.menu
const conFunciones = (...funciones: Array<{ code: string; access?: unknown }>) =>
  filtrarPorMarcaBlanca(
    [...MENU],
    StaffRole.MANAGER,
    accesoPorFuncion({ config: { enabledFeatures: funciones.map(f => ({ source: 'core', ...f })) } }, StaffRole.MANAGER),
  )

describe('marca blanca: TODOS los permisos del menú siguen a AVOQADO_MENU', () => {
  it('sin la función, el gerente no conserva ninguno', () => expect(conFunciones()).toEqual([]))
  it('con la función sólo para el dueño, tampoco', () =>
    expect(conFunciones({ code: 'AVOQADO_MENU', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } })).toEqual([]))
  it('con la función encendida los conserva todos', () => expect(conFunciones({ code: 'AVOQADO_MENU' })).toEqual([...MENU]))
})
