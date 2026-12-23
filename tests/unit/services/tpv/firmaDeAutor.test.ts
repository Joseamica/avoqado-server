/**
 * hz:14c40593:D7: abrir la caja sin red y salir. La sube la sesión de quien está adentro, con la firma de quien la abrió: el permiso se le
 * mide a esa persona, y sólo si la apertura dice que la abrió ella.
 */
import type { Request } from 'express'
import prisma from '@/utils/prismaClient'
import { staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { firmarAutorTpv } from '@/security'
import { abrioLaCajaQuienPuede } from '@/services/tpv/firmaDeAutor.service'
import { _limpiarCacheDeCambiosDeContrasena } from '@/utils/passwordChangeGuard'

jest.mock('@/services/auth/session.service')
jest.mock('@/services/auth/sessionCache')
jest.mock('@/middlewares/checkPermission.middleware', () => ({ staffHasPermissionInVenue: jest.fn() }))

const VENUE = 'venue-1'
const SERIAL = 'AVQD-PRUEBA-1'
const firma = (staffId = 'mesero') => firmarAutorTpv({ staffId, venueId: VENUE, terminalSerialNumber: SERIAL })
const apertura = (body: Record<string, unknown>, terminalSerialNumber: string | undefined = SERIAL) =>
  abrioLaCajaQuienPuede(
    {
      body: { operationId: 'c000000000000000000000001', staffId: 'mesero', isOfflineReplay: true, ...body },
      authContext: { userId: 'cocina', venueId: VENUE, terminalSerialNumber },
    } as unknown as Request,
    VENUE,
  )

beforeEach(() => {
  jest.clearAllMocks()
  _limpiarCacheDeCambiosDeContrasena()
  ;(prisma.staff.findUnique as jest.Mock).mockResolvedValue({ lastPasswordReset: null, sessionsRevokedAt: null })
  ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(true)
})

it('la abrió el MESERO, que puede abrir caja → vale, y se le pregunta a ÉL', async () => {
  expect(await apertura({ firmaDeAutor: firma() })).toBe(true)
  expect(staffHasPermissionInVenue).toHaveBeenCalledWith({ staffId: 'mesero', venueId: VENUE, permission: 'tpv-shifts:create' })
})

it('el MESERO ya no puede abrir caja → no vale', async () => {
  ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
  expect(await apertura({ firmaDeAutor: firma() })).toBe(false)
})

it.each([
  ['sin firma (app anterior)', {}],
  ['la firma es de otra persona que la que dice la apertura', { firmaDeAutor: firma('gerente') }],
  ['no es una apertura guardada (sin su llave)', { firmaDeAutor: firma(), operationId: undefined }],
  ['no es de algo hecho sin red', { firmaDeAutor: firma(), isOfflineReplay: false }],
])('%s → no vale y no se lee ningún permiso', async (_caso, body) => {
  expect(await apertura(body)).toBe(false)
  expect(staffHasPermissionInVenue).not.toHaveBeenCalled()
})

it('desde una sesión que no es de terminal → no vale', async () => {
  expect(await abrioLaCajaQuienPuede({ body: { firmaDeAutor: firma() }, authContext: { userId: 'x' } } as unknown as Request, VENUE)).toBe(
    false,
  )
})

it('el MESERO cerró sus sesiones después de entrar → no vale', async () => {
  const suya = firma()
  ;(prisma.staff.findUnique as jest.Mock).mockResolvedValue({ sessionsRevokedAt: new Date(Date.now() + 1000) })
  expect(await apertura({ firmaDeAutor: suya })).toBe(false)
})
