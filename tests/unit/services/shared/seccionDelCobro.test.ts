import { seccionDelCobro, type FilaParaSeccion } from '../../../../src/services/shared/seccionDelCobro'

// hz:80ad6cb1:D1 — el corte separado: una fila (cobro o devolución) se clasifica por SUS propias columnas.
const fila = (f: Partial<FilaParaSeccion>): FilaParaSeccion => ({
  method: 'CREDIT_CARD',
  source: 'TPV',
  fundsFlow: null,
  tenderTypeId: null,
  tenderCountsAsCash: null,
  tenderLabel: null,
  externalSource: null,
  systemKind: null,
  esMaquina: false,
  esDevolucion: false,
  original: null,
  ...f,
})

describe('seccionDelCobro', () => {
  it('el Pago rápido de la N86 (tarjeta, TPV, sin fundsFlow) es de la terminal', () => {
    expect(seccionDelCobro(fila({}))).toEqual({ seccion: 'TERMINAL', etiqueta: 'Tarjeta de crédito', destino: null })
  })

  it('la tarjeta de la terminal ya sellada AVOQADO_PROCESSED también; débito con su nombre', () => {
    expect(seccionDelCobro(fila({ method: 'DEBIT_CARD', fundsFlow: 'AVOQADO_PROCESSED' }))).toEqual({
      seccion: 'TERMINAL',
      etiqueta: 'Tarjeta de débito',
      destino: null,
    })
  })

  it('«Tarjeta de crédito» registrada a mano en la caja es de MANO, aunque venga del POS', () => {
    expect(seccionDelCobro(fila({ source: 'POS', fundsFlow: 'EXTERNAL_RECORDED' })).seccion).toBe('MANO')
    expect(seccionDelCobro(fila({ source: 'TPV', fundsFlow: 'EXTERNAL_RECORDED' })).seccion).toBe('MANO')
  })

  it('una forma de pago propia sale con su nombre, nunca «Otros»', () => {
    expect(
      seccionDelCobro(fila({ method: 'OTHER', source: 'POS', tenderTypeId: 't1', tenderLabel: 'Clip', fundsFlow: 'EXTERNAL_RECORDED' })),
    ).toEqual({ seccion: 'MANO', etiqueta: 'Clip', destino: null })
    expect(seccionDelCobro(fila({ method: 'OTHER', source: 'OTHER', externalSource: 'Terminal Clip' })).etiqueta).toBe('Terminal Clip')
  })

  it('la liga de pago es EN LÍNEA, y una transferencia en línea no sale como tarjeta', () => {
    expect(seccionDelCobro(fila({ source: 'WEB', fundsFlow: 'AVOQADO_PROCESSED' }))).toEqual({
      seccion: 'EN_LINEA',
      etiqueta: 'Tarjeta de crédito',
      destino: null,
    })
    expect(seccionDelCobro(fila({ source: 'WEB', method: 'BANK_TRANSFER', fundsFlow: 'AVOQADO_PROCESSED' })).etiqueta).toBe('Transferencia')
    expect(seccionDelCobro(fila({ source: 'QR' })).seccion).toBe('EN_LINEA')
    expect(seccionDelCobro(fila({ source: 'SDK' })).seccion).toBe('EN_LINEA')
  })

  it('Uber Eats por la integración es PLATAFORMA con su nombre bonito, no «UBER_EATS»', () => {
    expect(
      seccionDelCobro(fila({ method: 'OTHER', source: 'DELIVERY_PLATFORM', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'UBER_EATS' })),
    ).toEqual({ seccion: 'PLATAFORMA', etiqueta: 'Uber Eats', destino: null })
    expect(seccionDelCobro(fila({ method: 'OTHER', source: 'DELIVERY_PLATFORM', externalSource: 'DIDI_FOOD' })).etiqueta).toBe('DiDi Food')
    expect(seccionDelCobro(fila({ method: 'OTHER', source: 'DELIVERY_PLATFORM', tenderLabel: 'Mi reparto' })).etiqueta).toBe('Mi reparto')
  })

  it('el pago de prueba del panel no se acredita a la terminal ni a línea: es de MANO', () => {
    expect(seccionDelCobro(fila({ source: 'DASHBOARD_TEST' })).seccion).toBe('MANO')
  })

  it('tarjeta de regalo, saldo a favor y crédito de cambio son SALDO, aunque sean EXTERNAL_RECORDED', () => {
    for (const systemKind of ['GIFT_CARD', 'STORE_CREDIT', 'EXCHANGE_CREDIT']) {
      const r = seccionDelCobro(
        fila({
          method: 'OTHER',
          source: 'POS',
          fundsFlow: 'EXTERNAL_RECORDED',
          tenderTypeId: 't',
          tenderLabel: 'Tarjeta de regalo',
          systemKind,
        }),
      )
      expect(r.seccion).toBe('SALDO')
      expect(r.etiqueta).toBe('Tarjeta de regalo')
    }
  })

  it('efectivo de la gaveta y de la máquina, con su destino', () => {
    expect(seccionDelCobro(fila({ method: 'CASH', source: 'POS', fundsFlow: 'CASH_DRAWER' }))).toEqual({
      seccion: 'EFECTIVO',
      etiqueta: 'Efectivo',
      destino: 'GAVETA',
    })
    expect(seccionDelCobro(fila({ method: 'CASH', source: 'POS', esMaquina: true }))).toEqual({
      seccion: 'EFECTIVO',
      etiqueta: 'Efectivo · máquina',
      destino: 'MAQUINA',
    })
    // Un tipo propio que cuenta como efectivo físico va a la gaveta.
    expect(seccionDelCobro(fila({ method: 'OTHER', source: 'POS', tenderCountsAsCash: true, tenderLabel: 'Vales' })).destino).toBe('GAVETA')
  })

  it('la población de la foto manda sobre las columnas (gaveta y máquina salen de sus propias consultas)', () => {
    expect(seccionDelCobro(fila({ method: 'CASH', source: 'POS' }), { efectivo: 'MAQUINA' }).destino).toBe('MAQUINA')
    expect(seccionDelCobro(fila({ method: 'CREDIT_CARD', source: 'TPV' }), { efectivo: 'GAVETA' }).seccion).toBe('EFECTIVO')
    // `efectivo: null` (consulta «los demás») nunca la manda a efectivo.
    expect(seccionDelCobro(fila({ method: 'CASH', source: 'POS' }), { efectivo: null }).seccion).toBe('MANO')
  })

  describe('devoluciones: por SUS columnas, no por las del cobro', () => {
    it('la devolución de un cobro de la máquina hecha desde la gaveta resta en la gaveta', () => {
      expect(
        seccionDelCobro(
          fila({
            method: 'CASH',
            source: 'POS',
            fundsFlow: 'CASH_DRAWER',
            esDevolucion: true,
            original: { method: 'CASH', tenderLabel: null, externalSource: null },
          }),
        ).destino,
      ).toBe('GAVETA')
    })

    it('la devolución de la terminal resta en la terminal', () => {
      expect(seccionDelCobro(fila({ esDevolucion: true })).seccion).toBe('TERMINAL')
    })

    it('«Clip» devuelto por el mismo medio, sin etiqueta propia, toma la del cobro original', () => {
      expect(
        seccionDelCobro(
          fila({
            method: 'OTHER',
            source: 'OTHER',
            esDevolucion: true,
            original: { method: 'OTHER', tenderLabel: null, externalSource: 'Clip' },
          }),
        ).etiqueta,
      ).toBe('Clip')
    })

    it('con otro método no hereda la etiqueta del original', () => {
      expect(
        seccionDelCobro(
          fila({
            method: 'BANK_TRANSFER',
            source: 'OTHER',
            esDevolucion: true,
            original: { method: 'OTHER', tenderLabel: null, externalSource: 'Clip' },
          }),
        ).etiqueta,
      ).toBe('Transferencia')
    })

    it('sin original (devolución sin venta) se queda con lo suyo', () => {
      expect(seccionDelCobro(fila({ method: 'OTHER', source: 'OTHER', esDevolucion: true })).etiqueta).toBe('Otro método')
    })
  })

  it('un método que no conoce sale con su clave, nunca vacío', () => {
    expect(seccionDelCobro(fila({ method: 'ALGO_NUEVO', source: 'OTHER' })).etiqueta).toBe('ALGO_NUEVO')
  })
})
