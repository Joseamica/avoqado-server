// D11 (videos de Facturación, 5-nov): el cargador dice POR QUÉ una venta no se puede facturar, sin cambiar lo que devuelve.
// Antes, una venta cobrada con un comercio sin configuración fiscal caía en un texto genérico que hablaba de efectivo.
import { Prisma } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: { findUnique: jest.fn() },
    merchantFiscalConfig: { findUnique: jest.fn() },
    merchantAccount: { findUnique: jest.fn() },
    ecommerceMerchant: { findUnique: jest.fn() },
    fiscalEmisor: { findMany: jest.fn().mockResolvedValue([]) },
    orderDiscount: { findMany: jest.fn() },
  },
}))
jest.mock('../../../../src/config/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

import prisma from '../../../../src/utils/prismaClient'
import { loadOrderForCfdiFromDb, MOTIVO_TODO_CORTESIA, type MotivoNoFacturable } from '../../../../src/services/fiscal/cfdi.service'
import { SELECT_CLAVE_SAT } from '@/services/fiscal/formaDePagoGanadora'

const D = (n: number) => new Prisma.Decimal(n)
const orderMock = prisma.order.findUnique as jest.Mock
const cfgMock = prisma.merchantFiscalConfig.findUnique as jest.Mock
const maMock = (prisma as any).merchantAccount.findUnique as jest.Mock
const ecMock = (prisma as any).ecommerceMerchant.findUnique as jest.Mock
const emisorMock = (prisma as any).fiscalEmisor.findMany as jest.Mock

const tarjeta = { method: 'CREDIT_CARD', merchantAccountId: 'm1', ecommerceMerchantId: null, amount: D(116), type: 'REGULAR' }
const transferencia = { method: 'BANK_TRANSFER', merchantAccountId: null, ecommerceMerchantId: null, amount: D(116), type: 'REGULAR' }
const efectivo = { ...transferencia, method: 'CASH' }

function anOrder(over: Record<string, any> = {}) {
  return {
    venueId: 'venueB',
    subtotal: D(100),
    taxAmount: D(16),
    total: D(116),
    tipAmount: D(0),
    discountAmount: D(0),
    venue: { slug: 'demo', type: 'RESTAURANT' },
    payments: [tarjeta],
    items: [
      {
        productName: 'X',
        quantity: 1,
        unitPrice: D(100),
        discountAmount: D(0),
        total: D(100),
        weightQuantity: null,
        modifiers: [],
        product: { satProductKey: '90101500', satUnitKey: 'E48', objetoImp: '02', taxRate: D(0.16), category: null },
      },
    ],
    ...over,
  }
}
const EMISOR = {
  id: 'e1',
  venueId: 'venueB',
  provider: 'FACTURAPI',
  providerKeyEnc: null,
  csdStatus: 'ACTIVE',
  serie: 'F',
  invoiceCashSales: false,
}
const unEmisor = (over: Record<string, any> = {}) => ({
  ...EMISOR,
  merchantConfigs: [{ facturacionEnabled: true, autofacturaEnabled: true }],
  ...over,
})

/** Carga con `explicar` y regresa lo que devolvió el cargador y el motivo que dio. */
async function cargar(opts: { permitirEfectivo?: boolean } = { permitirEfectivo: true }) {
  let motivo: MotivoNoFacturable | undefined
  const bundle = await loadOrderForCfdiFromDb('o1', { ...opts, explicar: m => (motivo = m) })
  return { bundle, motivo }
}

const sinEfectivo = (m?: MotivoNoFacturable) => expect(m?.texto ?? '').not.toMatch(/efectivo/i)

beforeEach(() => {
  jest.clearAllMocks()
  emisorMock.mockResolvedValue([])
})

describe('loadOrderForCfdiFromDb · por qué no se factura (D11)', () => {
  it('🔴 el caso del video: cobro con un comercio SIN configuración fiscal ⇒ lo dice con su nombre y dónde se arregla, sin efectivo', async () => {
    orderMock.mockResolvedValue(anOrder())
    cfgMock.mockResolvedValue(null)
    maMock.mockResolvedValue({ displayName: 'Terminal mostrador', alias: null })
    const { bundle, motivo } = await cargar()
    expect(bundle).toBeNull()
    expect(motivo?.code).toBe('COMERCIO_SIN_CONFIGURAR')
    expect(motivo?.texto).toContain('«Terminal mostrador»')
    expect(motivo?.texto).toContain('Facturación › Configuración')
    sinEfectivo(motivo)
  })

  it('comercio en línea sin configuración ⇒ usa el nombre del canal', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [{ ...tarjeta, merchantAccountId: null, ecommerceMerchantId: 'ec1' }] }))
    cfgMock.mockResolvedValue(null)
    ecMock.mockResolvedValue({ channelName: 'Web Principal' })
    const { motivo } = await cargar()
    expect(motivo?.code).toBe('COMERCIO_SIN_CONFIGURAR')
    expect(motivo?.texto).toContain('«Web Principal»')
  })

  it('comercio con la facturación APAGADA ⇒ el bundle sale igual (403 de siempre) y el motivo lo nombra', async () => {
    orderMock.mockResolvedValue(anOrder())
    cfgMock.mockResolvedValue({ facturacionEnabled: false, autofacturaEnabled: false, fiscalEmisor: EMISOR })
    maMock.mockResolvedValue({ displayName: null, alias: 'PAX 1' })
    const { bundle, motivo } = await cargar()
    expect(bundle).not.toBeNull()
    expect(bundle!.facturacionEnabled).toBe(false)
    expect(motivo?.code).toBe('FACTURACION_APAGADA')
    expect(motivo?.texto).toContain('«PAX 1»')
    sinEfectivo(motivo)
  })

  it('el RFC del comercio es de otra sucursal ⇒ motivo propio', async () => {
    orderMock.mockResolvedValue(anOrder())
    cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: { ...EMISOR, venueId: 'venueA' } })
    const { bundle, motivo } = await cargar()
    expect(bundle).toBeNull()
    expect(motivo?.code).toBe('RFC_DE_OTRA_SUCURSAL')
  })

  it('la venta no existe ⇒ VENTA_NO_ENCONTRADA', async () => {
    orderMock.mockResolvedValue(null)
    expect((await cargar()).motivo?.code).toBe('VENTA_NO_ENCONTRADA')
  })

  it('sin ningún cobro completado ⇒ SIN_COBRO', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [] }))
    expect((await cargar()).motivo?.code).toBe('SIN_COBRO')
  })

  // hz:a5bfc2b4:D1: un pedido que su paquete cubrió completo se cierra pagado sin ningún cobro: no falta cobrarlo, no hay qué facturar.
  it('🔴 pagada en $0 y sin cobros ⇒ SIN_IMPORTE, no «cóbrala primero»', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [], total: D(0), paymentStatus: 'PAID' }))
    const { bundle, motivo } = await cargar()
    expect(bundle).toBeNull()
    expect(motivo).toEqual({ code: 'SIN_IMPORTE', texto: MOTIVO_TODO_CORTESIA, venueId: 'venueB' })
  })

  it.each([
    ['en $0 pero sin pagar', { total: D(0), paymentStatus: 'PENDING' }],
    ['pagada con importe y sin cobros', { total: D(116), paymentStatus: 'PAID' }],
  ])('%s ⇒ sigue en SIN_COBRO', async (_caso, over) => {
    orderMock.mockResolvedValue(anOrder({ payments: [], ...over }))
    expect((await cargar()).motivo?.code).toBe('SIN_COBRO')
  })

  describe('venta sin terminal', () => {
    it('el negocio sin RFC ⇒ SIN_EMISOR', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
      const { motivo } = await cargar()
      expect(motivo?.code).toBe('SIN_EMISOR')
      sinEfectivo(motivo)
    })

    it('dos RFC ⇒ VARIOS_RFC, sin hablar de efectivo', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
      emisorMock.mockResolvedValue([unEmisor(), unEmisor({ id: 'e2' })])
      const { motivo } = await cargar()
      expect(motivo?.code).toBe('VARIOS_RFC')
      sinEfectivo(motivo)
    })

    it('un tipo de pago sin dueño fiscal (vales, plataformas) ⇒ PAGO_SIN_RFC', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER' }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).motivo?.code).toBe('PAGO_SIN_RFC')
    })

    // hz:e1c9f36f:D4: la pantalla «Formas de pago» promete que, con una forma del SAT asignada, la venta sí se factura.
    it('🔴 un tipo de pago propio CON forma del SAT (Rappi → 31) y un solo RFC ⇒ se factura con esa forma', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: '31' }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      const { bundle, motivo } = await cargar()
      expect(motivo).toBeUndefined()
      expect(bundle).toMatchObject({ paymentMethod: 'OTHER', tenderSatFormaPago: '31', emisor: { id: 'e1' } })
    })

    const rappi = (satFormaPago: string | null) => ({ tenderType: { name: 'Rappi', systemKind: null, satFormaPago } })

    it('🔴 el cobro nació sin forma pero el dueño ya la eligió en «Formas de pago» ⇒ se factura con la de hoy', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: null, ...rappi('31') }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject({ paymentMethod: 'OTHER', tenderSatFormaPago: '31' })
    })

    it('la forma congelada en el cobro manda sobre la que el tipo de pago tiene hoy', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: '03', ...rappi('31') }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject({ tenderSatFormaPago: '03' })
    })

    // hz:e1c9f36f:D4: nadie escribe la 31 por el dueño; se LEE así mientras él no elija otra (lo que enseña «Formas de pago» sale de la misma función).
    it.each([
      ['rappi', {}, '31'],
      ['uber eats', {}, '31'],
      ['didi food', {}, '31'],
      ['rappi', { satFormaPago: '04' }, '04'],
    ])('🔴 «%s» %j ⇒ se factura con %s aunque nadie le haya puesto clave', async (normalizedName, cambio, esperada) => {
      const tenderType = {
        name: normalizedName,
        normalizedName,
        systemKind: null,
        satFormaPago: null,
        countsAsPhysicalCash: false,
        ...cambio,
      }
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: null, tenderType }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject({ paymentMethod: 'OTHER', tenderSatFormaPago: esperada })
      const select = orderMock.mock.calls[0][0].select.payments.select
      expect(select).toMatchObject({ tenderCountsAsCash: true, tenderType: { select: SELECT_CLAVE_SAT } })
    })

    // Codex r6 #3: «Rappi» puesto para billetes (cajón, 01) también lo usa la integración: lo que el cliente pagó en la app salía como efectivo.
    it.each([
      ['entra al cajón, con 01', { satFormaPago: '01', countsAsPhysicalCash: true }, 'rappi', '31'],
      ['trae 01 sin cajón', { satFormaPago: '01' }, 'uber_eats', '31'],
      ['entra al cajón, sin clave', { countsAsPhysicalCash: true }, 'didi_food', '31'],
      ['se llama distinto y no tiene clave', { name: 'Rappi pedidos', normalizedName: 'rappi pedidos' }, 'rappi', '31'],
      ['trae otra clave del dueño', { satFormaPago: '04' }, 'rappi', '04'],
      ['entra al cajón, con 01, y lo cobró la caja', { satFormaPago: '01', countsAsPhysicalCash: true }, null, '01'],
    ])('🔴 lo que cobró la app lo dice el cobro y nunca es efectivo: «Rappi» %s', async (_n, cambio, processor, esperada) => {
      const tenderType = {
        name: 'Rappi',
        normalizedName: 'rappi',
        systemKind: null,
        satFormaPago: null,
        countsAsPhysicalCash: false,
        ...cambio,
      }
      orderMock.mockResolvedValue(
        anOrder({ payments: [{ ...transferencia, method: 'OTHER', processor, tenderSatFormaPago: null, tenderType }] }),
      )
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject({ paymentMethod: 'OTHER', tenderSatFormaPago: esperada })
      expect(orderMock.mock.calls[0][0].select.payments.select).toMatchObject({ processor: true })
    })

    it.each([
      ['entra al cajón hoy', { countsAsPhysicalCash: true }, false],
      ['entró al cajón cuando se cobró', {}, true],
      ['entró al cajón cuando se cobró, aunque hoy diga 31', { satFormaPago: '31' }, true],
      ['no es exactamente la app', { normalizedName: 'rappicard' }, false],
    ])('🔴 «Rappi» que %s ⇒ no se factura con 31', async (_n, cambio, tenderCountsAsCash) => {
      const tenderType = {
        name: 'Rappi',
        normalizedName: 'rappi',
        systemKind: null,
        satFormaPago: null,
        countsAsPhysicalCash: false,
        ...cambio,
      }
      orderMock.mockResolvedValue(
        anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: null, tenderCountsAsCash, tenderType }] }),
      )
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).motivo?.code).toBe('FORMA_DE_PAGO_SIN_SAT')
    })

    // Codex r3 #5: la global toma la forma de mayor importe; la individual pedía clave también al abono chico.
    it.each([
      ['la app fue más', 80, 20, { tenderSatFormaPago: '31' }],
      ['el vale fue más', 20, 80, null],
    ])('🔴 app + vale sin clave, sin terminal (%s) ⇒ sólo se detiene si al de mayor importe le falta', async (_n, app, vale, esperado) => {
      orderMock.mockResolvedValue(
        anOrder({
          payments: [
            { ...transferencia, method: 'OTHER', amount: D(app), tenderSatFormaPago: null, ...rappi('31') },
            {
              ...transferencia,
              method: 'OTHER',
              amount: D(vale),
              tenderSatFormaPago: null,
              tenderType: { name: 'Vale', systemKind: null, satFormaPago: null },
            },
          ],
        }),
      )
      emisorMock.mockResolvedValue([unEmisor()])
      const { bundle, motivo } = await cargar()
      if (esperado) expect(bundle).toMatchObject(esperado)
      else expect(motivo).toMatchObject({ code: 'FORMA_DE_PAGO_SIN_SAT', texto: expect.stringContaining('«Vale»') })
    })

    // Codex r4 #5: el aviso nombraba el cobro más reciente; configurarlo no destrababa la factura.
    it.each([
      ['sin terminal', transferencia],
      ['con una parte en la terminal (Codex r5 #4)', tarjeta],
    ])('🔴 con dos tipos sin clave, el aviso nombra al que suma más, no al último que se cobró: %s', async (_n, otro) => {
      const propio = (name: string, importe: number) => ({
        ...transferencia,
        method: 'OTHER',
        amount: D(importe),
        tenderSatFormaPago: null,
        tenderType: { name, systemKind: null, satFormaPago: null },
      })
      // Del más reciente al más viejo, como los entrega la consulta. «Uber» suma 60 en dos cobros.
      orderMock.mockResolvedValue(
        anOrder({ payments: [propio('Vale', 31), { ...otro, amount: D(25) }, propio('Uber', 30), propio('Uber', 30)] }),
      )
      emisorMock.mockResolvedValue([unEmisor()])
      cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: EMISOR })
      expect((await cargar()).motivo?.texto).toContain('«Uber»')
    })

    // Codex r4 #3: el interruptor «Facturar ventas en efectivo» sólo miraba el método CASH; un tipo propio que entra al cajón llega como OTHER.
    it.each([
      ['apagado', false, false, 'AUTOFACTURA_NO_DISPONIBLE'],
      ['apagado, la emite el personal', false, true, undefined],
      ['prendido', true, false, undefined],
    ])(
      '🔴 «Rappi efectivo» (01, entró al cajón) sigue «Facturar ventas en efectivo»: %s',
      async (_n, invoiceCashSales, permitirEfectivo, code) => {
        const tenderType = { name: 'Rappi efectivo', systemKind: null, satFormaPago: '01', countsAsPhysicalCash: true }
        orderMock.mockResolvedValue(
          anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: '01', tenderCountsAsCash: true, tenderType }] }),
        )
        emisorMock.mockResolvedValue([unEmisor({ invoiceCashSales })])
        expect((await cargar({ permitirEfectivo })).motivo?.code).toBe(code)
      },
    )

    it.each([
      ['Uber', true],
      ['UBER', true],
      ['Didi', true],
      ['Vale de despensa', false],
      ['Clip', false],
      ['Rappi efectivo', false],
    ])('sin forma del SAT, a «%s» se le sugiere la 31: %s (sólo las apps de pedidos cobran por el negocio)', async (name, sugiere) => {
      const tenderType = { name, systemKind: null, satFormaPago: null }
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: null, tenderType }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      const { motivo } = await cargar()
      expect(motivo?.texto).toContain(name)
      expect(motivo?.texto.includes('«31 — Intermediario de pagos»')).toBe(sugiere)
    })

    it('🔴 un tipo de pago propio SIN forma del SAT ⇒ dice cuál es y dónde se elige', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: null, ...rappi(null) }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      const { bundle, motivo } = await cargar()
      expect(bundle).toBeNull()
      expect(motivo?.code).toBe('FORMA_DE_PAGO_SIN_SAT')
      expect(motivo?.texto).toContain('«Rappi»')
      expect(motivo?.texto).toContain('Configuración › Formas de pago')
      sinEfectivo(motivo)
    })

    it('🔴 Rappi cobrado en EFECTIVO por el negocio (cobro ligado al tipo «Rappi») ⇒ sigue en efectivo, nunca con la forma del canal', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...efectivo, tenderSatFormaPago: null, ...rappi('31') }] }))
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject({ paymentMethod: 'CASH', tenderSatFormaPago: null })
    })

    it.each([
      ['la app pagó más', 90, 26, { paymentMethod: 'OTHER', tenderSatFormaPago: '31' }],
      ['el efectivo fue más', 26, 90, { paymentMethod: 'CASH', tenderSatFormaPago: null }],
    ])('pedido pagado en parte en la app y en parte en efectivo (%s) ⇒ la forma de mayor importe', async (_n, app, caja, esperado) => {
      orderMock.mockResolvedValue(
        anOrder({
          payments: [
            { ...efectivo, amount: D(caja) },
            { ...transferencia, method: 'OTHER', amount: D(app), tenderSatFormaPago: '31', ...rappi('31') },
          ],
        }),
      )
      emisorMock.mockResolvedValue([unEmisor()])
      expect((await cargar()).bundle).toMatchObject(esperado)
    })

    it('un tipo de pago propio CON forma del SAT y dos RFC ⇒ no se adivina', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...transferencia, method: 'OTHER', tenderSatFormaPago: '31' }] }))
      emisorMock.mockResolvedValue([unEmisor(), unEmisor({ id: 'e2' })])
      expect((await cargar()).motivo?.code).toBe('VARIOS_RFC')
    })

    it('autofactura con efectivo y el interruptor apagado ⇒ motivo que nunca habla de efectivo', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
      emisorMock.mockResolvedValue([unEmisor()])
      const { bundle, motivo } = await cargar({})
      expect(bundle).toBeNull()
      expect(motivo?.code).toBe('AUTOFACTURA_NO_DISPONIBLE')
      sinEfectivo(motivo)
    })

    it('el RFC tiene comercios pero todos apagados ⇒ SIN_COMERCIO_ENCENDIDO', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [{ facturacionEnabled: false, autofacturaEnabled: false }] })])
      const { bundle, motivo } = await cargar()
      expect(bundle!.facturacionEnabled).toBe(false)
      expect(motivo?.code).toBe('SIN_COMERCIO_ENCENDIDO')
      sinEfectivo(motivo)
    })

    // D11 opción A (founder, 5-nov): «el RFC basta». Un RFC con CSD y NINGÚN comercio ligado factura sus ventas sin terminal desde el panel;
    // la autofactura del cliente sigue apagada (no hay dónde prenderla). Aplica aunque el negocio tenga comercios SIN ligar a un RFC.
    it.each([
      ['efectivo', efectivo],
      ['transferencia', transferencia],
      ['tarjeta de otra terminal', { ...transferencia, method: 'CREDIT_CARD' }],
    ])('A: RFC sin ningún comercio ligado ⇒ el personal factura (%s), sin motivo; autofactura apagada', async (_n, pago) => {
      orderMock.mockResolvedValue(anOrder({ payments: [pago] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [] })])
      const { bundle, motivo } = await cargar()
      expect(bundle!.facturacionEnabled).toBe(true)
      expect(bundle!.autofacturaEnabled).toBe(false)
      expect(motivo).toBeUndefined()
    })

    it('A: la autofactura del cliente de esa venta (efectivo con el interruptor del RFC encendido) sigue sin ofrecerse', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], invoiceCashSales: true })])
      const bundle = await loadOrderForCfdiFromDb('o1')
      expect(bundle!.facturacionEnabled).toBe(true)
      expect(bundle!.autofacturaEnabled).toBe(false)
    })

    it('A: con comercios ligados TODOS apagados la regla no cambia ⇒ apagada y SIN_COMERCIO_ENCENDIDO', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [{ facturacionEnabled: false, autofacturaEnabled: true }] })])
      const { bundle, motivo } = await cargar()
      expect(bundle!.facturacionEnabled).toBe(false)
      expect(motivo?.code).toBe('SIN_COMERCIO_ENCENDIDO')
    })

    // hz:b0c28cec:D3 (3-dic): el interruptor del RFC «autofactura sin comercio» prende la autofactura del QR sólo cuando el RFC NO tiene
    // ningún comercio ligado. Con comercios, la heredan de ellos como siempre. El efectivo sigue pidiendo «Facturar ventas en efectivo».
    describe('D3 · autofactura de un RFC sin comercios', () => {
      it.each([
        ['transferencia', transferencia],
        ['tarjeta de otra terminal', { ...transferencia, method: 'CREDIT_CARD' }],
      ])('prendido y RFC sin comercios ⇒ el cliente se factura solo (%s)', async (_n, pago) => {
        orderMock.mockResolvedValue(anOrder({ payments: [pago] }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true })])
        const bundle = await loadOrderForCfdiFromDb('o1')
        expect(bundle!.facturacionEnabled).toBe(true)
        expect(bundle!.autofacturaEnabled).toBe(true)
        // Marca el camino donde aplican la regla del mes y del CSD vencido (`autofacturaDelTicket.ts`).
        expect(bundle!.rfcSinComercio).toBe(true)
      })

      it('apagado (de fábrica) ⇒ no', async () => {
        orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: false })])
        const bundle = await loadOrderForCfdiFromDb('o1')
        expect(bundle!.autofacturaEnabled).toBe(false)
      })

      it.each([
        ['comercio con autofactura apagada', [{ facturacionEnabled: true, autofacturaEnabled: false }], false],
        ['comercio con autofactura prendida', [{ facturacionEnabled: true, autofacturaEnabled: true }], true],
        ['comercio apagado', [{ facturacionEnabled: false, autofacturaEnabled: true }], false],
      ])(
        'con comercios ligados manda lo de los comercios, como hoy (%s), aunque el interruptor del RFC esté prendido',
        async (_n, cfgs, esperado) => {
          orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
          for (const autofacturaSinComercio of [true, false]) {
            emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: cfgs, autofacturaSinComercio })])
            const bundle = await loadOrderForCfdiFromDb('o1')
            expect(bundle!.autofacturaEnabled).toBe(esperado)
            // Con comercio no se marca: el QR, el «…y factura» y el timbrado quedan como antes.
            expect(bundle?.rfcSinComercio).toBeUndefined()
          }
        },
      )

      it('efectivo sin «Facturar ventas en efectivo» ⇒ no se ofrece (AUTOFACTURA_NO_DISPONIBLE), aunque esté prendido', async () => {
        orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true, invoiceCashSales: false })])
        const { bundle, motivo } = await cargar({})
        expect(bundle).toBeNull()
        expect(motivo?.code).toBe('AUTOFACTURA_NO_DISPONIBLE')
      })

      it('efectivo con «Facturar ventas en efectivo» ⇒ sí', async () => {
        orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true, invoiceCashSales: true })])
        const bundle = await loadOrderForCfdiFromDb('o1')
        expect(bundle!.autofacturaEnabled).toBe(true)
      })

      it('dos RFC (uno prendido) ⇒ sigue VARIOS_RFC', async () => {
        orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
        emisorMock.mockResolvedValue([
          unEmisor({ merchantConfigs: [], autofacturaSinComercio: true }),
          unEmisor({ id: 'e2', merchantConfigs: [], autofacturaSinComercio: true }),
        ])
        const { bundle, motivo } = await cargar({})
        expect(bundle).toBeNull()
        expect(motivo?.code).toBe('VARIOS_RFC')
      })

      it('la venta CON comercio no lee el interruptor del RFC', async () => {
        orderMock.mockResolvedValue(anOrder())
        cfgMock.mockResolvedValue({
          facturacionEnabled: true,
          autofacturaEnabled: false,
          fiscalEmisor: { ...EMISOR, autofacturaSinComercio: true },
        })
        const bundle = await loadOrderForCfdiFromDb('o1')
        expect(bundle!.autofacturaEnabled).toBe(false)
      })

      it('el cargador pide el interruptor en la consulta del RFC (no lo deja a la suerte del default)', async () => {
        orderMock.mockResolvedValue(anOrder({ payments: [transferencia] }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true })])
        await loadOrderForCfdiFromDb('o1')
        expect(emisorMock.mock.calls[0][0].select).toMatchObject({ autofacturaSinComercio: true })
      })
    })

    it('A: dos RFC sin comercios ⇒ sigue VARIOS_RFC', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [efectivo] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [] }), unEmisor({ id: 'e2', merchantConfigs: [] })])
      const { bundle, motivo } = await cargar()
      expect(bundle).toBeNull()
      expect(motivo?.code).toBe('VARIOS_RFC')
    })
  })

  // hz:e1c9f36f:D4 (Codex r1 #1): antes ganaba siempre el cobro con comercio, y la global elegía otra forma para la misma venta.
  describe('un tipo de pago propio junto con la terminal ⇒ la forma de mayor importe, con el RFC del comercio', () => {
    const uber = (monto: number, satFormaPago: string | null) => ({
      ...transferencia,
      method: 'OTHER',
      amount: D(monto),
      tenderSatFormaPago: satFormaPago,
      tenderType: { name: 'Uber Eats', systemKind: null, satFormaPago },
    })
    beforeEach(() => cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: EMISOR }))

    it.each([
      ['🔴 la app fue más', uber(90, '31'), 26, { paymentMethod: 'OTHER', tenderSatFormaPago: '31' }],
      ['la tarjeta fue más', uber(26, '31'), 90, { paymentMethod: 'CREDIT_CARD', tenderSatFormaPago: null }],
      ['la tarjeta fue más y al otro le falta su forma', uber(26, null), 90, { paymentMethod: 'CREDIT_CARD', tenderSatFormaPago: null }],
    ])('%s', async (_n, app, terminal, esperado) => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...tarjeta, amount: D(terminal) }, app] }))
      const { bundle, motivo } = await cargar()
      expect(motivo).toBeUndefined()
      expect(bundle).toMatchObject({ ...esperado, emisor: { id: 'e1' } })
    })

    it('🔴 la app fue más y le falta su forma ⇒ no se adivina con la tarjeta: dice cuál falta (igual que la global)', async () => {
      orderMock.mockResolvedValue(anOrder({ payments: [{ ...tarjeta, amount: D(26) }, uber(90, null)] }))
      const { bundle, motivo } = await cargar()
      expect(bundle).toBeNull()
      expect(motivo?.code).toBe('FORMA_DE_PAGO_SIN_SAT')
      expect(motivo?.texto).toContain('«Uber Eats»')
    })
  })

  // hz:0e700fcf:D1: a un negocio que ya facturaba se le pone una terminal; nadie crea su fila en Facturación y el QR dejaba de facturar. El
  // comercio que nadie ha tocado usa lo mismo que el resto del negocio (founder, 21-sep-2026: la factura es del negocio).
  describe('comercio SIN configuración ⇒ usa la del negocio', () => {
    const conQr = { facturacionEnabled: true, autofacturaEnabled: true }
    const sinQr = { facturacionEnabled: true, autofacturaEnabled: false }
    const apagado = { facturacionEnabled: false, autofacturaEnabled: false }
    beforeEach(() => cfgMock.mockResolvedValue(null))

    it.each([
      ['terminal', tarjeta],
      ['canal en línea', { ...tarjeta, merchantAccountId: null, ecommerceMerchantId: 'ec1' }],
    ])('🔴 el caso real: RFC sin comercios ligados y el QR prendido ⇒ la venta con %s también se factura con el QR', async (_n, pago) => {
      orderMock.mockResolvedValue(anOrder({ payments: [pago] }))
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true })])
      const { bundle, motivo } = await cargar({})
      expect(motivo).toBeUndefined()
      expect(bundle).toMatchObject({ facturacionEnabled: true, autofacturaEnabled: true, emisor: { id: 'e1' } })
      // Las mismas reglas del QR que lo cobrado sin terminal en ese RFC (mes en curso y sello vigente).
      expect(bundle!.rfcSinComercio).toBe(true)
      // El RFC sale del negocio de la VENTA, nunca de otro.
      expect(emisorMock).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'venueB' } }))
    })

    it.each([
      ['RFC sin comercios y el QR apagado', { merchantConfigs: [], autofacturaSinComercio: false }, false],
      ['todos los demás comercios con QR', { merchantConfigs: [conQr, conQr] }, true],
      ['un comercio con el QR apagado a propósito', { merchantConfigs: [conQr, sinQr] }, false],
      ['un comercio apagado del todo no cuenta', { merchantConfigs: [conQr, apagado] }, true],
    ])('%s ⇒ se factura desde el panel, y el QR sigue al negocio', async (_n, rfc, qr) => {
      orderMock.mockResolvedValue(anOrder())
      emisorMock.mockResolvedValue([unEmisor(rfc)])
      const { bundle, motivo } = await cargar()
      expect(motivo).toBeUndefined()
      expect(bundle).toMatchObject({ facturacionEnabled: true, autofacturaEnabled: qr })
    })

    it.each([
      ['sin RFC', []],
      ['con dos RFC', [unEmisor(), unEmisor({ id: 'e2' })]],
      ['con la facturación apagada en todos sus comercios', [unEmisor({ merchantConfigs: [apagado] })]],
    ])('negocio %s ⇒ no se adivina: sigue COMERCIO_SIN_CONFIGURAR', async (_n, emisores) => {
      orderMock.mockResolvedValue(anOrder())
      emisorMock.mockResolvedValue(emisores)
      const { bundle, motivo } = await cargar()
      expect(bundle).toBeNull()
      expect(motivo?.code).toBe('COMERCIO_SIN_CONFIGURAR')
    })

    it('un comercio CON configuración ni pregunta por la del negocio: apagado a propósito sigue apagado', async () => {
      orderMock.mockResolvedValue(anOrder())
      cfgMock.mockResolvedValue({ ...sinQr, fiscalEmisor: EMISOR })
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [conQr] })])
      const { bundle } = await cargar()
      expect(bundle!.autofacturaEnabled).toBe(false)
      expect(emisorMock).not.toHaveBeenCalled()
    })

    // Codex plan r1 #1: una cuenta de cobro puede ser de varias sucursales, y sólo cabe una configuración por comercio. Lo que decidió OTRA
    // sucursal no decide aquí: ésta usa la de su negocio, con SU RFC. Sin nada que heredar, sigue RFC_DE_OTRA_SUCURSAL (arriba).
    it('🔴 comercio que agregó OTRA sucursal ⇒ aquí usa la del negocio de la venta, nunca el RFC ajeno', async () => {
      orderMock.mockResolvedValue(anOrder())
      cfgMock.mockResolvedValue({ ...sinQr, fiscalEmisor: { ...EMISOR, id: 'eA', venueId: 'venueA' } })
      emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [], autofacturaSinComercio: true })])
      const { bundle, motivo } = await cargar()
      expect(motivo).toBeUndefined()
      expect(bundle).toMatchObject({ facturacionEnabled: true, autofacturaEnabled: true, rfcSinComercio: true, emisor: { id: 'e1' } })
    })

    describe('cuenta cobrada con dos comercios (m1 y m2)', () => {
      const cuenta = () =>
        anOrder({
          payments: [
            { ...tarjeta, amount: D(106) },
            { ...tarjeta, merchantAccountId: 'm2', amount: D(10) },
          ],
        })
      const solo = (id: string, cfg: object) =>
        cfgMock.mockImplementation(async (q: any) => (q.where.merchantAccountId === id ? { ...cfg, fiscalEmisor: EMISOR } : null))

      it.each([
        ['m1 ligado y m2 sin ligar', 'm1'],
        ['m1 sin ligar y m2 ligado', 'm2'],
      ])('%s ⇒ se factura completa', async (_n, ligado) => {
        orderMock.mockResolvedValue(cuenta())
        solo(ligado, conQr)
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [conQr] })])
        const { bundle, motivo } = await cargar()
        expect(motivo).toBeUndefined()
        expect(bundle).toMatchObject({ facturacionEnabled: true, autofacturaEnabled: true })
        expect(bundle!.unsupportedReasons ?? []).toEqual([])
      })

      it('los dos sin ligar ⇒ se factura, y el RFC del negocio se lee una sola vez', async () => {
        orderMock.mockResolvedValue(cuenta())
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [conQr] })])
        const { bundle, motivo } = await cargar()
        expect(motivo).toBeUndefined()
        expect(bundle!.autofacturaEnabled).toBe(true)
        expect(emisorMock).toHaveBeenCalledTimes(1)
      })

      it('🔴 m1 de este negocio y m2 agregado en OTRA sucursal ⇒ se factura completa con el RFC de aquí', async () => {
        orderMock.mockResolvedValue(cuenta())
        cfgMock.mockImplementation(async (q: any) => ({
          ...conQr,
          fiscalEmisor: q.where.merchantAccountId === 'm1' ? EMISOR : { ...EMISOR, id: 'eA', venueId: 'venueA' },
        }))
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [conQr] })])
        const { bundle, motivo } = await cargar()
        expect(motivo).toBeUndefined()
        expect(bundle!.unsupportedReasons ?? []).toEqual([])
        expect(bundle!.emisor.id).toBe('e1')
      })

      it('m1 con su QR prendido y m2 sin ligar, en un negocio con otro comercio sin QR ⇒ lo que hereda m2 lo apaga en toda la cuenta', async () => {
        orderMock.mockResolvedValue(cuenta())
        solo('m1', conQr)
        emisorMock.mockResolvedValue([unEmisor({ merchantConfigs: [conQr, sinQr] })])
        expect((await cargar()).bundle!.autofacturaEnabled).toBe(false)
      })
    })
  })

  it('Codex r1 #2: OTRO comercio de la cuenta sin configuración ⇒ el bundle sale igual (422 de siempre) y el motivo lo nombra', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [tarjeta, { ...tarjeta, merchantAccountId: 'm2', amount: D(10) }] }))
    cfgMock.mockImplementation(async (q: any) =>
      q.where.merchantAccountId === 'm1' ? { facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: EMISOR } : null,
    )
    maMock.mockResolvedValue({ displayName: 'Nexgo barra', alias: null })
    const { bundle, motivo } = await cargar()
    expect(bundle!.facturacionEnabled).toBe(true)
    // Codex r3 #1: el 422 de «Facturar» dice lo mismo que el aviso previo.
    expect(bundle!.unsupportedReasons).toContain(motivo!.texto)
    expect(motivo!.texto).not.toMatch(/efectivo/i)
    expect(motivo?.code).toBe('COMERCIO_SIN_CONFIGURAR')
    expect(motivo?.texto).toContain('«Nexgo barra»')
    expect(maMock).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'm2' } }))
  })

  it('Codex r1 #2: OTRO comercio de RFC distinto ⇒ COMERCIOS_DE_RFC_DISTINTO', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [tarjeta, { ...tarjeta, merchantAccountId: 'm2', amount: D(10) }] }))
    cfgMock.mockImplementation(async (q: any) =>
      q.where.merchantAccountId === 'm1'
        ? { facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: EMISOR }
        : { facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: { id: 'e2' } },
    )
    expect((await cargar()).motivo?.code).toBe('COMERCIOS_DE_RFC_DISTINTO')
  })

  it('REGRESIÓN: una venta facturable no da motivo, y sin `explicar` no se busca el nombre del comercio', async () => {
    orderMock.mockResolvedValue(anOrder())
    cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: false, fiscalEmisor: EMISOR })
    const { bundle, motivo } = await cargar()
    expect(bundle).not.toBeNull()
    expect(motivo).toBeUndefined()
    cfgMock.mockResolvedValue(null)
    expect(await loadOrderForCfdiFromDb('o1')).toBeNull()
    expect(maMock).not.toHaveBeenCalled()
  })
})

// hz:fa9494ad:D14 (hallazgo #11): una cuenta con «Pagado en línea» no se factura todavía. Sin el veto, una cuenta mixta (tarjeta +
// anticipo) pasaba con el comercio de la tarjeta y facturaba también lo que se pagó en línea, sin un tratamiento fiscal decidido.
describe('«Pagado en línea» (anticipo de una reserva) ⇒ no se factura todavía', () => {
  const anticipo = { ...transferencia, method: 'OTHER', amount: D(50), tenderType: { systemKind: 'RESERVATION_PREPAYMENT' } }

  it('🔴 cuenta mixta (tarjeta + anticipo) ⇒ PAGADO_EN_LINEA antes de elegir el comercio', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [{ ...tarjeta, amount: D(66) }, anticipo] }))
    const { bundle, motivo } = await cargar()
    expect(bundle).toBeNull()
    expect(motivo?.code).toBe('PAGADO_EN_LINEA')
    expect(motivo?.texto).toContain('Pagado en línea')
    sinEfectivo(motivo)
    expect(cfgMock).not.toHaveBeenCalled()
  })

  it('sólo el anticipo ⇒ el mismo motivo, no el genérico de «tipo de pago sin RFC»', async () => {
    orderMock.mockResolvedValue(anOrder({ payments: [{ ...anticipo, amount: D(116) }] }))
    emisorMock.mockResolvedValue([unEmisor()])
    expect((await cargar()).motivo?.code).toBe('PAGADO_EN_LINEA')
  })
})
