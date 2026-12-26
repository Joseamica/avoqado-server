import { porOrigenDe, seccionDelCobro, type FilaConDinero, type FilaParaSeccion } from '../../../../src/services/shared/seccionDelCobro'

// hz:80ad6cb1:D1 — el corte en tres partes: Efectivo (como hoy), Lo deposita Avoqado, Otras formas de pago con su nombre.
const fila = (f: Partial<FilaParaSeccion>): FilaParaSeccion => ({
  method: 'CREDIT_CARD',
  type: 'REGULAR',
  fundsFlow: null,
  tenderTypeId: null,
  tenderCountsAsCash: null,
  merchantAccountId: null,
  ecommerceMerchantId: null,
  tenderLabel: null,
  externalSource: null,
  tenderTypeName: null,
  original: null,
  ...f,
})
const clip = { method: 'OTHER', tenderLabel: null, externalSource: 'Clip', tenderTypeName: null }

describe('seccionDelCobro', () => {
  it('el Pago rápido de la N86 (tarjeta, sin fundsFlow, con su comercio) lo deposita Avoqado', () => {
    expect(seccionDelCobro(fila({ type: 'FAST', merchantAccountId: 'm1' }))).toEqual({ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito' })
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

  it('🔴 r5 #1: la tarjeta de «Subir ventas fuera de TPV» (sin comercio ni sello) NO la deposita Avoqado: misma regla que el Resumen', () => {
    const importada = fila({ source: 'OTHER', externalSource: 'DASHBOARD_MANUAL' } as Partial<FilaParaSeccion>)
    expect(seccionDelCobro(importada)).toEqual({ seccion: 'OTRAS', etiqueta: 'Tarjeta de crédito' })
    // Una tarjeta de terminal vieja (sin fundsFlow) con su comercio sí.
    expect(seccionDelCobro(fila({ merchantAccountId: 'm1' })).seccion).toBe('AVOQADO')
  })

  it('🔴 r5 #3: Uber renombrado a «Reparto»: el cobro y su devolución salen en el MISMO renglón (el nombre de hoy del tipo)', () => {
    const cobro = fila({
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      externalSource: 'UBER_EATS',
      tenderTypeId: 'tu',
      tenderTypeName: 'Reparto',
    })
    const devolucion = fila({
      type: 'REFUND',
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderTypeId: 'tu',
      tenderTypeName: 'Reparto',
    })
    expect(seccionDelCobro(cobro)).toEqual({ seccion: 'OTRAS', etiqueta: 'Reparto' })
    expect(seccionDelCobro(devolucion)).toEqual({ seccion: 'OTRAS', etiqueta: 'Reparto' })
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

  it('🔴 un proveedor escrito a mano como «constructor» sale con su texto', () => {
    expect(seccionDelCobro(fila({ method: 'OTHER', externalSource: 'constructor' })).etiqueta).toBe('constructor')
  })

  it('Uber Eats sale con su nombre bonito, no «UBER_EATS»', () => {
    const uber = fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'UBER_EATS', tenderTypeName: 'Uber Eats' })
    expect(seccionDelCobro(uber)).toEqual({ seccion: 'OTRAS', etiqueta: 'Uber Eats' })
    expect(seccionDelCobro(fila({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'DIDI_FOOD' })).etiqueta).toBe(
      'DiDi Food',
    )
  })

  it('la tarjeta de otra terminal sale como el botón que tocó la cajera, también su devolución (visto en el aparato, 15-dic)', () => {
    const cobro = { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'Tarjeta (terminal externa)' }
    const esperado = { seccion: 'OTRAS', etiqueta: 'Tarjeta (otra terminal)' }
    expect(seccionDelCobro(fila(cobro))).toEqual(esperado)
    const original = { ...clip, externalSource: 'Tarjeta (terminal externa)' }
    expect(seccionDelCobro(fila({ type: 'REFUND', method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', original }))).toEqual(esperado)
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
      expect(seccionDelCobro(fila({ type: 'REFUND', merchantAccountId: 'm1' })).seccion).toBe('AVOQADO')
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

    it('🔴 r6 #2: la devolución de una liga (sin comercio propio) toma la evidencia en línea de su cobro, como el Resumen', () => {
      const liga = { method: 'CREDIT_CARD', ecommerceMerchantId: 'e1', tenderLabel: null, externalSource: null, tenderTypeName: null }
      expect(seccionDelCobro(fila({ type: 'REFUND', original: liga })).seccion).toBe('AVOQADO')
      // Devuelta con otro medio registrado (transferencia a mano): no la deposita Avoqado, aunque el cobro fuera en línea.
      expect(
        seccionDelCobro(fila({ type: 'REFUND', method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED', original: liga })).seccion,
      ).toBe('OTRAS')
      // Sólo una devolución lo toma del original: un cobro con «original» no.
      expect(seccionDelCobro(fila({ original: liga })).seccion).toBe('OTRAS')
    })

    it('🔴 r6 #8: la devolución de un pago de prueba es de prueba; en efectivo sigue en Efectivo (como el cobro)', () => {
      const prueba = { method: 'CREDIT_CARD', type: 'TEST', tenderLabel: null, externalSource: null, tenderTypeName: null }
      expect(seccionDelCobro(fila({ type: 'REFUND', original: prueba }))).toEqual({ seccion: 'OTRAS', etiqueta: 'Pago de prueba' })
      expect(seccionDelCobro(fila({ type: 'REFUND', method: 'CASH', original: { ...prueba, method: 'CASH' } })).seccion).toBe('EFECTIVO')
    })

    it('sin original (devolución sin venta) se queda con lo suyo', () => {
      expect(seccionDelCobro(fila({ type: 'REFUND', method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' })).etiqueta).toBe('Otro método')
    })
  })

  it('un método que no conoce sale con su clave, nunca vacío', () => {
    expect(seccionDelCobro(fila({ method: 'ALGO_NUEVO', fundsFlow: 'EXTERNAL_RECORDED' })).etiqueta).toBe('ALGO_NUEVO')
  })
})

describe('porOrigenDe', () => {
  const con = (f: Partial<FilaConDinero>): FilaConDinero => ({ ...fila({}), monto: 0, tips: 0, ...f })

  it('el caso del restaurante: Pago rápido y la «Tarjeta» a mano quedan separados; Uber con su nombre; efectivo primero', () => {
    const r = porOrigenDe([
      con({ type: 'FAST', merchantAccountId: 'm1', monto: 457, tips: 45.7 }),
      con({ fundsFlow: 'EXTERNAL_RECORDED', monto: 457 }),
      con({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'UBER_EATS', monto: 253 }),
      con({ method: 'CASH', fundsFlow: 'CASH_DRAWER', monto: 3725, tips: 60 }),
    ])
    expect(r).toEqual([
      { seccion: 'EFECTIVO', etiqueta: 'Efectivo', method: 'CASH', total: 3785, tips: 60 },
      { seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 502.7, tips: 45.7 },
      { seccion: 'OTRAS', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 457, tips: 0 },
      { seccion: 'OTRAS', etiqueta: 'Uber Eats', method: 'OTHER', total: 253, tips: 0 },
    ])
  })

  it('la devolución resta en el renglón de su cobro y un renglón en cero se queda (como hoy)', () => {
    const r = porOrigenDe([con({ merchantAccountId: 'm1', monto: 100 }), con({ type: 'REFUND', merchantAccountId: 'm1', monto: -100 })])
    expect(r).toEqual([{ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 0, tips: 0 }])
  })

  it('invariante: por cada método, la suma de sus renglones es la suma de sus filas, en importe y en propina', () => {
    const filas: FilaConDinero[] = []
    const metodos = ['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'OTHER', 'BANK_TRANSFER']
    const flujos = [null, 'AVOQADO_PROCESSED', 'EXTERNAL_RECORDED', 'CASH_DRAWER']
    const tipos = ['REGULAR', 'FAST', 'REFUND', 'TEST']
    for (let i = 0; i < 400; i++) {
      filas.push(
        con({
          method: metodos[i % 5],
          fundsFlow: flujos[(i * 7) % 4],
          type: tipos[(i * 3) % 4],
          tenderLabel: i % 6 === 0 ? 'Clip' : null,
          monto: ((i * 37) % 1000) / 10 - (i % 4 === 2 ? 60 : 0),
          tips: ((i * 13) % 50) / 10,
        }),
      )
    }
    const r = porOrigenDe(filas)
    for (const m of metodos) {
      const deFilas = filas.filter(f => f.method === m)
      const deRenglones = r.filter(x => x.method === m)
      const suma = (xs: number[]) => Number(xs.reduce((a, b) => a + b, 0).toFixed(2))
      expect(suma(deRenglones.map(x => x.total))).toBe(suma(deFilas.map(f => f.monto + f.tips)))
      expect(suma(deRenglones.map(x => x.tips))).toBe(suma(deFilas.map(f => f.tips)))
    }
  })
})
