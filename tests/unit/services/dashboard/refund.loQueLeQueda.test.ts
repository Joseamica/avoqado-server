/**
 * hz:3a184f5b:D4 — `centavosQueLeQuedanAlCobro`: lo que la vista previa del asistente dice que queda por devolver. Debe ser la
 * MISMA cuenta que `bloquearCobroParaReembolso` (venta + propina − lo devuelto − lo apartado para la tarjeta), sólo que sin
 * candado. El cobro lleva propina a propósito: sin ella, contar sólo la venta devuelta daría lo mismo.
 */
import { PaymentType, TransactionStatus } from '@prisma/client'
import { centavosQueLeQuedanAlCobro, exigirDevolucionesVistasEnTx } from '@/services/dashboard/refund.dashboard.service'
import { TOPES_POR_ORDEN } from '@/services/fiscal/librosDeOrdenes'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const devolucion = (amount: number, tipAmount: number) => ({
  id: `r-${amount}`,
  amount: -amount,
  tipAmount: -tipAmount,
  processorData: { originalPaymentId: 'pay-1' },
  createdAt: new Date('2026-12-15T12:00:00Z'),
  status: TransactionStatus.COMPLETED,
})

describe('centavosQueLeQuedanAlCobro (hz:3a184f5b:D4)', () => {
  beforeEach(() => {
    prismaMock.payment.findFirst.mockResolvedValue({
      amount: 400,
      tipAmount: 50,
      processorData: {},
      processorId: null,
      orderId: 'o1',
    } as any)
    prismaMock.$queryRaw.mockResolvedValue([])
  })

  it('cobro de $400 + $50 de propina con $350 + $50 ya devueltos: quedan $50', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([devolucion(350, 50)])
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })).toBe(5000)
  })

  it('una devolución que no terminó no cuenta', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ ...devolucion(350, 50), status: TransactionStatus.FAILED }])
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })).toBe(45000)
  })

  it('resta lo apartado para devolver a la tarjeta que todavía no tiene su renglón', async () => {
    prismaMock.payment.findFirst.mockResolvedValueOnce({
      amount: 400,
      tipAmount: 50,
      processorData: {},
      processorId: 'pi_1',
      orderId: 'o1',
    } as any)
    prismaMock.onlineOrderCardRefund.findMany.mockResolvedValueOnce([{ id: 'c1', amountCents: 10000 }] as any)
    prismaMock.payment.findMany.mockResolvedValueOnce([])
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })).toBe(35000)
  })

  it('un cobro sin orden da null (la confirmación lo rechaza)', async () => {
    prismaMock.payment.findFirst.mockResolvedValueOnce({
      amount: 400,
      tipAmount: 50,
      processorData: {},
      processorId: null,
      orderId: null,
    } as any)
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })).toBeNull()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it('nunca baja de cero y un cobro ajeno da null', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([devolucion(400, 60)])
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })).toBe(0)
    prismaMock.payment.findFirst.mockResolvedValueOnce(null)
    expect(await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'otro' })).toBeNull()
  })

  it('pide sólo los REFUND de ESE cobro y de ESE negocio', async () => {
    await centavosQueLeQuedanAlCobro(prismaMock as any, { venueId: VENUE, paymentId: 'pay-1' })
    expect(prismaMock.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pay-1', venueId: VENUE } }))
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as any).values
    expect(sql).toEqual(expect.arrayContaining([VENUE, PaymentType.REFUND, 'pay-1']))
    // Codex r3 #1: una devolución de un Cambio vive en OTRA orden; la confirmación la cuenta, así que aquí tampoco se filtra por orden.
    expect(sql).not.toContain('o1')
  })
})

describe('exigirDevolucionesVistasEnTx: la lista cortada por el tope (hz:9bf53679:D4)', () => {
  const comparar = async (cuantas: number, compra?: true) => {
    const ids = Array.from({ length: cuantas }, (_, i) => `r-${i}`)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.payment.findMany.mockResolvedValueOnce(ids.map(id => ({ id })) as any)
    await exigirDevolucionesVistasEnTx(prismaMock as any, { venueId: VENUE, orderId: 'o1', compra, devolucionesDelFolioVistas: ids })
  }

  it('con las mismas de la vista previa pasa, hasta el tope', async () => {
    await expect(comparar(TOPES_POR_ORDEN.movimientos, true)).resolves.toBeUndefined()
  })

  it('🔴 pasado el tope una nueva puede quedar fuera de la lista: no se adivina', async () => {
    await expect(comparar(TOPES_POR_ORDEN.movimientos + 1, true)).rejects.toMatchObject({ code: 'PACK_NEW_REFUND' })
  })

  it('la hoja del panel («Devolver paquete», «Ya se devolvió por fuera») no gana ese tope', async () => {
    await expect(comparar(TOPES_POR_ORDEN.movimientos + 1)).resolves.toBeUndefined()
  })
})
