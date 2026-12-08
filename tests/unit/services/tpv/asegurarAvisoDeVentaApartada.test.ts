/**
 * S3 «Efectivo sin red en el turno correcto» (Codex r2 código #2 y #3): el reintento idempotente de un pago APARTADO de antes del
 * efecto durable asegura su `AVISO_TURNO_CERRADO`. Si la escritura falla, LANZA (el aparato reintenta con la misma llave y se vuelve a
 * asegurar); nunca responde éxito sin el efecto. Y el aviso dice el monto GUARDADO del pago, no el que trae el reintento.
 */
import { asegurarAvisoDeVentaApartada } from '@/services/tpv/paymentEffects.service'
import { prismaMock } from '../../../__helpers__/setup'

const PAGO = {
  venueId: 'venue-1',
  paymentId: 'pay-1',
  orderId: 'order-1',
  status: 'COMPLETED',
  posRawData: { cajaDeLaVentaCerrada: 'caja-A' },
  externalId: 'llave-1',
  montoPesos: '100.00',
  terminalSerial: null,
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.payment.findFirst.mockResolvedValue({ orderId: 'order-1' })
  prismaMock.paymentEffect.createMany.mockResolvedValue({ count: 1 })
})

// hz:de3ca3e4:D1 (plan v12 §8): el aviso viejo ya no nace; un pago apartado avisa por «llegó después» o «sin corte» (avisosDeCaja).
it('🔴 v12 §8: un pago apartado ya no crea `AVISO_TURNO_CERRADO` (ni abre transacción)', async () => {
  await expect(asegurarAvisoDeVentaApartada(PAGO)).resolves.toBeUndefined()
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
  expect(prismaMock.$transaction).not.toHaveBeenCalled()
})

it('un pago que no está COMPLETED ⇒ ni efecto ni error (el cobro nuevo tampoco lo encola)', async () => {
  await expect(asegurarAvisoDeVentaApartada({ ...PAGO, status: 'PENDING' })).resolves.toBeUndefined()
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
})

it('un pago que no quedó apartado ⇒ nada', async () => {
  await asegurarAvisoDeVentaApartada({ ...PAGO, posRawData: {} })
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
})
