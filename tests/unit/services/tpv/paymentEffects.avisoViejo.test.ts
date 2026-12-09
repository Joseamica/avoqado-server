/**
 * hz:de3ca3e4:D1 (plan v12 §8, decisión A1): el aviso viejo de venta apartada (`AVISO_TURNO_CERRADO`) sigue naciendo, como en develop,
 * en la sucursal que NUNCA tuvo caja (ahí no sale el aviso nuevo de «sin corte», B6). Con alguna sesión de caja, ya no nace: lo cubren
 * «llegó después» y «sin corte».
 */
import { Prisma } from '@prisma/client'
import { enqueuePaymentEffect } from '@/services/tpv/paymentEffects.service'

function txFalso(sesionDeCaja: { id: string } | null, method = 'CASH') {
  const doble = {
    payment: {
      findFirst: jest.fn().mockResolvedValue({ orderId: 'o', method, fundsFlow: null, tenderTypeId: null, tenderCountsAsCash: null }),
    },
    cashDrawerSession: { findFirst: jest.fn().mockResolvedValue(sesionDeCaja) },
    paymentEffect: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  }
  return { doble, tx: doble as unknown as Prisma.TransactionClient }
}

const aviso = { venueId: 'v', paymentId: 'p', orderId: 'o', kind: 'AVISO_TURNO_CERRADO' as const, dedupeKey: 'k', payload: {} }

describe('enqueuePaymentEffect · aviso viejo de venta apartada (A1)', () => {
  it('sucursal que nunca tuvo caja → nace el AVISO_TURNO_CERRADO de siempre', async () => {
    const { doble, tx } = txFalso(null)
    await enqueuePaymentEffect(tx, aviso)
    expect(doble.cashDrawerSession.findFirst).toHaveBeenCalledWith({ where: { venueId: 'v' }, select: { id: true } })
    expect(doble.paymentEffect.createMany).toHaveBeenCalledWith({ data: [{ ...aviso, version: 1 }], skipDuplicates: true })
  })

  it('sucursal con alguna sesión de caja → el EFECTIVO no nace (sólo el aviso nuevo)', async () => {
    const { doble, tx } = txFalso({ id: 's' })
    await enqueuePaymentEffect(tx, aviso)
    expect(doble.paymentEffect.createMany).not.toHaveBeenCalled()
  })

  // v12.3 B5: el aviso nuevo es sólo del efectivo; una tarjeta apartada con el turno cerrado conserva su aviso viejo aunque haya caja.
  it('🔴 B5: sucursal con caja y un cobro con TARJETA apartado → nace el aviso viejo', async () => {
    const { doble, tx } = txFalso({ id: 's' }, 'CREDIT_CARD')
    await enqueuePaymentEffect(tx, aviso)
    expect(doble.paymentEffect.createMany).toHaveBeenCalledWith({ data: [{ ...aviso, version: 1 }], skipDuplicates: true })
  })

  it('otros efectos no consultan cajas', async () => {
    const { doble, tx } = txFalso({ id: 's' })
    await enqueuePaymentEffect(tx, { ...aviso, kind: 'RECEIPT' })
    expect(doble.cashDrawerSession.findFirst).not.toHaveBeenCalled()
    expect(doble.paymentEffect.createMany).toHaveBeenCalled()
  })
})
