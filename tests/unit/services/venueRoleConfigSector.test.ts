/**
 * Los nombres de rol que sirve el endpoint de configuracion deben salir del GIRO del negocio
 * cuando el venue no ha personalizado nada.
 *
 * 🔴 El bug que originó estas pruebas (visto capturando la guía de equipo, 27-ago-2026):
 * `getVenueRoleConfigs` leía el venue con `select: { id: true }` y rellenaba los roles no
 * configurados con `DEFAULT_ROLE_DISPLAY_NAMES`, una lista fija de restaurante. Una ESTÉTICA
 * veía a su especialista como «Mesero» y una TIENDA también.
 *
 * 🔴 Y lo peor: como el servidor devuelve SIEMPRE una fila por rol, el dashboard las trata
 * como «override del venue» y ganan sobre cualquier default que el front intente aplicar.
 * El escalón «default del giro» era inalcanzable — arreglarlo en el dashboard no bastaba.
 *
 * `SECTOR_ROLE_DEFAULTS` ya existía en `utils/roleDisplay.ts`; sólo nadie lo conectaba aquí.
 */
import { StaffRole } from '@prisma/client'

import {
  getRoleDisplayName,
  getRoleDisplayNamesForVenues,
  getVenueRoleConfigs,
} from '@/services/dashboard/venueRoleConfig.dashboard.service'
import prisma from '@/utils/prismaClient'
import { SECTOR_ROLE_DEFAULTS } from '@/utils/roleDisplay'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn(), findMany: jest.fn() },
    venueRoleConfig: { findMany: jest.fn() },
  },
}))

const venueMock = prisma.venue.findUnique as jest.Mock
const cfgMock = prisma.venueRoleConfig.findMany as jest.Mock

function conGiro(type: string | null) {
  venueMock.mockResolvedValue({ id: 'v1', type })
  cfgMock.mockResolvedValue([])
}
const nombre = (cfgs: Array<{ role: string; displayName: string }>, role: StaffRole) => cfgs.find(c => c.role === role)!.displayName

beforeEach(() => jest.clearAllMocks())

describe('los nombres de rol siguen el giro del negocio', () => {
  it('una estética NO llama «Mesero» a su gente', async () => {
    conGiro('SALON')
    const cfgs = await getVenueRoleConfigs('v1')
    expect(nombre(cfgs, StaffRole.WAITER)).toBe('Especialista')
  })

  it('una tienda dice «Vendedor»', async () => {
    conGiro('RETAIL_STORE')
    expect(nombre(await getVenueRoleConfigs('v1'), StaffRole.WAITER)).toBe('Vendedor')
  })

  it('un restaurante sigue igual — este cambio no le toca nada', async () => {
    conGiro('RESTAURANT')
    const cfgs = await getVenueRoleConfigs('v1')
    expect(nombre(cfgs, StaffRole.WAITER)).toBe('Mesero')
    expect(nombre(cfgs, StaffRole.KITCHEN)).toBe('Cocina')
  })

  it('🔴 los 3 tipos que existen en VenueType y NO en BusinessType no revientan', async () => {
    // TELECOMUNICACIONES, HOTEL_RESTAURANT y FITNESS_STUDIO sólo existen en VenueType:
    // pasárselos a getBusinessCategory() sin cuidado tira la consulta entera.
    for (const t of ['TELECOMUNICACIONES', 'HOTEL_RESTAURANT', 'FITNESS_STUDIO']) {
      conGiro(t)
      const cfgs = await getVenueRoleConfigs('v1')
      expect(cfgs).toHaveLength(Object.values(StaffRole).length)
      expect(nombre(cfgs, StaffRole.WAITER)).toBeTruthy()
    }
  })

  it('un gimnasio es SERVICIOS, no comida', async () => {
    conGiro('FITNESS_STUDIO')
    expect(nombre(await getVenueRoleConfigs('v1'), StaffRole.WAITER)).toBe('Especialista')
  })

  it('sin giro no revienta: cae al default de siempre', async () => {
    conGiro(null)
    expect(nombre(await getVenueRoleConfigs('v1'), StaffRole.WAITER)).toBe('Mesero')
  })

  it('lo que el venue personalizó SIGUE ganando sobre el giro', async () => {
    venueMock.mockResolvedValue({ id: 'v1', type: 'SALON' })
    cfgMock.mockResolvedValue([
      { role: StaffRole.WAITER, displayName: 'Estilista', description: null, icon: null, color: null, isActive: true, sortOrder: 5 },
    ])
    expect(nombre(await getVenueRoleConfigs('v1'), StaffRole.WAITER)).toBe('Estilista')
  })

  it('hz:2d212ea6:D6 · en ningún giro dos puestos se llaman igual: al invitar no se sabía cuál cobra', () => {
    for (const [giro, idiomas] of Object.entries(SECTOR_ROLE_DEFAULTS)) {
      for (const [idioma, nombres] of Object.entries(idiomas)) {
        const lista = Object.values(nombres)
        expect({ giro, idioma, repetidos: lista.filter((n, i) => lista.indexOf(n) !== i) }).toEqual({ giro, idioma, repetidos: [] })
      }
    }
  })

  it.each(['SALON', 'FITNESS_STUDIO', 'HOTEL'])('%s: quien cobra es «Recepción y caja»; quien sólo agenda, «Recepcionista»', async giro => {
    conGiro(giro)
    const cfgs = await getVenueRoleConfigs('v1')
    expect(nombre(cfgs, StaffRole.CASHIER)).toBe('Recepción y caja')
    expect(nombre(cfgs, StaffRole.HOST)).toBe('Recepcionista')
  })

  it('los roles administrativos NO cambian con el giro', async () => {
    conGiro('SALON')
    const cfgs = await getVenueRoleConfigs('v1')
    expect(nombre(cfgs, StaffRole.OWNER)).toBe('Propietario')
    expect(nombre(cfgs, StaffRole.MANAGER)).toBe('Gerente')
  })
})

/**
 * hz:99e19f75:D11 — el correo y la página de la invitación, y la sesión del panel, la TPV y el POS, resolvían el nombre por otro camino
 * que no miraba el giro: el panel decía «Recepcionista» y a la persona le llegaba «Cajero».
 */
describe('el nombre de UN puesto (invitación, sesión) es el mismo que enseña el panel', () => {
  const venuesMock = prisma.venue.findMany as jest.Mock

  it('🔴 sin nombre propio, sale el de su giro, y cada sucursal con el suyo', async () => {
    venuesMock.mockResolvedValue([
      { id: 'estudio', type: 'FITNESS' },
      { id: 'cine', type: 'CINEMA' },
      { id: 'fonda', type: 'RESTAURANT' },
    ])
    cfgMock.mockResolvedValue([])
    const nombres = await getRoleDisplayNamesForVenues(['estudio', 'cine', 'fonda'].map(venueId => ({ venueId, role: StaffRole.CASHIER })))
    expect(Object.fromEntries(nombres)).toEqual({
      'estudio:CASHIER': 'Recepción y caja',
      'cine:CASHIER': 'Taquillero',
      'fonda:CASHIER': 'Cajero',
    })
  })

  it('quien le puso su propio nombre al puesto lo conserva', async () => {
    venuesMock.mockResolvedValue([{ id: 'estudio', type: 'FITNESS' }])
    cfgMock.mockResolvedValue([{ venueId: 'estudio', role: StaffRole.CASHIER, displayName: 'Front desk' }])
    expect(await getRoleDisplayName('estudio', StaffRole.CASHIER)).toBe('Front desk')
  })

  it.each(['SALON', 'RETAIL_STORE', 'HOTEL', 'RESTAURANT', 'FITNESS_STUDIO', 'TELECOMUNICACIONES'])(
    '%s: todos los puestos se llaman igual que en «Roles y permisos»',
    async type => {
      conGiro(type)
      venuesMock.mockResolvedValue([{ id: 'v1', type }])
      for (const c of await getVenueRoleConfigs('v1')) expect(await getRoleDisplayName('v1', c.role as StaffRole)).toBe(c.displayName)
    },
  )
})
