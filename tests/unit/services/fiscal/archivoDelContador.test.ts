import {
  clasificarVenta,
  MOTIVOS_DEL_CONTADOR,
  productosDeLosTickets,
  resumirPorForma,
  tocaElMes,
  type FacturaDelMes,
  type LoQueSeSabe,
  type VentaDelMes,
} from '@/services/fiscal/archivoDelContador.service'
import { ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { cobradoPorForma } from '@/services/fiscal/formaDePagoGanadora'
import { mesDeCalendario } from '@/services/fiscal/globalPeriod'
import { TEXTO_EXCLUSION_GLOBAL } from '@/services/fiscal/globalPorTratamiento'

const factura = (x: Partial<FacturaDelMes> = {}): FacturaDelMes => ({
  id: 'f1',
  replacesCfdiId: null,
  status: 'STAMPED',
  cancelStatus: null,
  serie: 'A',
  folio: '7',
  uuid: 'uuid-1',
  fiscalEmisorId: 'e1',
  ...x,
})
const ticket = (porTratamiento: Record<string, number>, conceptosReales: unknown[] | null = null) =>
  ({ ok: true, orden: { porTratamiento, conceptosReales, formaPago: '01' }, motivoReales: null }) as never
const venta = (x: Partial<LoQueSeSabe> = {}): LoQueSeSabe => ({
  cobradoCents: 11600,
  devueltoCents: 0,
  individuales: [],
  globales: [],
  pertenencia: null,
  extraida: false,
  ticket: ticket({ IVA_16: 11600 }),
  ...x,
})

describe('El archivo del contador: qué pasa con cada venta', () => {
  it('sin factura ni devolución: falta facturar, con su IVA', () => {
    expect(clasificarVenta(venta())).toEqual({
      estado: 'FALTA',
      iva: [{ tasa: 'IVA_16', baseCents: 10000, ivaCents: 1600, totalCents: 11600 }],
    })
  })

  it('separa cada tasa y su suma es lo cobrado', () => {
    const { iva } = clasificarVenta(
      venta({ cobradoCents: 31133, ticket: ticket({ IVA_16: 9999, IVA_8: 5401, IVA_0: 8733, EXENTO: 7000, NO_OBJETO: 0 }) }),
    )
    expect(iva.map(i => i.tasa)).toEqual(['IVA_16', 'IVA_8', 'IVA_0', 'EXENTO'])
    expect(iva.every(i => i.baseCents + i.ivaCents === i.totalCents)).toBe(true)
    expect(iva.reduce((s, i) => s + i.totalCents, 0)).toBe(31133)
    expect(iva[2]).toEqual({ tasa: 'IVA_0', baseCents: 8733, ivaCents: 0, totalCents: 8733 })
  })

  it('con la factura del cliente: ya facturada, con su folio', () => {
    expect(clasificarVenta(venta({ individuales: [factura()] }))).toEqual({ estado: 'FACTURADA', factura: 'A-7', iva: [] })
  })

  it.each([
    ['en cancelación', factura({ status: 'CANCEL_REQUESTED', cancelStatus: 'REQUESTED' })],
    ['a medio timbrar', factura({ status: 'STAMPING' })],
  ])('con su factura %s: por revisar', (_, f) => {
    expect(clasificarVenta(venta({ individuales: [f] }))).toMatchObject({ estado: 'REVISAR', motivo: MOTIVOS_DEL_CONTADOR.FACTURA_EN_DUDA })
  })

  it('en una global de Avoqado timbrada: ya facturada; si se está cancelando, por revisar', () => {
    expect(clasificarVenta(venta({ globales: [factura({ serie: 'G' })] }))).toMatchObject({ estado: 'EN_GLOBAL', factura: 'G-7' })
    expect(clasificarVenta(venta({ globales: [factura({ status: 'CANCEL_REQUESTED' })] }))).toMatchObject({
      estado: 'REVISAR',
      motivo: MOTIVOS_DEL_CONTADOR.GLOBAL_EN_DUDA,
    })
  })

  it('sacada de la global y sin su factura: por revisar, aunque la global siga viva', () => {
    expect(clasificarVenta(venta({ extraida: true, globales: [factura()] }))).toMatchObject({ motivo: MOTIVOS_DEL_CONTADOR.YA_EXTRAIDA })
    expect(clasificarVenta(venta({ extraida: true, individuales: [factura()], globales: [factura()] })).estado).toBe('FACTURADA')
  })

  it('devuelta completa: no se factura; devuelta en parte: por revisar con los dos importes', () => {
    expect(clasificarVenta(venta({ devueltoCents: 11600 }))).toEqual({ estado: 'DEVUELTA', iva: [] })
    const parte = clasificarVenta(venta({ devueltoCents: 1600 }))
    expect(parte.estado).toBe('REVISAR')
    expect(parte.motivo).toContain('$116.00')
    expect(parte.motivo).toContain('$16.00')
    expect(parte.motivo).toContain('$100.00')
  })

  it('la que el contador ya facturó (encargos) no le falta, tampoco si se devolvió; una factura de Avoqado manda', () => {
    for (const devueltoCents of [0, 1600, 11600])
      expect(clasificarVenta(venta({ porFuera: true, vaALaGlobal: true, devueltoCents }))).toEqual({
        estado: 'FACTURADA',
        factura: 'Ya la facturó tu contador.',
        iva: [],
      })
    expect(clasificarVenta(venta({ porFuera: true, individuales: [factura()] }))).toMatchObject({ factura: 'A-7' })
    expect(clasificarVenta(venta({ porFuera: true, globales: [factura({ serie: 'G' })] }))).toMatchObject({ estado: 'EN_GLOBAL' })
  })

  it('la que se marcó antes de pagarse completa se revisa: su factura pudo ser sólo del anticipo', () => {
    const marcada = { porFuera: true, marcadaAntes: true }
    const por = (importe: string) =>
      `Ya la facturó tu contador, pero se marcó antes de pagarse completa: revisa que su factura sea por ${importe}.`
    const motivo = por('$116.00')
    const nada =
      'Ya la facturó tu contador, pero se marcó antes de pagarse completa y después se devolvió todo: revisa si hay que cancelar su factura.'
    for (const [devueltoCents, dice] of [
      [0, motivo],
      [1600, por('$100.00')],
      [11600, nada],
    ] as const)
      expect(clasificarVenta(venta({ ...marcada, devueltoCents }))).toEqual({ estado: 'REVISAR', iva: [], motivo: dice })
    expect(clasificarVenta(venta({ ...marcada, pertenencia: 'DOS_RFC' })).motivo).toBe(`${motivo} ${MOTIVOS_DEL_CONTADOR.DOS_RFC}`)
    expect(clasificarVenta(venta({ ...marcada, individuales: [factura()] })).estado).toBe('FACTURADA')
  })

  it('con varios RFC, lo que no se sabe de cuál es se revisa', () => {
    expect(clasificarVenta(venta({ pertenencia: 'SIN_RFC' }))).toMatchObject({ estado: 'REVISAR', motivo: MOTIVOS_DEL_CONTADOR.SIN_RFC })
    expect(clasificarVenta(venta({ pertenencia: 'DOS_RFC' }))).toMatchObject({ estado: 'REVISAR', motivo: MOTIVOS_DEL_CONTADOR.DOS_RFC })
  })

  it('con varios RFC, la que el contador ya facturó tampoco sale facturada en el archivo de cada uno: se revisa', () => {
    for (const pertenencia of ['SIN_RFC', 'DOS_RFC'] as const)
      for (const devueltoCents of [0, 11600])
        expect(clasificarVenta(venta({ porFuera: true, pertenencia, devueltoCents }))).toEqual({
          estado: 'REVISAR',
          iva: [],
          motivo: `Ya la facturó tu contador. ${MOTIVOS_DEL_CONTADOR[pertenencia]}`,
        })
    expect(clasificarVenta(venta({ porFuera: true, pertenencia: 'DOS_RFC', individuales: [factura()] })).estado).toBe('FACTURADA')
  })

  it('con varios RFC, la que facturó el otro no sale facturada en éste', () => {
    expect(clasificarVenta(venta({ soloEmisor: 'e1', individuales: [factura()] })).estado).toBe('FACTURADA')
    for (const x of [{ individuales: [factura()] }, { globales: [factura()] }])
      expect(clasificarVenta(venta({ soloEmisor: 'e2', ...x }))).toMatchObject({ motivo: MOTIVOS_DEL_CONTADOR.LA_FACTURO_OTRO_RFC })
  })

  it('la que Avoqado va a timbrar en su global no se le da al contador, tampoco devuelta en parte; la de 8 % sí (la global no la toma)', () => {
    const motivo = MOTIVOS_DEL_CONTADOR.VA_A_LA_GLOBAL
    expect(clasificarVenta(venta({ vaALaGlobal: true }))).toMatchObject({ estado: 'REVISAR', motivo })
    expect(clasificarVenta(venta({ vaALaGlobal: true, devueltoCents: 100 }))).toMatchObject({ estado: 'REVISAR', motivo })
    expect(clasificarVenta(venta({ vaALaGlobal: true, ticket: ticket({ IVA_8: 11600 }) })).estado).toBe('FALTA')
  })

  it('la venta de una tarjeta de regalo va aparte: se factura al usarse', () => {
    expect(clasificarVenta(venta({ ticket: { ok: false, motivo: 'TARJETA_DE_REGALO', detalle: 'x' } }))).toEqual({
      estado: 'TARJETA_DE_REGALO',
      iva: [],
    })
  })

  it.each([0, 100])(
    '🔴 con la global de Avoqado encendida, lo que hoy no puede entrar no se le deja al contador sin decirlo (devuelto %d)',
    devueltoCents => {
      const r = clasificarVenta(
        venta({ vaALaGlobal: true, devueltoCents, ticket: { ok: false, motivo: 'FORMA_DE_PAGO_SIN_DEFINIR', detalle: 'Elige su clave.' } }),
      )
      expect(r).toMatchObject({ estado: 'REVISAR', motivo: `${MOTIVOS_DEL_CONTADOR.GLOBAL_ENCENDIDA} Elige su clave.` })
    },
  )

  it('un producto con el IVA por revisar se nombra', () => {
    const detalle = `${TEXTO_EXCLUSION_GLOBAL.PRODUCTO_POR_REVISAR} («Queso»)`
    expect(clasificarVenta(venta({ ticket: { ok: false, motivo: 'PRODUCTO_POR_REVISAR', detalle } })).motivo).toMatch(
      /otra vez\. \(«Queso»\)$/,
    )
  })

  it('lo que la global no puede comprobar se revisa con su razón', () => {
    expect(clasificarVenta(venta({ ticket: { ok: false, motivo: 'NO_CUADRA', detalle: 'No cuadra.' } }))).toEqual({
      estado: 'REVISAR',
      iva: [],
      motivo: 'No cuadra.',
    })
  })

  it.each([
    'FORMA_DE_PAGO_SIN_DEFINIR',
    'PRODUCTO_POR_REVISAR',
    'DESCUENTO_SIN_REPARTO',
    'CONTRATO_DESCONOCIDO',
    'IVA_APARTE_MIXTA',
  ] as const)('%s no manda al dueño a la factura global de Avoqado: aquí la hace el contador', motivo => {
    const r = clasificarVenta(venta({ ticket: { ok: false, motivo, detalle: 'entrará a la siguiente factura global' } }))
    expect(r.estado).toBe('REVISAR')
    expect(r.motivo).toBeTruthy()
    expect(r.motivo).not.toMatch(/factura global/)
  })
})

describe('El archivo del contador: sumas', () => {
  const v = (x: Partial<VentaDelMes> & Pick<VentaDelMes, 'forma' | 'cobradoCents' | 'estado'>): VentaDelMes => ({
    orderId: 'o',
    folio: 'F',
    fecha: '2026-12-01T00:00:00.000Z',
    formas: [],
    devueltoCents: 0,
    iva: [],
    ...x,
  })

  it('por forma: cobrado = facturado + falta + por revisar; las devueltas van aparte', () => {
    const { resumen, devueltas, tarjetasDeRegalo } = resumirPorForma([
      v({ forma: '01', cobradoCents: 50000, estado: 'TARJETA_DE_REGALO' }),
      v({ forma: '04', cobradoCents: 5000, estado: 'FACTURADA' }),
      v({
        forma: '01',
        cobradoCents: 11600,
        estado: 'FALTA',
        iva: [{ tasa: 'IVA_16', baseCents: 10000, ivaCents: 1600, totalCents: 11600 }],
      }),
      v({ forma: '01', cobradoCents: 1160, estado: 'FALTA', iva: [{ tasa: 'IVA_16', baseCents: 1000, ivaCents: 160, totalCents: 1160 }] }),
      v({ forma: '01', cobradoCents: 700, estado: 'REVISAR' }),
      v({ forma: '01', cobradoCents: 300, estado: 'EN_GLOBAL' }),
      v({ forma: '01', cobradoCents: 999, estado: 'DEVUELTA' }),
    ])
    expect(resumen.map(r => r.forma)).toEqual(['01', '04'])
    expect(resumen[0]).toEqual({
      forma: '01',
      ventas: 4,
      faltan: 2,
      cobradoCents: 13760,
      facturadoCents: 300,
      faltaCents: 12760,
      revisarCents: 700,
      iva: { IVA_16: { baseCents: 11000, ivaCents: 1760, totalCents: 12760 } },
    })
    for (const r of resumen) expect(r.facturadoCents + r.faltaCents + r.revisarCents).toBe(r.cobradoCents)
    expect(devueltas).toEqual({ ventas: 1, cents: 999 })
    expect(tarjetasDeRegalo).toEqual({ ventas: 1, cents: 50000 })
  })

  it('los productos suman lo que falta en cada tasa, con el redondeo y el importe libre sin nombre', () => {
    const c = (x: object) => ({
      orderItemId: 'i',
      productId: 'p',
      cantidad: 1,
      descuentoCents: 0,
      ivaIncluido: true,
      tratamiento: 'IVA_16',
      ...x,
    })
    const productos = productosDeLosTickets([
      ticket({ IVA_16: 9001, IVA_0: 2000 }, [
        c({ descripcion: 'Té', precio: '50', cantidad: 2, descuentoCents: 1000 }),
        c({ descripcion: 'Pan', precio: '20', tratamiento: 'IVA_0' }),
      ]),
      ticket({ IVA_16: 5000 }, [c({ descripcion: 'Té', precio: '50' })]),
      ticket({ IVA_16: 1160 }, [c({ descripcion: 'Té', precio: '10', ivaIncluido: false })]),
      ticket({ IVA_16: 300 }, null),
    ])
    expect(productos).toEqual([
      { nombre: 'Té', tasa: 'IVA_16', cantidad: 4, totalCents: 15160 },
      { nombre: 'Pan', tasa: 'IVA_0', cantidad: 1, totalCents: 2000 },
      { nombre: null, tasa: 'IVA_16', cantidad: 0, totalCents: 301 },
    ])
  })

  it('lo cobrado con cada forma, de mayor a menor', () => {
    expect(
      cobradoPorForma([
        { method: 'CASH', amount: 40 },
        { method: 'CREDIT_CARD', amount: 50 },
        { method: 'CASH', amount: 20 },
      ]),
    ).toEqual([
      { forma: '01', cents: 6000 },
      { forma: '04', cents: 5000 },
    ])
  })
})

describe('El archivo del contador: piezas de la global', () => {
  it('el mes corre en la zona del negocio y diciembre termina en enero', () => {
    expect(mesDeCalendario('2026-12', 'America/Mexico_City')).toEqual({
      periodStart: new Date('2026-12-01T06:00:00Z'),
      periodEnd: new Date('2027-01-01T06:00:00Z'),
      zona: 'America/Mexico_City',
    })
    expect(mesDeCalendario('2026-12', 'America/Tijuana').periodEnd).toEqual(new Date('2027-01-01T08:00:00Z'))
  })

  it.each([
    ['mensual de ese mes', { periodicidad: '04', meses: '10', anio: 2026 }, true],
    ['mensual de otro mes', { periodicidad: '04', meses: '09', anio: 2026 }, false],
    ['bimestral que lo trae', { periodicidad: '05', meses: '17', anio: 2026 }, true],
    ['semanal que empezó el mes anterior', { periodicidad: '02', meses: '09', anio: 2026 }, true],
    ['semanal de dos meses antes', { periodicidad: '02', meses: '08', anio: 2026 }, false],
    ['diaria del mes anterior', { periodicidad: '01', meses: '09', anio: 2026 }, false],
    ['diaria de ese mes', { periodicidad: '01', meses: '10', anio: 2026 }, true],
    ['sin periodo legible', null, true],
  ])('una global sin registro de sus ventas, %s', (_, globalPeriod, toca) => {
    const { periodStart, periodEnd } = mesDeCalendario('2026-10', 'America/Mexico_City')
    expect(tocaElMes({ entrada: null, globalPeriod, idempotencyKey: null }, '2026-10', periodStart, periodEnd)).toBe(toca)
  })

  it('el 8 % sólo pasa con `conOcho`: la global de Avoqado lo sigue dejando fuera', () => {
    const orden = {
      id: 'o1',
      orderNumber: 'F1',
      subtotal: 108,
      taxAmount: 0,
      total: 108,
      discountAmount: 0,
      contratoDePrecio: 'IVA_INCLUIDO',
      payments: [{ id: 'p1', method: 'CASH', amount: 108, type: 'REGULAR' }],
      items: [
        {
          id: 'i1',
          productName: 'Pan',
          quantity: 1,
          unitPrice: 108,
          discountAmount: 0,
          taxAmount: 0,
          total: 108,
          ivaTratamiento: 'IVA_8',
          modifiers: [],
        },
      ],
    } as never
    expect(ticketParaGlobal(orden)).toMatchObject({ ok: false, motivo: 'OCHO_SIN_REGLA' })
    expect(ticketParaGlobal(orden, { conOcho: true })).toMatchObject({ ok: true, orden: { porTratamiento: { IVA_8: 10800 } } })
  })
})
