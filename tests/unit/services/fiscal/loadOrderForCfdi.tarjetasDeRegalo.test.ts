/**
 * Factura individual y tarjetas de regalo (spec §7). La cuenta de VENTA de tarjetas nunca se factura, con un motivo claro; la cuenta
 * de mercancía pagada SÓLO con saldo (OTHER, tender de sistema, sin comercio) SÍ se factura nominativa con forma 01.
 */
import { Prisma } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: { findUnique: jest.fn() },
    merchantFiscalConfig: { findUnique: jest.fn() },
    fiscalEmisor: { findMany: jest.fn().mockResolvedValue([]) },
    orderDiscount: { findMany: jest.fn() },
  },
}))
jest.mock('../../../../src/config/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

import prisma from '../../../../src/utils/prismaClient'
import { MOTIVO_TARJETA_DE_REGALO, MOTIVO_VENTA_CANCELADA, loadOrderForCfdiFromDb } from '../../../../src/services/fiscal/cfdi.service'
import { ventanaFiscal } from '../../../../src/services/fiscal/cfdiGlobal.service'
import { mapFormaPago } from '../../../../src/services/fiscal/satCatalog'
import { SELECT_CLAVE_SAT } from '../../../../src/services/fiscal/formaDePagoGanadora'

const D = (n: number) => new Prisma.Decimal(n)
const orderMock = prisma.order.findUnique as jest.Mock
const cfgMock = prisma.merchantFiscalConfig.findUnique as jest.Mock
const emisoresMock = prisma.fiscalEmisor.findMany as jest.Mock

const emisor = {
  id: 'e1',
  venueId: 'venueB',
  provider: 'FACTURAPI',
  providerKeyEnc: null,
  csdStatus: 'ACTIVE',
  serie: 'F',
  invoiceCashSales: false,
}
const renglon16 = {
  productName: 'Playera',
  quantity: 1,
  unitPrice: D(100),
  discountAmount: D(0),
  total: D(100),
  weightQuantity: null,
  modifiers: [],
  giftCardId: null,
  product: { satProductKey: '90101500', satUnitKey: 'E48', objetoImp: '02', taxRate: D(0.16), category: null },
}
const cuenta = (over: Record<string, unknown>) => ({
  venueId: 'venueB',
  subtotal: D(100),
  taxAmount: D(16),
  total: D(116),
  tipAmount: D(0),
  discountAmount: D(0),
  venue: { slug: 'demo', type: 'RETAIL' },
  items: [renglon16],
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  emisoresMock.mockResolvedValue([])
})

describe('loadOrderForCfdiFromDb · tarjetas de regalo', () => {
  it('🔴 la cuenta de VENTA de tarjetas trae un único motivo, el de tarjetas (el ticket y el portal no ofrecen autofactura)', async () => {
    orderMock.mockResolvedValue(
      cuenta({
        subtotal: D(500),
        taxAmount: D(0),
        total: D(500),
        payments: [
          { method: 'CREDIT_CARD', merchantAccountId: 'm1', ecommerceMerchantId: null, amount: D(500), type: 'REGULAR', tenderType: null },
        ],
        items: [
          {
            productName: 'Tarjeta de regalo',
            quantity: 1,
            unitPrice: D(500),
            discountAmount: D(0),
            total: D(500),
            weightQuantity: null,
            modifiers: [],
            ivaTratamiento: 'NO_OBJETO',
            giftCardId: 'gc1',
            product: null,
          },
        ],
      }),
    )
    cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor })
    const bundle = await loadOrderForCfdiFromDb('o1')
    expect(bundle?.unsupportedReasons).toEqual([MOTIVO_TARJETA_DE_REGALO])
  })

  it('🔴 la mercancía pagada SÓLO con saldo (sin comercio) se factura nominativa con forma 01', async () => {
    orderMock.mockResolvedValue(
      cuenta({
        payments: [
          {
            method: 'OTHER',
            merchantAccountId: null,
            ecommerceMerchantId: null,
            tenderSatFormaPago: '01',
            amount: D(116),
            type: 'REGULAR',
            tenderType: { systemKind: 'GIFT_CARD' },
          },
        ],
      }),
    )
    emisoresMock.mockResolvedValue([{ ...emisor, autofacturaSinComercio: true, merchantConfigs: [{ id: 'c1' }] }])
    const bundle = await loadOrderForCfdiFromDb('o1')
    expect(bundle).not.toBeNull()
    expect(bundle!.paymentMethod).toBe('OTHER')
    expect(bundle!.tenderSatFormaPago).toBe('01')
    expect(bundle!.unsupportedReasons).toBeUndefined()
  })

  it('un OTHER de un tipo propio (vale) con su forma del SAT se factura con ella, no con la del saldo (hz:e1c9f36f:D4)', async () => {
    orderMock.mockResolvedValue(
      cuenta({
        payments: [
          {
            method: 'OTHER',
            merchantAccountId: null,
            ecommerceMerchantId: null,
            tenderSatFormaPago: '08',
            amount: D(116),
            type: 'REGULAR',
            tenderType: { systemKind: null },
          },
        ],
      }),
    )
    emisoresMock.mockResolvedValue([{ ...emisor, autofacturaSinComercio: true, merchantConfigs: [{ id: 'c1' }] }])
    expect(await loadOrderForCfdiFromDb('o1')).toMatchObject({ paymentMethod: 'OTHER', tenderSatFormaPago: '08' })
  })

  describe('r1 B-2 · cuenta MIXTA (saldo + tarjeta del banco): gana la forma de MAYOR importe; el emisor sigue saliendo del comercio', () => {
    const saldo = (monto: number) => ({
      method: 'OTHER',
      merchantAccountId: null,
      ecommerceMerchantId: null,
      tenderSatFormaPago: '01',
      amount: D(monto),
      type: 'REGULAR',
      tenderType: { systemKind: 'GIFT_CARD' },
    })
    const tarjeta = (monto: number) => ({
      method: 'CREDIT_CARD',
      merchantAccountId: 'm1',
      ecommerceMerchantId: null,
      tenderSatFormaPago: null,
      amount: D(monto),
      type: 'REGULAR',
      tenderType: null,
    })

    it('🔴 la mayor parte con saldo ⇒ forma 01 (el cobro con comercio ya no gana por traer comercio)', async () => {
      orderMock.mockResolvedValue(cuenta({ payments: [tarjeta(16), saldo(100)] }))
      cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor })
      const bundle = await loadOrderForCfdiFromDb('o1')
      expect(bundle).not.toBeNull()
      expect([bundle!.paymentMethod, bundle!.tenderSatFormaPago]).toEqual(['OTHER', '01'])
      expect(mapFormaPago(bundle!.paymentMethod, bundle!.tenderSatFormaPago)).toBe('01')
      expect(bundle!.emisor.id).toBe('e1')
      expect(cfgMock.mock.calls[0][0].where).toEqual({ venueId_merchantAccountId: { venueId: 'venueB', merchantAccountId: 'm1' } })
    })

    it('🔴 la mayor parte con la tarjeta del banco ⇒ la forma de la tarjeta (04); el emisor, el mismo', async () => {
      orderMock.mockResolvedValue(cuenta({ payments: [saldo(16), tarjeta(100)] }))
      cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor })
      const bundle = await loadOrderForCfdiFromDb('o1')
      expect(bundle).not.toBeNull()
      expect(bundle!.paymentMethod).toBe('CREDIT_CARD')
      expect(mapFormaPago(bundle!.paymentMethod, bundle!.tenderSatFormaPago)).toBe('04')
      expect(bundle!.emisor.id).toBe('e1')
      expect(cfgMock.mock.calls[0][0].where).toEqual({ venueId_merchantAccountId: { venueId: 'venueB', merchantAccountId: 'm1' } })
    })
  })

  // hz:57ef22f9:D13 (Anexo 20 del SAT, FormaPago): en TODA cuenta gana la forma con que se pagó la mayor parte, como en la global. Hasta el
  // 2-ene-2027 sólo pasaba con saldo o tipos de pago propios; en las demás mandaba la tarjeta aunque casi todo fuera efectivo.
  describe('hz:57ef22f9:D13 · cuenta mixta SIN saldo: también gana la forma de MAYOR importe; el emisor sigue saliendo del comercio', () => {
    let n = 0
    const conComercio = (method: string, monto: number) => ({
      id: `p${n++}`,
      method,
      merchantAccountId: 'm1' as string | null,
      ecommerceMerchantId: null,
      tenderSatFormaPago: null,
      amount: D(monto),
      type: 'REGULAR',
      tenderType: null,
    })
    const tarjeta = (monto: number) => conComercio('CREDIT_CARD', monto)
    const sinComercio = (method: string, monto: number) => ({ ...conComercio(method, monto), merchantAccountId: null })
    const formaDe = async (payments: unknown[]) => {
      orderMock.mockResolvedValue(cuenta({ payments }))
      cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor })
      const bundle = await loadOrderForCfdiFromDb('o1', { permitirEfectivo: true })
      expect(bundle).not.toBeNull()
      expect(bundle!.unsupportedReasons).toBeUndefined()
      // Quién factura no cambia: el RFC del comercio de la tarjeta.
      expect(bundle!.emisor.id).toBe('e1')
      expect(cfgMock.mock.calls[0][0].where).toEqual({ venueId_merchantAccountId: { venueId: 'venueB', merchantAccountId: 'm1' } })
      return mapFormaPago(bundle!.paymentMethod, bundle!.tenderSatFormaPago)
    }

    it.each([
      ['🔴 tarjeta $16 + efectivo $100 ⇒ efectivo', [tarjeta(16), sinComercio('CASH', 100)], '01'],
      ['tarjeta $100 + efectivo $16 ⇒ tarjeta', [sinComercio('CASH', 16), tarjeta(100)], '04'],
      ['🔴 tarjeta $16 + transferencia $100 ⇒ transferencia', [tarjeta(16), sinComercio('BANK_TRANSFER', 100)], '03'],
      ['🔴 crédito $16 (el último) + débito $100 ⇒ débito', [tarjeta(16), conComercio('DEBIT_CARD', 100)], '28'],
      ['se suma por forma: dos tarjetas de $33 le ganan a $50 en efectivo', [tarjeta(33), sinComercio('CASH', 50), tarjeta(33)], '04'],
      ['tres efectivos de $30 le ganan a una tarjeta de $26', [...[1, 2, 3].map(() => sinComercio('CASH', 30)), tarjeta(26)], '01'],
      // El SAT deja elegir. Se queda la de la tarjeta, como siempre: arriba de $2,000 el cliente no puede deducir lo pagado en efectivo.
      ['🔴 mitad y mitad ⇒ la de la tarjeta', [sinComercio('CASH', 58), tarjeta(58)], '04'],
      // Nadie dijo cómo se pagó lo más grande y no hay dónde decirlo: no se detiene en 99.
      ['🔴 tarjeta $16 + OTHER sin forma SAT $100 ⇒ tarjeta', [tarjeta(16), sinComercio('OTHER', 100)], '04'],
      // El de la terminal es el que no dice su forma y es el mayor: se detiene en 99, no sale con la del abono chico.
      [
        '🔴 OTHER $100 con comercio y sin forma SAT + efectivo $16 ⇒ se detiene',
        [conComercio('OTHER', 100), sinComercio('CASH', 16)],
        '99',
      ],
    ])('%s', async (_caso, payments, forma) => {
      expect(await formaDe(payments)).toBe(forma)
    })
  })

  it('🔴 r1 fix 3 · cuenta MEZCLADA (un renglón de tarjeta + mercancía; A5 no la deja nacer): se detiene con el motivo de tarjetas', async () => {
    orderMock.mockResolvedValue(
      cuenta({
        subtotal: D(600),
        total: D(616),
        payments: [
          { method: 'CREDIT_CARD', merchantAccountId: 'm1', ecommerceMerchantId: null, amount: D(616), type: 'REGULAR', tenderType: null },
        ],
        items: [
          {
            productName: 'Tarjeta de regalo',
            quantity: 1,
            unitPrice: D(500),
            discountAmount: D(0),
            total: D(500),
            weightQuantity: null,
            modifiers: [],
            ivaTratamiento: 'NO_OBJETO',
            giftCardId: 'gc1',
            product: null,
          },
          renglon16,
        ],
      }),
    )
    cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor })
    const bundle = await loadOrderForCfdiFromDb('o1')
    expect(bundle?.unsupportedReasons).toEqual([MOTIVO_TARJETA_DE_REGALO])
  })

  it('el select pide la marca del tender de cada cobro y la de cada renglón', async () => {
    orderMock.mockResolvedValue(null)
    await loadOrderForCfdiFromDb('o1')
    const select = orderMock.mock.calls[0][0].select
    expect(select.payments.select.tenderType).toEqual({ select: { systemKind: true, name: true, ...SELECT_CLAVE_SAT } })
    expect(select.items.select.giftCardId).toBe(true)
  })
})

describe('Codex r4 H3 (pedidos en línea): una venta cancelada no se factura', () => {
  const cobroConTarjeta = [
    { method: 'CREDIT_CARD', merchantAccountId: null, ecommerceMerchantId: 'em1', amount: D(116), type: 'REGULAR', tenderType: null },
  ]
  beforeEach(() => cfgMock.mockResolvedValue({ facturacionEnabled: true, autofacturaEnabled: true, fiscalEmisor: emisor }))

  it.each(['CANCELLED', 'DELETED'])(
    '🔴 cuenta %s con un cobro de tarjeta que el negocio debe devolver → un único motivo, sin autofactura',
    async status => {
      orderMock.mockResolvedValue(cuenta({ status, paymentStatus: 'PAID', payments: cobroConTarjeta }))
      const bundle = await loadOrderForCfdiFromDb('o1')
      expect(bundle?.unsupportedReasons).toEqual([MOTIVO_VENTA_CANCELADA])
    },
  )

  it('regresión: la misma cuenta COMPLETED se factura como siempre', async () => {
    orderMock.mockResolvedValue(cuenta({ status: 'COMPLETED', paymentStatus: 'PAID', payments: cobroConTarjeta }))
    const bundle = await loadOrderForCfdiFromDb('o1')
    expect(bundle).not.toBeNull()
    expect(bundle!.unsupportedReasons).toBeUndefined()
  })

  it('🔴 la factura global no admite cuentas canceladas ni borradas (como el ISR y el IVA, que ya las excluyen)', () => {
    const w = ventanaFiscal('v1', { periodStart: new Date('2026-10-01T06:00:00Z'), periodEnd: new Date('2026-11-01T06:00:00Z') })
    expect(w).toMatchObject({ venueId: 'v1', paymentStatus: 'PAID', status: { notIn: ['CANCELLED', 'DELETED'] } })
  })
})
