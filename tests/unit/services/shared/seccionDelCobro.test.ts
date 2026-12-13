import { seccionDelCobro, type FilaParaSeccion } from '../../../../src/services/shared/seccionDelCobro'

// hz:80ad6cb1:D1 — el corte en tres partes: Efectivo (como hoy), Lo deposita Avoqado, Otras formas de pago con su nombre.
const fila = (f: Partial<FilaParaSeccion>): FilaParaSeccion => ({
  method: 'CREDIT_CARD',
  type: 'REGULAR',
  fundsFlow: null,
  tenderTypeId: null,
  tenderLabel: null,
  externalSource: null,
  tenderTypeName: null,
  original: null,
  ...f,
})
const clip = { method: 'OTHER', tenderLabel: null, externalSource: 'Clip', tenderTypeName: null }

describe('seccionDelCobro', () => {
  it('el Pago rápido de la N86 (tarjeta, sin fundsFlow) lo deposita Avoqado', () => {
    expect(seccionDelCobro(fila({ type: 'FAST' }))).toEqual({ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito' })
    expect(seccionDelCobro(fila({ method: 'DEBIT_CARD', fundsFlow: 'AVOQADO_PROCESSED' }))).toEqual({
      seccion: 'AVOQADO',
      etiqueta: 'Tarjeta de débito',
    })
  })

  it('la liga de pago la deposita Avoqado, y una transferencia no sale como tarjeta', () => {
    expect(seccionDelCobro(fila({ method: 'BANK_TRANSFER', fundsFlow: 'AVOQADO_PROCESSED' }))).toEqual({
      seccion: 'AVOQADO',
      etiqueta: 'Transferencia',
    })
  })

  it('«Tarjeta de crédito» registrada a mano en la caja va a Otras con su nombre', () => {
    expect(seccionDelCobro(fila({ fundsFlow: 'EXTERNAL_RECORDED' }))).toEqual({ seccion: 'OTRAS', etiqueta: 'Tarjeta de crédito' })
  })

  it('una forma de pago propia sale con su nombre, nunca «Otros»', () => {
    expect(seccionDelCobro(fila({ method: 'OTHER', tenderTypeId: 't1', tenderLabel: 'Clip', fundsFlow: 'EXTERNAL_RECORDED' }))).toEqual({
      seccion: 'OTRAS',
      etiqueta: 'Clip',
    })
    // Tipo propio sin fundsFlow: `paymentIsAvoqadoSettled` dice que no lo deposita Avoqado.
    expect(seccionDelCobro(fila({ method: 'OTHER', tenderTypeId: 't1', tenderLabel: 'Vales' })).seccion).toBe('OTRAS')
    expect(seccionDelCobro(fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'Terminal Clip' })).etiqueta).toBe(
      'Terminal Clip',
    )
  })

  it('Uber Eats sale con su nombre bonito, no «UBER_EATS»', () => {
    const uber = fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'UBER_EATS', tenderTypeName: 'Uber Eats' })
    expect(seccionDelCobro(uber)).toEqual({ seccion: 'OTRAS', etiqueta: 'Uber Eats' })
    expect(seccionDelCobro(fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'DIDI_FOOD' })).etiqueta).toBe(
      'DiDi Food',
    )
  })

  it('la devolución de Uber (copia el tipo de pago, sin etiqueta ni externalSource) sale como Uber Eats', () => {
    const devolucion = fila({
      type: 'REFUND',
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderTypeId: 'tu',
      tenderTypeName: 'Uber Eats',
    })
    expect(seccionDelCobro(devolucion)).toEqual({ seccion: 'OTRAS', etiqueta: 'Uber Eats' })
  })

  it('el efectivo es un solo renglón, como hoy: gaveta, máquina (EXTERNAL_RECORDED) y su devolución', () => {
    const efectivo = { seccion: 'EFECTIVO', etiqueta: 'Efectivo' }
    expect(seccionDelCobro(fila({ method: 'CASH', fundsFlow: 'CASH_DRAWER' }))).toEqual(efectivo)
    expect(seccionDelCobro(fila({ method: 'CASH', fundsFlow: 'EXTERNAL_RECORDED' }))).toEqual(efectivo)
    expect(seccionDelCobro(fila({ method: 'CASH', type: 'REFUND', fundsFlow: 'CASH_DRAWER' }))).toEqual(efectivo)
  })

  it('el pago de prueba del superadmin no se presenta como dinero de nadie', () => {
    expect(seccionDelCobro(fila({ type: 'TEST' }))).toEqual({ seccion: 'OTRAS', etiqueta: 'Pago de prueba' })
  })

  it('tarjeta de regalo y saldo a favor van a Otras con su nombre', () => {
    const regalo = fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderTypeId: 'g', tenderLabel: 'Tarjeta de regalo' })
    expect(seccionDelCobro(regalo)).toEqual({ seccion: 'OTRAS', etiqueta: 'Tarjeta de regalo' })
  })

  describe('devoluciones: por SUS columnas', () => {
    it('la devolución de la terminal resta en Lo deposita Avoqado', () => {
      expect(seccionDelCobro(fila({ type: 'REFUND' })).seccion).toBe('AVOQADO')
    })

    it('«Clip» devuelto por el mismo medio, sin nombre propio, toma el del cobro original', () => {
      expect(seccionDelCobro(fila({ type: 'REFUND', method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', original: clip })).etiqueta).toBe(
        'Clip',
      )
    })

    it('con otro método no toma el nombre del original', () => {
      const r = seccionDelCobro(fila({ type: 'REFUND', method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED', original: clip }))
      expect(r.etiqueta).toBe('Transferencia')
    })

    it('sin original (devolución sin venta) se queda con lo suyo', () => {
      expect(seccionDelCobro(fila({ type: 'REFUND', method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' })).etiqueta).toBe('Otro método')
    })
  })

  it('un método que no conoce sale con su clave, nunca vacío', () => {
    expect(seccionDelCobro(fila({ method: 'ALGO_NUEVO', fundsFlow: 'EXTERNAL_RECORDED' })).etiqueta).toBe('ALGO_NUEVO')
  })
})
