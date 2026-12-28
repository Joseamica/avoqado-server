/**
 * hz:7ec64f51:D13 · Un comprobante SPEI se decide UNA vez, venga de la liga del correo o del pedido en el SUPERADMIN. Contra Postgres de
 * verdad: la garantía es la escritura condicionada, no la lectura de antes.
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'depositos/decidirComprobante' --runInBand --ci
 */
process.env.TERMINAL_ORDER_TOKEN_SECRET = process.env.TERMINAL_ORDER_TOKEN_SECRET || 'secreto-de-prueba-de-pedidos-de-terminal'

jest.mock('@/services/storage.service', () => ({
  buildStoragePath: (p: string) => `test/${p}`,
  uploadFileToStorage: async (_buffer: Buffer, path: string) => `https://almacen.test/${path}`,
}))
const mockCorreos = {
  sendTerminalOrderSpeiProofForSales: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderPaymentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderSerialAssignmentRequest: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderSpeiRejected: jest.fn().mockResolvedValue(undefined),
}
jest.mock('@/services/email.service', () => ({ __esModule: true, default: mockCorreos }))

import prisma from '@/utils/prismaClient'
import { approveSpei, rejectSpei, uploadSpeiProof } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { crearFixtureDeDepositos, estreno, habiaEstreno, type FixtureDeDepositos } from './depositos.fixture'

jest.setTimeout(120_000)

let f: FixtureDeDepositos
let estrenoAntes = false
beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  await estreno(false)
  f = await crearFixtureDeDepositos('DEC')
})
beforeEach(() => jest.clearAllMocks())
afterEach(async () => {
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
  await estreno(estrenoAntes)
})

const PDF = { buffer: Buffer.from('%PDF-1.4 prueba'), mimetype: 'application/pdf', originalname: 'comprobante.pdf', size: 15 }
const leer = (id: string) => prisma.terminalOrder.findUniqueOrThrow({ where: { id } })
async function conComprobante() {
  const { id } = await f.pedido(580_000)
  await uploadSpeiProof({ orderId: id, venueId: f.venueA, file: PDF })
  const { speiApprovalToken, speiProofUploadedAt } = await leer(id)
  return { orderId: id, token: speiApprovalToken!, comprobanteSubidoEn: speiProofUploadedAt! }
}

it('la liga aprueba y el SUPERADMIN rechaza a la vez: gana uno, y sólo sale su correo', async () => {
  for (let vuelta = 0; vuelta < 12; vuelta++) {
    jest.clearAllMocks()
    const { orderId, token, comprobanteSubidoEn } = await conComprobante()
    const aprobar = () => approveSpei({ orderId, token, approvedBy: 'magic-link' })
    const rechazar = () => rejectSpei({ orderId, comprobanteSubidoEn, staffId: f.ana, rejectedBy: 'ana@test.mx', reason: 'No aparece' })
    const [a, b] = await Promise.allSettled(vuelta % 2 ? [aprobar(), rechazar()] : [rechazar(), aprobar()])
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected'])
    const perdedor = (a.status === 'rejected' ? a : b) as PromiseRejectedResult
    expect(perdedor.reason).toMatchObject({ code: 'SIN_COMPROBANTE' })

    const { paymentStatus } = await leer(orderId)
    expect(mockCorreos.sendTerminalOrderPaymentConfirmed).toHaveBeenCalledTimes(paymentStatus === 'PAID' ? 1 : 0)
    expect(mockCorreos.sendTerminalOrderSpeiRejected).toHaveBeenCalledTimes(paymentStatus === 'REJECTED' ? 1 : 0)
  }
})

it('dos personas aprueban el mismo a la vez: una queda y el equipo recibe un solo aviso', async () => {
  const { orderId, comprobanteSubidoEn } = await conComprobante()
  const aprobar = (staffId: string, approvedBy: string) => approveSpei({ orderId, comprobanteSubidoEn, staffId, approvedBy })
  const r = await Promise.allSettled([aprobar(f.ana, 'ana@test.mx'), aprobar(f.beto, 'beto@test.mx')])
  expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  expect((await leer(orderId)).paymentStatus).toBe('PAID')
  expect(mockCorreos.sendTerminalOrderSerialAssignmentRequest).toHaveBeenCalledTimes(1)
})

it('rechazado y vuelto a subir: ni la liga ni la hora del comprobante anterior aprueban el nuevo', async () => {
  const viejo = await conComprobante()
  const { orderId } = viejo
  await rejectSpei({ orderId, token: viejo.token, rejectedBy: 'magic-link', reason: 'No aparece' })
  await uploadSpeiProof({ orderId, venueId: f.venueA, file: PDF })

  await expect(approveSpei({ orderId, token: viejo.token, approvedBy: 'magic-link' })).rejects.toMatchObject({ code: 'COMPROBANTE_CAMBIO' })
  await expect(
    approveSpei({ orderId, comprobanteSubidoEn: viejo.comprobanteSubidoEn, staffId: f.ana, approvedBy: 'ana@test.mx' }),
  ).rejects.toMatchObject({ code: 'COMPROBANTE_CAMBIO' })
  expect((await leer(orderId)).paymentStatus).toBe('PROOF_UPLOADED')
})
