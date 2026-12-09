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

const conCaja = (hay: boolean) => prismaMock.cashDrawerSession.findFirst.mockResolvedValue(hay ? ({ id: 'caja-A' } as any) : null)
const pagoDe = (method: string) =>
  prismaMock.payment.findFirst.mockResolvedValue({
    orderId: 'order-1',
    method,
    fundsFlow: null,
    tenderTypeId: null,
    tenderCountsAsCash: null,
  })

beforeEach(() => {
  jest.clearAllMocks()
  pagoDe('CASH')
  conCaja(true)
  prismaMock.paymentEffect.createMany.mockResolvedValue({ count: 1 })
})

// hz:de3ca3e4:D1 (plan v12 §8 + v12.3 B5): un solo emisor por pago, decidido al crearlo. El efectivo de una sucursal que ya tuvo caja
// lo avisan «llegó después» y «sin corte»; el aviso viejo no nace.
it('🔴 B5: efectivo apartado en una sucursal CON caja ⇒ no crea `AVISO_TURNO_CERRADO`', async () => {
  await expect(asegurarAvisoDeVentaApartada(PAGO)).resolves.toBeUndefined()
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
})

it('🔴 B5: una TARJETA apartada con el turno cerrado en una sucursal CON caja ⇒ nace el aviso viejo (el nuevo no la cubre)', async () => {
  pagoDe('CREDIT_CARD')
  await asegurarAvisoDeVentaApartada({ ...PAGO, posRawData: { ventaDeTurnoCerrado: true } })
  expect(prismaMock.paymentEffect.createMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: [expect.objectContaining({ kind: 'AVISO_TURNO_CERRADO', paymentId: 'pay-1' })] }),
  )
})

it('B5: efectivo apartado en una sucursal que NUNCA tuvo caja ⇒ nace el aviso viejo', async () => {
  conCaja(false)
  await asegurarAvisoDeVentaApartada(PAGO)
  expect(prismaMock.paymentEffect.createMany).toHaveBeenCalledTimes(1)
})

it('un pago que no está COMPLETED ⇒ ni efecto ni error (el cobro nuevo tampoco lo encola)', async () => {
  await expect(asegurarAvisoDeVentaApartada({ ...PAGO, status: 'PENDING' })).resolves.toBeUndefined()
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
})

it('un pago que no quedó apartado ⇒ nada', async () => {
  await asegurarAvisoDeVentaApartada({ ...PAGO, posRawData: {} })
  expect(prismaMock.paymentEffect.createMany).not.toHaveBeenCalled()
})
