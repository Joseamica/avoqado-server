/**
 * Planes libres C2 (revisión): aprobar un pedido SPEI con su depósito deja el PAID en la bitácora, dentro de la transacción que lo
 * paga y a nombre del SUPERADMIN que aprobó. La liga del correo (familia A) no audita el PAID en B y sigue igual.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockRegistrar = jest.fn()
const mockDarDestino = jest.fn()
const mockPorQue = jest.fn()
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registrarAbono: (...a: unknown[]) => mockRegistrar(...a),
  darDestino: (...a: unknown[]) => mockDarDestino(...a),
  porQueNoSePuede: (...a: unknown[]) => mockPorQue(...a),
}))
const mockAbrirCasos = jest.fn()
jest.mock('@/services/moneyCases/abrirCasos', () => ({ abrirCasos: (...a: unknown[]) => mockAbrirCasos(...a) }))
const mockAudit = jest.fn()
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: (...a: unknown[]) => mockAudit(...a) }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTerminalOrderPaymentConfirmed: jest.fn(), sendTerminalOrderSerialAssignmentRequest: jest.fn() },
}))

import { aprobarSpeiConDeposito } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { ConflictoConCaso, normalizarDeposito } from '@/services/depositos/depositos.service'

const subido = new Date('2026-12-15T18:00:00.000Z')
const pedido = {
  id: 'ord_1',
  venueId: 'v',
  orderNumber: 'AVO-0001',
  paymentMethod: 'SPEI',
  paymentStatus: 'PROOF_UPLOADED',
  totalCents: 116000,
  speiProofUploadedAt: subido,
}
const deposito = () => normalizarDeposito({ bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 116000 })
const quien = { id: 'staff_1', email: 'super@avoqado.test' }

function txQuePaga(cuantos: number) {
  return {
    terminalOrder: {
      findUnique: jest.fn().mockResolvedValue(pedido),
      updateMany: jest.fn().mockResolvedValue({ count: cuantos }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...pedido, paymentStatus: 'PAID', items: [] }),
    },
  }
}

beforeAll(() => {
  process.env.TERMINAL_ORDER_TOKEN_SECRET = 'test-secret-32chars-min-required-x'
})
beforeEach(() => {
  jest.clearAllMocks()
  mockRegistrar.mockResolvedValue({ id: 'dep_1', montoCents: 116000, revision: 1, destino: 'SIN_APLICAR', terminalOrderId: null })
  mockDarDestino.mockResolvedValue({})
  mockPorQue.mockResolvedValue(null)
  mockAbrirCasos.mockResolvedValue(1)
})

it('escribe PEDIDO_TERMINAL_SPEI_APROBADO después del PAID, en la misma transacción y a nombre de quien aprobó', async () => {
  const tx = txQuePaga(1)
  prismaMock.$transaction.mockImplementation((cb: any) => cb(tx))

  await aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })

  expect(mockAudit).toHaveBeenCalledTimes(1)
  expect(mockAudit).toHaveBeenCalledWith(tx, {
    staffId: 'staff_1',
    venueId: 'v',
    action: 'PEDIDO_TERMINAL_SPEI_APROBADO',
    entity: 'TerminalOrder',
    entityId: 'ord_1',
    data: { orderNumber: 'AVO-0001', depositoId: 'dep_1', totalCents: 116000, aprobadoPor: 'super@avoqado.test' },
  })
  expect(tx.terminalOrder.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mockAudit.mock.invocationCallOrder[0])
})

it('si subieron otro comprobante (COMPROBANTE_CAMBIO) no deja rastro de un PAID', async () => {
  const tx = txQuePaga(0)
  prismaMock.$transaction.mockImplementation((cb: any) => cb(tx))

  await expect(aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })).rejects.toMatchObject({
    code: 'COMPROBANTE_CAMBIO',
  })
  expect(mockAudit).not.toHaveBeenCalled()
})

it('(Codex C r4 #1) el depósito ya tiene OTRO destino: el 409 de darDestino abre su caso con la transacción ya revertida; el pedido no se paga', async () => {
  const tx = txQuePaga(1)
  prismaMock.$transaction.mockImplementation((cb: any) => cb(tx))
  const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: 'spei-destino-en-conflicto:dep_1:ord_1', venueId: 'otra' }
  mockDarDestino.mockRejectedValue(new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any))

  await expect(aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })).rejects.toMatchObject({
    code: 'DEPOSITO_YA_APLICADO',
  })
  expect(mockAbrirCasos).toHaveBeenCalledWith(prismaMock, [caso])
  expect(tx.terminalOrder.updateMany).not.toHaveBeenCalled()
})

it('(Codex C r5 #1) el destino se revisa antes que el importe: con otro total y el depósito ya usado, su 409 con caso y no IMPORTE_NO_CUADRA', async () => {
  const tx = txQuePaga(1)
  prismaMock.$transaction.mockImplementation((cb: any) => cb(tx))
  mockRegistrar.mockResolvedValue({ id: 'dep_1', montoCents: 50000, revision: 2, destino: 'PLAN', terminalOrderId: null })
  const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: 'spei-destino-en-conflicto:dep_1:ord_1', venueId: 'otra' }
  mockPorQue.mockResolvedValue(new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any))

  await expect(aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })).rejects.toMatchObject({
    code: 'DEPOSITO_YA_APLICADO',
  })
  expect(mockPorQue).toHaveBeenCalledWith(tx, 'dep_1', 'v', { tipo: 'PEDIDO_TERMINAL', id: 'ord_1', venueId: 'v' })
  expect(mockAbrirCasos).toHaveBeenCalledWith(prismaMock, [caso])
  expect(mockDarDestino).not.toHaveBeenCalled()
  expect(tx.terminalOrder.updateMany).not.toHaveBeenCalled()
})

it('(Codex C r7 #2) el destino se revisa antes que el estado del pedido: ya sin comprobante por revisar y el depósito usado en otro destino, su 409 con caso y no SIN_COMPROBANTE', async () => {
  const tx = txQuePaga(1)
  tx.terminalOrder.findUnique.mockResolvedValue({ ...pedido, paymentStatus: 'PENDING' })
  prismaMock.$transaction.mockImplementation((cb: any) => cb(tx))
  mockRegistrar.mockResolvedValue({ id: 'dep_1', montoCents: 116000, revision: 2, destino: 'PLAN', terminalOrderId: null })
  const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: 'spei-destino-en-conflicto:dep_1:ord_1', venueId: 'otra' }
  mockPorQue.mockResolvedValue(new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any))

  await expect(aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })).rejects.toMatchObject({
    code: 'DEPOSITO_YA_APLICADO',
  })
  expect(mockAbrirCasos).toHaveBeenCalledWith(prismaMock, [caso])
  expect(mockDarDestino).not.toHaveBeenCalled()
  expect(tx.terminalOrder.updateMany).not.toHaveBeenCalled()

  // Regresión: sin conflicto, el pedido sin comprobante sigue dando SIN_COMPROBANTE.
  mockPorQue.mockResolvedValue(null)
  await expect(aprobarSpeiConDeposito('ord_1', quien, { comprobanteSubidoEn: subido, deposito: deposito() })).rejects.toMatchObject({
    code: 'SIN_COMPROBANTE',
  })
})
