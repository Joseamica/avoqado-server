/**
 * hz:95925cb6:D13, Codex r5 #5: si la junta termina mientras la clienta baja su tarjeta con la ficha vieja, el pase nuevo lo guarda la
 * base en la ficha que quedó. Sus sellos se leen de la ficha dueña del pase GUARDADO, no de la vieja (que ya no tiene ninguno).
 */
jest.mock('@/config/env', () => ({ env: { APPLE_PASS_TYPE_ID: 'pass.test', APPLE_TEAM_ID: 'TEAM', BASE_URL: '' } }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findFirst: jest.fn().mockResolvedValue({ id: 'v1', name: 'N', logo: null, primaryColor: null, secondaryColor: null }) },
    customer: { findFirst: jest.fn().mockResolvedValue({ id: 'vieja' }) },
    walletPass: { findFirst: (...a: unknown[]) => mockPaseAhora(...a) },
  },
}))
const mockPaseAhora = jest.fn()
jest.mock('@/services/demo/candadoDemo', () => ({ omitirPorDemo: jest.fn().mockResolvedValue(null) }))
const mockIssue = jest.fn()
jest.mock('@/services/wallet/walletPass.service', () => ({ issueApplePass: (...a: unknown[]) => mockIssue(...a) }))
jest.mock('@/services/wallet/cardDesign.service', () => ({ getCardDesign: jest.fn().mockResolvedValue({ stampFilledColor: '#000' }) }))
const mockSellos = jest.fn()
jest.mock('@/services/wallet/stampLedger.service', () => ({ getStampCardStatusParaElPase: (...a: unknown[]) => mockSellos(...a) }))
jest.mock('@/services/wallet/applePassBuilder.service', () => ({ buildStoreCardPass: jest.fn().mockReturnValue({}) }))
jest.mock('@/services/wallet/applePassSigner.service', () => ({ signPass: jest.fn().mockResolvedValue(Buffer.from('pase')) }))

import { buildAndSignPassForCustomer } from '@/services/wallet/issuePass.service'

beforeEach(() => {
  mockSellos.mockReset()
  mockSellos.mockImplementation(async (_v: string, id: string) => ({ stampsEarned: id === 'queda' ? 7 : 0, stampsRequired: 10 }))
  mockIssue.mockReset()
  mockPaseAhora.mockReset()
  mockPaseAhora.mockResolvedValue(null)
})

it('la descarga con la ficha vieja lleva los sellos de la ficha dueña del pase guardado', async () => {
  mockIssue.mockResolvedValue({ id: 'p2', serialNumber: 'S2', qrToken: 'q', authToken: 'a', customerId: 'queda' })
  await buildAndSignPassForCustomer('v1', 'vieja')
  expect(mockSellos).toHaveBeenCalledWith('v1', 'queda')
  expect(mockSellos).not.toHaveBeenCalledWith('v1', 'vieja')
})

it('la actualización que pide Apple (con su pase) sigue leyendo la ficha que le pasan', async () => {
  await buildAndSignPassForCustomer('v1', 'vieja', { serialNumber: 'S1', authToken: 'a', qrToken: 'q' })
  expect(mockIssue).not.toHaveBeenCalled()
  expect(mockSellos).toHaveBeenCalledWith('v1', 'vieja')
})

it('Codex r6 #3 · si la junta mueve el pase mientras se leen sus sellos, se vuelven a leer los de la dueña nueva', async () => {
  // Apple pide la versión nueva del pase S1, que todavía era de la vieja; en ese instante la junta lo pasa a la que quedó.
  mockPaseAhora.mockResolvedValue({ customerId: 'queda' })
  const { signPass } = jest.requireMock('@/services/wallet/applePassSigner.service') as { signPass: jest.Mock }
  signPass.mockClear()
  await buildAndSignPassForCustomer('v1', 'vieja', { serialNumber: 'S1', authToken: 'a', qrToken: 'q' })
  expect(mockSellos).toHaveBeenLastCalledWith('v1', 'queda')
  expect(signPass.mock.calls[0][1].stamps).toEqual({ earned: 7, required: 10 })
})
