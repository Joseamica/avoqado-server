/**
 * Máquina de efectivo (fase 1a, R5#10 y R4-4): `cash-machine:configure` (habilitar la PC que le habla a la máquina) y
 * `cash-machine:resolve` (resolver un cobro de la máquina en duda). Gerencia de fábrica; el negocio los da o los quita por rol.
 */
import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const CONFIGURAR = 'cash-machine:configure'
const RESOLVER = 'cash-machine:resolve'

describe('permisos de la máquina de efectivo', () => {
  it.each(['MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN'])('%s configura y resuelve de fábrica', role => {
    expect(fabricaConcede(role as StaffRole, CONFIGURAR)).toBe(true)
    expect(fabricaConcede(role as StaffRole, RESOLVER)).toBe(true)
  })

  it.each(['CASHIER', 'WAITER', 'HOST', 'KITCHEN', 'VIEWER'])('%s no configura ni resuelve de fábrica', role => {
    expect(fabricaConcede(role as StaffRole, CONFIGURAR)).toBe(false)
    expect(fabricaConcede(role as StaffRole, RESOLVER)).toBe(false)
  })

  it('un negocio se los puede dar al cajero, y quitárselos al gerente', () => {
    expect(filaConcede('CASHIER' as StaffRole, listaExacta('CASHIER' as StaffRole, [CONFIGURAR]), CONFIGURAR)).toBe(true)
    expect(filaConcede('MANAGER' as StaffRole, listaExacta('MANAGER' as StaffRole, [], [CONFIGURAR]), CONFIGURAR)).toBe(false)
  })

  it('están en el catálogo del editor de roles («Máquina de efectivo»)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['cash-machine']).toEqual([CONFIGURAR, RESOLVER])
  })
})
