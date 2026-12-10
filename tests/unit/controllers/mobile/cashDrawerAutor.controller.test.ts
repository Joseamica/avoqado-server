/**
 * hz:nube0000:na7ab987: el controlador de `pay-in` / `pay-out` le pasa al servicio el `staffId` del cuerpo (quien hizo el
 * movimiento en el aparato) y el `sid` de la sesión que sube; quién firma lo decide el servicio (`autorDelMovimiento`).
 */
const mockPayIn = jest.fn()
const mockPayOut = jest.fn()
const mockSync = jest.fn()
jest.mock('@/services/mobile/cash-drawer.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/cash-drawer.mobile.service'),
  payIn: (...a: unknown[]) => mockPayIn(...a),
  payOut: (...a: unknown[]) => mockPayOut(...a),
  syncEvents: (...a: unknown[]) => mockSync(...a),
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { payIn, payOut, syncEvents } from '@/controllers/mobile/cash-drawer.mobile.controller'

const llamar = async (handler: typeof payIn, body: Record<string, unknown>) => {
  const req: any = { params: { venueId: 'v1' }, body, authContext: { userId: 'beto', venueId: 'v1', sid: 'ses-beto' } }
  const res: any = { status: () => res, json: () => res }
  await handler(req, res, () => {})
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPayIn.mockResolvedValue({ event: { id: 'e1' }, created: true, authorizedBy: null })
  mockPayOut.mockResolvedValue({ event: { id: 'e1' }, created: true, authorizedBy: null })
})

it.each([
  ['pay-in', payIn, mockPayIn],
  ['pay-out', payOut, mockPayOut],
])('%s: pasa el autor del aparato y el sid; la sesión sigue en staffId', async (_ruta, handler, servicio) => {
  await llamar(handler, { amount: 50, localId: 'loc-1', staffId: 'ana' })
  expect(servicio).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'beto', autorDelAparato: 'ana', sid: 'ses-beto' }))
})

// hz:de3ca3e4:D1 (v10.2, P2): el aparato del POS autenticado (`X-Device-ID` con sesión del POS) viaja al servicio, que lo guarda en el
// movimiento. Un token sin la marca del POS (el panel) o de una TPV no aporta aparato.
describe('P2: el aparato que sube el movimiento', () => {
  const pedir = (authContext: Record<string, unknown>, body: Record<string, unknown>) => ({
    params: { venueId: 'v1' },
    body,
    headers: { 'x-device-id': ' dev-1 ' },
    authContext: { userId: 'beto', venueId: 'v1', sid: 'ses-beto', ...authContext },
  })
  const res: any = { status: () => res, json: () => res }

  it.each([
    ['pay-in', payIn, mockPayIn],
    ['pay-out', payOut, mockPayOut],
  ])('%s: con sesión del POS pasa el aparato; sin ella, nada', async (_ruta, handler, servicio) => {
    await handler(pedir({ origen: 'POS' }, { amount: 50, localId: 'loc-1' }) as any, res, () => {})
    expect(servicio).toHaveBeenLastCalledWith(expect.objectContaining({ aparato: 'dev-1' }))
    await handler(pedir({}, { amount: 50, localId: 'loc-1' }) as any, res, () => {})
    expect(servicio).toHaveBeenLastCalledWith(expect.objectContaining({ aparato: undefined }))
    await handler(pedir({ origen: 'POS', terminalSerialNumber: 'AVQD-1' }, { amount: 50, localId: 'loc-1' }) as any, res, () => {})
    expect(servicio).toHaveBeenLastCalledWith(expect.objectContaining({ aparato: undefined }))
  })

  it('sync: pasa el aparato del POS al servicio', async () => {
    mockSync.mockResolvedValue({ syncedCount: 1, events: [] })
    await syncEvents(pedir({ origen: 'POS' }, { events: [{ type: 'PAY_IN', amount: 1 }] }) as any, res, () => {})
    expect(mockSync).toHaveBeenCalledWith('v1', [{ type: 'PAY_IN', amount: 1 }], null, 'beto', false, 'dev-1')
  })
})
