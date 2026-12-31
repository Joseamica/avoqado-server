import { prismaMock } from '@tests/__helpers__/setup'
import { aparatosQueEnsenanElContacto, appQueNoSabeOcultar } from '@/services/customers/appsSinContactoOculto'

const pos = (plataforma: string, version?: string) => ({
  'x-device-platform': plataforma,
  'x-app-version': version,
  'x-app-version-code': '73',
})
const tpv = (nombre?: string) => ({ 'x-app-version-code': '144', 'x-app-version-name': nombre })

/** hz:e255fb63:D1: una app de antes, con `phone: null`, pediría un teléfono nuevo o no dejaría guardar. */
it.each([
  ['caja publicada antes', pos('ANDROID', '2.25.87'), true],
  ['caja nueva', pos('ANDROID', '2.25.88'), false],
  ['caja de prueba', pos('ANDROID', '2.25.88-dev'), false],
  ['caja, versión 2.26', pos('android', '2.26.0'), false],
  ['WINDOWS viejo (manda ANDROID)', pos('ANDROID', '2.25.87-escritorio'), true],
  ['WINDOWS nuevo', pos('ANDROID', '2.25.88-escritorio'), false],
  ['caja que no dice su versión', pos('ANDROID'), true],
  ['iOS, todavía no lo sabe', pos('IOS', '1.99.0'), true],
  ['terminal publicada antes', tpv('2.25.1'), true],
  ['terminal nueva', tpv('2.25.4'), false],
  ['terminal Nexgo nueva', tpv('2.25.10-nexgo'), false],
  ['terminal que no dice su versión', tpv(), true],
  ['una plataforma que no es nuestra', pos('NEVERA', '1.0'), false],
  ['sin señales: no es una app nuestra', {}, false],
])('%s', (_, headers, vieja) => {
  expect(appQueNoSabeOcultar(headers)).toBe(vieja)
})

it('cuenta los aparatos en uso que lo siguen enseñando, del negocio y sin los retirados', async () => {
  const grupo = (type: string, version: string | null, _all: number) => ({ type, version, _count: { _all } })
  prismaMock.terminal.groupBy.mockResolvedValue([
    grupo('POS_ANDROID', '2.25.87', 2),
    grupo('POS_ANDROID', '2.25.88-escritorio', 4),
    grupo('POS_IOS', '1.13.0', 1),
    grupo('TPV_ANDROID', '2.25.4-nexgo', 8),
    grupo('TPV_ANDROID', null, 16),
  ] as any)
  const ahora = new Date('2027-01-05T12:00:00Z')
  expect(await aparatosQueEnsenanElContacto('v1', ahora)).toBe(2 + 1 + 16)
  const { where } = (prismaMock.terminal.groupBy as jest.Mock).mock.calls[0][0]
  expect(where).toMatchObject({ venueId: 'v1', status: { not: 'RETIRED' }, lastHeartbeat: { gte: new Date('2026-12-06T12:00:00Z') } })
  expect(where.type.in).not.toContain('KDS')
})
