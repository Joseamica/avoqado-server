/**
 * Regresión — el bucle infinito de reintentos de Testarudo Café (2026-08-05).
 *
 * Una terminal PAX reintentó el MISMO cobro del 23-jun 2,781 veces en 6.3 h (≈7.7 req/s en las
 * ráfagas). Cero doble cargo: la idempotencia del server respondió correctamente las 2,781 veces.
 * Lo que fallaba era la FORMA de esa respuesta.
 *
 * Cadena completa, verificada contra prod + Crashlytics:
 *   1. El pago existente NO tenía fila en `DigitalReceipt` (verificado: 0 recibos).
 *   2. `mapDigitalReceiptResponse(undefined)` corta con `if (!receipt) return null`.
 *   3. El server respondía 200 con `digitalReceipt: null`.
 *   4. El TPV lo leía sin protección (`body.data.digitalReceipt.receiptUrl`) → NullPointerException
 *      (Crashlytics `FastPaymentRecorder$recordPayment$2`, ref=855502456783).
 *   5. La NPE se clasificaba como TRANSITORIA → 5 reintentos internos × 10 del worker = 50
 *      requests por ciclo, resucitando indefinidamente.
 *
 * El TPV ya quedó blindado, pero un APK tarda 3-5 días en llegar a las terminales. Esto cierra el
 * hueco desde el server (despliega en minutos) y además cubre a las terminales con versiones viejas.
 */

const mockGenerateDigitalReceipt = jest.fn()

jest.mock('../../../../src/services/tpv/digitalReceipt.tpv.service', () => ({
  generateDigitalReceipt: (...args: unknown[]) => mockGenerateDigitalReceipt(...args),
}))

const mockLoadOrderForCfdiFromDb = jest.fn()

jest.mock('../../../../src/services/fiscal/cfdi.service', () => ({
  loadOrderForCfdiFromDb: (...args: unknown[]) => mockLoadOrderForCfdiFromDb(...args),
  ventaConDevolucion: jest.fn().mockResolvedValue(false),
}))

import { ensureDigitalReceiptResponse, mapDigitalReceiptResponse } from '../../../../src/services/tpv/payment.tpv.service'

describe('ensureDigitalReceiptResponse — respuesta idempotente sin recibo', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLoadOrderForCfdiFromDb.mockResolvedValue(null)
  })

  it('🔴 REGRESIÓN: genera el recibo faltante en vez de devolver null', async () => {
    mockGenerateDigitalReceipt.mockResolvedValue({ id: 'rcp_nuevo', accessKey: 'llave_nueva' })

    const result = await ensureDigitalReceiptResponse({ id: 'pmt_sin_recibo', orderId: 'ord_1', status: 'COMPLETED' }, undefined)

    // Lo que importa: NO es null. Un null aquí es lo que tiraba la NPE en el TPV.
    expect(result).not.toBeNull()
    expect(result?.accessKey).toBe('llave_nueva')
    expect(result?.receiptUrl).toContain('/receipts/public/llave_nueva')
    expect(mockGenerateDigitalReceipt).toHaveBeenCalledWith('pmt_sin_recibo')
  })

  it('no genera nada si el pago YA tiene recibo (no duplica recibos)', async () => {
    const result = await ensureDigitalReceiptResponse(
      { id: 'pmt_con_recibo', orderId: 'ord_1', status: 'COMPLETED' },
      { accessKey: 'llave_existente' },
    )

    expect(result?.accessKey).toBe('llave_existente')
    expect(result?.receiptUrl).toContain('/receipts/public/llave_existente')
    expect(mockGenerateDigitalReceipt).not.toHaveBeenCalled()
  })

  it('si la generación falla, NO lanza — cae a null y el cobro se responde igual', async () => {
    // Un recibo faltante jamás puede tumbar la respuesta de un cobro que ya ocurrió.
    mockGenerateDigitalReceipt.mockRejectedValue(new Error('PAC caído'))

    await expect(ensureDigitalReceiptResponse({ id: 'pmt_x', orderId: 'ord_1', status: 'COMPLETED' }, null)).resolves.toBeNull()
  })

  // hz:9d7aece9:D1: el cobro repetido decía siempre que la venta no se puede facturar, y la terminal imprimía «ticket digital».
  it.each([true, false])('contesta si la venta se puede facturar (%s), con recibo guardado o recién generado', async autofacturaEnabled => {
    mockGenerateDigitalReceipt.mockResolvedValue({ id: 'r1', accessKey: 'k1' })
    mockLoadOrderForCfdiFromDb.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled })

    const generado = await ensureDigitalReceiptResponse({ id: 'pmt_1', orderId: 'ord_1', status: 'COMPLETED' }, null)
    const existente = await ensureDigitalReceiptResponse({ id: 'pmt_2', orderId: 'ord_2', status: 'COMPLETED' }, { accessKey: 'k2' })

    expect(generado?.autofacturaAvailable).toBe(autofacturaEnabled)
    expect(existente?.autofacturaAvailable).toBe(autofacturaEnabled)
    expect(mockLoadOrderForCfdiFromDb.mock.calls).toEqual([['ord_1'], ['ord_2']])
  })

  it('un cobro guardado sólo como evidencia (PENDING) no promete factura: su venta puede ser de otro cobro', async () => {
    mockLoadOrderForCfdiFromDb.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true })

    const result = await ensureDigitalReceiptResponse({ id: 'pmt_3', orderId: 'ord_ajena', status: 'PENDING' }, { accessKey: 'k3' })

    expect(result).toMatchObject({ accessKey: 'k3', autofacturaAvailable: false })
  })

  it('si falla la consulta fiscal, el cobro se responde igual con su recibo y sin prometer factura', async () => {
    mockLoadOrderForCfdiFromDb.mockRejectedValue(new Error('base caída'))

    const result = await ensureDigitalReceiptResponse({ id: 'pmt_2', orderId: 'ord_2', status: 'COMPLETED' }, { accessKey: 'k2' })

    expect(result).toMatchObject({ accessKey: 'k2', autofacturaAvailable: false })
  })

  // Regresión del mapeador base: sigue devolviendo null cuando no hay recibo. Es correcto como
  // MAPEO puro — el arreglo fue no usarlo directo en las ramas idempotentes, no cambiarlo.
  it('hz:eee2741e:D3: la terminal recibe los nombres del descuento que congeló el recibo, sin la cortesía en $0; sin nombres, sin llave', () => {
    const totales = { kind: 'COBRO', desglosado: true, subtotal: 120, serviceCharge: 0, addedTax: 0, tip: 0, total: 85 }
    const con = (t: object) => mapDigitalReceiptResponse({ accessKey: 'k', dataSnapshot: { ticketTotals: { ...totales, ...t } } })
    expect(
      con({
        discount: 35,
        cortesia: 20,
        discounts: [
          { name: 'Martes 2x1', amount: 15 },
          { name: 'Cortesía', amount: 20 },
        ],
      })?.discounts,
    ).toEqual([{ name: 'Martes 2x1', amount: 15 }])
    expect(con({ discount: 35 })).not.toHaveProperty('discounts')
    // El cargo por servicio viaja aparte; sin cargo, sin llave.
    expect(con({ serviceCharge: 15 })).toHaveProperty('serviceCharge', 15)
    expect(con({})).not.toHaveProperty('serviceCharge')
    expect(mapDigitalReceiptResponse({ accessKey: 'k' })).not.toHaveProperty('discounts')
  })

  it('mapDigitalReceiptResponse (mapeo puro) sigue devolviendo null sin recibo', () => {
    expect(mapDigitalReceiptResponse(null)).toBeNull()
    expect(mapDigitalReceiptResponse(undefined)).toBeNull()
    expect(mapDigitalReceiptResponse({ accessKey: 'k' })?.receiptUrl).toContain('/receipts/public/k')
  })
})
