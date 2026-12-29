/**
 * Renovar la sesión NO puede mudarla de local.
 *
 * El bug: `refreshAccessToken` tomaba siempre `staff.venues[0]`. Nadie tenía que
 * tocar nada — bastaba con dejar la app abierta hasta que expirara el access
 * token, y a partir de ahí el token decía un local y la app operaba en otro.
 *
 * Casi todo seguía "funcionando" porque el server lee el venue de la URL, así
 * que el desajuste era invisible. Menos en `sync/intents`, la única ruta que
 * compara la URL contra el token: respondía 403 en bucle, y los cobros hechos
 * sin red se quedaban atorados en el outbox sin subir NUNCA. Medido en un
 * dispositivo real: 23 rechazos seguidos en una sola sesión.
 */
import prisma from '../../../../src/utils/prismaClient'
import * as jwtService from '../../../../src/jwt.service'
import { refreshAccessToken } from '../../../../src/services/mobile/auth.mobile.service'

const prismaMock = prisma as any

const venue = (id: string) => ({
  venueId: id,
  role: 'WAITER',
  venue: { id, status: 'ACTIVE', organizationId: 'org_1', timezone: 'America/Mexico_City' },
})

// El staff trabaja en tres locales. El PRIMERO es el que el bug imponía siempre.
const STAFF = {
  id: 'staff_1',
  email: 'mesero@local.com',
  active: true,
  venues: [venue('venue_primero'), venue('venue_donde_trabaja'), venue('venue_tercero')],
}

/** El venueId que quedó sellado en el access token que se acaba de emitir. */
function venueDelTokenEmitido(): string {
  const call = (jwtService.generateAccessToken as jest.Mock).mock.calls.at(-1)!
  return call[2] as string
}

beforeEach(() => {
  jest.restoreAllMocks()
  prismaMock.staff.findUnique.mockReset()
  prismaMock.staff.findUnique.mockResolvedValue(STAFF)
  jest.spyOn(jwtService, 'generateAccessToken').mockReturnValue('access-nuevo')
  jest.spyOn(jwtService, 'generateRefreshToken').mockReturnValue('refresh-nuevo')
})

describe('refreshAccessToken — el venue de la sesión', () => {
  it('conserva el venue que traía el refresh token', () => {
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
      sub: STAFF.id,
      tokenId: 't1',
      venueId: 'venue_donde_trabaja',
    } as any)

    return refreshAccessToken('cualquier-refresh').then(() => {
      expect(venueDelTokenEmitido()).toBe('venue_donde_trabaja')
    })
  })

  it('sella el venue en el NUEVO refresh token, para que no se pierda al siguiente ciclo', async () => {
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
      sub: STAFF.id,
      tokenId: 't1',
      venueId: 'venue_donde_trabaja',
    } as any)

    await refreshAccessToken('cualquier-refresh')

    // Sin esto el venue se conserva UNA vez y se pierde en la renovación siguiente.
    const call = (jwtService.generateRefreshToken as jest.Mock).mock.calls.at(-1)!
    expect(call[3]).toBe('venue_donde_trabaja')
  })

  it('honra el venue que pide el cliente al CAMBIAR de local', async () => {
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
      sub: STAFF.id,
      tokenId: 't1',
      venueId: 'venue_donde_trabaja',
    } as any)

    await refreshAccessToken('cualquier-refresh', 'venue_tercero')

    expect(venueDelTokenEmitido()).toBe('venue_tercero')
  })

  it('rechaza el cambio a un local donde el staff NO trabaja', async () => {
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
      sub: STAFF.id,
      tokenId: 't1',
      venueId: 'venue_donde_trabaja',
    } as any)

    await expect(refreshAccessToken('cualquier-refresh', 'venue_de_otra_empresa')).rejects.toThrow(/acceso/i)
  })

  it('cae al primer venue sólo con tokens viejos, que no lo traen', async () => {
    // Compatibilidad: los refresh tokens emitidos antes de este cambio no llevan
    // venueId. Deben seguir funcionando, no reventar.
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({ sub: STAFF.id, tokenId: 't1' } as any)

    await refreshAccessToken('refresh-viejo')

    expect(venueDelTokenEmitido()).toBe('venue_primero')
  })

  it('a quien echaron de ese local se le cierra la sesión: al volver a entrar cae en el suyo (hz:4c6cc82a:D19)', async () => {
    // Antes degradaba al primero «para no dejarlo sin entrar»: la caja seguía pintando el local viejo con la llave de otro.
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
      sub: STAFF.id,
      tokenId: 't1',
      venueId: 'venue_del_que_lo_sacaron',
    } as any)

    await expect(refreshAccessToken('cualquier-refresh')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_NOT_OPERATIONAL' })
    expect(jwtService.generateAccessToken).not.toHaveBeenCalled()
  })
})

// hz:ddfcd1d0:D5 · CEDIS fase 0 (S12): la renovación dice, de CADA sucursal de la persona, si es almacén y si vende. El POS lo
// guarda por id en las tres renovaciones (al arrancar, la automática y la de la huella): así una sesión guardada de antes
// (sin el dato) lo aprende sola, y «Cambiar sucursal» sin red ya lo tiene para todas.
describe('refreshAccessToken — las marcas de venta de todas sus sucursales', () => {
  it('🔴 devuelve marcasDeSucursal con id, operationalRole y salesEnabled de cada sucursal', async () => {
    const almacen = venue('venue_tercero')
    prismaMock.staff.findUnique.mockResolvedValue({
      ...STAFF,
      venues: [
        { ...venue('venue_primero'), venue: { ...venue('venue_primero').venue, operationalRole: 'STORE', salesEnabled: true } },
        { ...almacen, venue: { ...almacen.venue, operationalRole: 'CEDIS', salesEnabled: false } },
      ],
    })
    jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({ sub: STAFF.id, tokenId: 't1', venueId: 'venue_primero' } as any)

    const r = await refreshAccessToken('cualquier-refresh')

    expect(r.marcasDeSucursal).toEqual([
      { venueId: 'venue_primero', operationalRole: 'STORE', salesEnabled: true },
      { venueId: 'venue_tercero', operationalRole: 'CEDIS', salesEnabled: false },
    ])
    const consulta = prismaMock.staff.findUnique.mock.calls.at(-1)[0]
    expect(consulta.select.venues.include.venue.select).toMatchObject({ operationalRole: true, salesEnabled: true })
  })
})
