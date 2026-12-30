/**
 * Unit tests (mock-first) for Gastos / CFDIs recibidos (Expense) service — Buzón, Capa B.
 *  - createExpense: valida cuadre al centavo, normaliza RFC, deriva tipoTercero, estado de pago
 *    (PUE pagado / PPD pendiente / override `paid`), dedupe por folio fiscal.
 *  - listExpenses: scope (org, rfc), filtro por periodo (rango UTC), resumen agregado.
 */
import { Prisma } from '@prisma/client'

import { BadRequestError } from '../../../src/errors/AppError'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    fiscalEmisor: { findFirst: jest.fn() },
    expense: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
    $transaction: jest.fn((lecturas: unknown[]) => Promise.all(lecturas)),
  },
}))

import prisma from '../../../src/utils/prismaClient'
import {
  createExpense,
  importExpenseFromXml,
  listExpenses,
  deriveTipoTercero,
  getAcreditablePagado,
} from '../../../src/services/fiscal/expense.service'

const p = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  fiscalEmisor: { findFirst: jest.Mock }
  expense: { create: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock; groupBy: jest.Mock }
  $transaction: jest.Mock
}

// Echo del create que rellena los defaults que pone la DB (status/posted) y un id/createdAt.
const echoCreate = async ({ data }: any) => ({
  id: 'exp1',
  status: 'REGISTERED',
  posted: false,
  createdAt: new Date('2026-06-10T12:00:00.000Z'),
  ...data,
})

const BASE = {
  proveedorRfc: 'aaa010101aaa',
  proveedorNombre: 'Proveedor SA',
  fechaEmision: '2026-06-10',
  subtotalCents: 100_00,
  ivaCents: 16_00,
  totalCents: 116_00,
}

beforeEach(() => {
  jest.clearAllMocks()
  p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', type: 'AUTO_SERVICE' })
  p.fiscalEmisor.findFirst.mockResolvedValue(null)
  p.expense.create.mockImplementation(echoCreate)
  p.expense.findMany.mockResolvedValue([])
  p.expense.groupBy.mockResolvedValue([])
})

describe('deriveTipoTercero', () => {
  it('nacional / extranjero / global', () => {
    expect(deriveTipoTercero('AAA010101AAA')).toBe('NACIONAL')
    expect(deriveTipoTercero('xexx010101000')).toBe('EXTRANJERO')
    expect(deriveTipoTercero('XAXX010101000')).toBe('GLOBAL')
  })
})

describe('createExpense', () => {
  it('sin RFC del contribuyente → BadRequestError', async () => {
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: null, type: 'AUTO_SERVICE' })
    await expect(createExpense('v1', BASE, { staffId: 's' })).rejects.toThrow(BadRequestError)
  })

  it('PUE: paga al emitir → PAID, paidPeriod del mes, paidCents = total, normaliza RFC, default iva16', async () => {
    const dto = await createExpense('v1', BASE, { staffId: 's' })
    const data = p.expense.create.mock.calls[0][0].data
    expect(data.proveedorRfc).toBe('AAA010101AAA') // normalizado a mayúsculas
    expect(data.tipoTercero).toBe('NACIONAL')
    expect(data.metodoPago).toBe('PUE')
    expect(data.iva16Cents).toBe(16_00) // IVA sin desglose → asume 16%
    expect(data.paymentStatus).toBe('PAID')
    expect(data.paidCents).toBe(116_00)
    expect(data.paidPeriod).toBe('2026-06')
    expect(dto.paymentStatus).toBe('PAID')
  })

  describe('cuánto se compró a cada tasa de IVA (hz:45f9fb9c:D1)', () => {
    const guardado = async (gasto: Record<string, unknown>, delXml?: boolean) => {
      await createExpense('v1', { ...BASE, ...gasto } as typeof BASE, { staffId: 's' }, undefined, delXml)
      return p.expense.create.mock.calls[0][0].data
    }

    it('🔴 una compra al 8 % de frontera se guarda al 8 %, no como la mitad al 16 %', async () => {
      const d = await guardado({ subtotalCents: 1000_00, ivaCents: 80_00, totalCents: 1080_00, iva8BaseCents: 1000_00 })
      expect(d).toMatchObject({ iva8Cents: 80_00, iva8BaseCents: 1000_00, iva16Cents: 0, iva16BaseCents: 0 })
    })

    it('🔴 con varias tasas guarda lo que dice la factura, al centavo', async () => {
      // Desde el IVA saldrían $86.19 y $50.02.
      const d = await guardado({ subtotalCents: 136_21, ivaCents: 13_79, totalCents: 150_00, iva16BaseCents: 86_21, iva0BaseCents: 50_00 })
      expect(d).toMatchObject({ iva16Cents: 13_79, iva16BaseCents: 86_21, iva8Cents: 0, iva0BaseCents: 50_00, exentoBaseCents: 0 })
    })

    it('🔴 gasolina: la base de la factura, y la parte del IEPS que no causa IVA se dice aparte', async () => {
      const d = await guardado({
        subtotalCents: 1000_00,
        ivaCents: 78_44,
        totalCents: 1078_44,
        iva8BaseCents: 980_49,
        noObjetoBaseCents: 19_51,
      })
      expect(d).toMatchObject({ iva8Cents: 78_44, iva8BaseCents: 980_49, iva16Cents: 0, iva16BaseCents: 0 })
      expect(d).not.toHaveProperty('noObjetoBaseCents') // sólo cuadra la suma: no tiene columna
    })

    describe('16 % y 8 % en la misma factura', () => {
      // 300 artículos de $1.30 al 8 % (10¢ de IVA cada uno) y $195.00 al 16 %. En proporción saldrían $30.60 y $30.60.
      const LAS_DOS = { subtotalCents: 585_00, ivaCents: 61_20, totalCents: 646_20, iva16BaseCents: 195_00, iva8BaseCents: 390_00 }

      it('🔴 el IVA de cada tasa se copia de la factura', async () => {
        await expect(guardado({ ...LAS_DOS, iva8Cents: 30_00 })).rejects.toThrow('$31.20 al 16 % y $31.20 al 8 %')
        const d = await guardado({ ...LAS_DOS, iva8Cents: 30_00, ivaComoEnLaFactura: true })
        expect(d).toMatchObject({ iva8Cents: 30_00, iva16Cents: 31_20 })
      })

      it.each([
        ['no dice cuánto IVA fue al 8 %', undefined, 'cuánto IVA fue al 8 %'],
        ['ese IVA es más que el de toda la factura', 61_21, 'no puede exceder'],
      ])('🔴 no lo supone si %s', async (_caso, iva8Cents, dice) => {
        await expect(guardado({ ...LAS_DOS, iva8Cents })).rejects.toThrow(dice)
      })
    })

    it('🔴 una factura en dólares pasada a pesos: las partes se desvían centavos, y se guarda si lo confirma', async () => {
      // USD 50.007 al 16 % y 50.007 al 0 %, a $20: la factura redondea el subtotal a 100.01 y cada base a 50.01.
      const bases = { iva16BaseCents: 1000_20, iva0BaseCents: 1000_20 }
      const dolares = { subtotalCents: 2000_20, ivaCents: 160_03, totalCents: 2160_23, ...bases }
      await expect(guardado(dolares)).rejects.toThrow('repartiste $2,000.40, pero la compra fue de $2,000.20')
      const d = await guardado({ ...dolares, ivaComoEnLaFactura: true })
      expect(d).toMatchObject(bases)
    })

    it.each([
      ['$1.20 de IVA, pero nada comprado al 16 %', { iva8BaseCents: 390_00, iva0BaseCents: 500_00, ivaCents: 31_20, iva8Cents: 30_00 }],
      ['$30.00 de IVA, pero nada comprado al 8 %', { iva16BaseCents: 390_00, iva0BaseCents: 500_00, ivaCents: 62_40, iva8Cents: 30_00 }],
    ])('🔴 cada IVA necesita su compra, ni confirmado se guarda: %s', async (dice, gasto) => {
      const factura = { subtotalCents: 890_00, totalCents: 890_00 + gasto.ivaCents, ...gasto, ivaComoEnLaFactura: true }
      await expect(guardado(factura)).rejects.toThrow(dice)
    })

    it('🔴 si falta un peso o más, ni confirmado se guarda', async () => {
      const gasto = { subtotalCents: 1000_00, ivaCents: 0, totalCents: 1000_00, iva16BaseCents: 0, iva0BaseCents: 999_00 }
      await expect(guardado({ ...gasto, ivaComoEnLaFactura: true })).rejects.toThrow('sumar lo mismo')
    })

    it('exento con descuento e IEPS: lo comprado es subtotal − descuento + IEPS', async () => {
      const d = await guardado({
        subtotalCents: 100_00,
        descuentoCents: 10_00,
        iepsCents: 8_00,
        ivaCents: 0,
        totalCents: 98_00,
        iva16BaseCents: 0,
        exentoBaseCents: 98_00,
      })
      expect(d).toMatchObject({ iva16Cents: 0, iva8Cents: 0, exentoBaseCents: 98_00 })
    })

    it.each([
      ['110 renglones, 53¢ de más', { subtotalCents: 11_216_70, ivaCents: 1_795_20, totalCents: 13_011_90, iva16BaseCents: 11_216_70 }],
      ['220 renglones de $1.03, $1.06 de menos', { subtotalCents: 226_60, ivaCents: 35_20, totalCents: 261_80, iva16BaseCents: 226_60 }],
      ['100 renglones de 44¢ al 8 %, 48¢ de más', { subtotalCents: 44_00, ivaCents: 4_00, totalCents: 48_00, iva8BaseCents: 44_00 }],
      ['100 renglones de 19¢ al 8 %, 48¢ de más', { subtotalCents: 19_00, ivaCents: 2_00, totalCents: 21_00, iva8BaseCents: 19_00 }],
      ['7¢ de dólar al 8 %, a $20 por dólar', { subtotalCents: 1_40, ivaCents: 20, totalCents: 1_60, iva8BaseCents: 1_40 }],
      ['$80 en una compra toda al 16 %', { subtotalCents: 1000_00, ivaCents: 80_00, totalCents: 1080_00, iva16BaseCents: 1000_00 }],
    ])('🔴 el IVA que no sale de lo comprado se guarda sólo si confirma que así viene en su factura: %s', async (_caso, sinConfirmar) => {
      await expect(guardado(sinConfirmar)).rejects.toThrow('si así viene en tu factura, confírmalo')
      expect(p.expense.create).not.toHaveBeenCalled()
      const gasto = { ...sinConfirmar, ivaComoEnLaFactura: true }
      const { iva16BaseCents = 0, iva8BaseCents = 0 } = gasto as { iva16BaseCents?: number; iva8BaseCents?: number }
      const d = await guardado(gasto)
      expect(d).toMatchObject({ iva16BaseCents, iva8BaseCents, [iva8BaseCents ? 'iva8Cents' : 'iva16Cents']: gasto.ivaCents })
    })

    it.each([
      ['un centavo de menos en cada tasa son dos en el total', 214_80, 70_81],
      ['uno de más al 8 % y uno de menos en el total son dos al 16 %', 214_81, 70_83],
    ])('🔴 revisa el total y cada tasa: %s', async (_caso, ivaCents, iva8Cents) => {
      const compra = { subtotalCents: 1785_19, iva16BaseCents: 900_00, iva8BaseCents: 885_19 } // $144.00 y $70.82
      await expect(guardado({ ...compra, ivaCents, iva8Cents, totalCents: 1785_19 + ivaCents })).rejects.toThrow('confírmalo')
    })

    it('aunque manden el IVA en la tasa equivocada, manda lo que se compró a cada una', async () => {
      const d = await guardado({ subtotalCents: 1000_00, ivaCents: 80_00, totalCents: 1080_00, iva16Cents: 80_00, iva8BaseCents: 1000_00 })
      expect(d).toMatchObject({ iva16Cents: 0, iva16BaseCents: 0, iva8Cents: 80_00 })
    })

    it.each([
      ['3¢ de IVA en una compra toda al 0 %', { ivaCents: 3, totalCents: 1000_03, iva16BaseCents: 0, iva0BaseCents: 1000_00 }, '$0.03'],
      [
        'dice que nada causa IVA, y trae IVA',
        { ivaCents: 160_00, totalCents: 1160_00, iva16BaseCents: 0, noObjetoBaseCents: 1000_00 },
        '$160.00',
      ],
      [
        'reparte $1 de más',
        { ivaCents: 0, totalCents: 1000_00, iva16BaseCents: 0, iva0BaseCents: 600_00, exentoBaseCents: 401_00 },
        '$1,001.00',
      ],
      ['dice qué parte no causa IVA y le falta el resto', { ivaCents: 0, totalCents: 1000_00, noObjetoBaseCents: 400_00 }, '$400.00'],
      ['se le olvida la parte al 0 %', { ivaCents: 80_00, totalCents: 1080_00, iva16BaseCents: 500_00 }, '$500.00'],
    ])('🔴 no lo guarda si no tiene sentido: %s', async (_caso, gasto, dice) => {
      await expect(guardado({ subtotalCents: 1000_00, ...gasto })).rejects.toThrow(dice)
      expect(p.expense.create).not.toHaveBeenCalled()
    })

    it('🔴 quien no manda la compra al 16 % ni al 8 % (un panel de antes) guarda igual, y queda escrito que no lo dijo', async () => {
      const noDijo = { iva16BaseCents: null, iva8BaseCents: null }
      expect(await guardado({ ivaCents: 8_00, totalCents: 108_00 })).toMatchObject({ iva16Cents: 8_00, ...noDijo })
      p.expense.create.mockClear()
      const conSusTasas = { subtotalCents: 150_00, ivaCents: 8_00, totalCents: 158_00, iva8Cents: 8_00, iva0BaseCents: 50_00 }
      expect(await guardado(conSusTasas)).toMatchObject({ iva8Cents: 8_00, iva16Cents: 0, iva0BaseCents: 50_00, ...noDijo })
    })

    it('🔴 decir «viene de un XML» en el alta no se salta nada: eso lo sabe quien lo leyó', async () => {
      const gasto = { source: 'XML_UPLOAD', subtotalCents: 1000_00, ivaCents: 80_00, totalCents: 1080_00, iva8BaseCents: 1000_00 }
      expect(await guardado(gasto)).toMatchObject({ iva16Cents: 0, iva8Cents: 80_00, iva8BaseCents: 1000_00 })
    })

    it('del XML manda la factura, sin discutirle nada; si el lector no supo sus tasas, queda escrito', async () => {
      // 100 renglones de 5¢ al 8 % (0.4¢ de IVA cada uno: $0.00) y $20.00 que no causan IVA.
      const bases = { iva16BaseCents: 0, iva8BaseCents: 5_00, iva0BaseCents: 0, exentoBaseCents: 0 }
      const factura = { subtotalCents: 25_00, ivaCents: 0, totalCents: 25_00, iva16Cents: 0, iva8Cents: 0 }
      expect(await guardado({ ...factura, ...bases }, true)).toMatchObject(bases)
      p.expense.create.mockClear()
      expect(await guardado(factura, true)).toMatchObject({ iva16BaseCents: null, iva8BaseCents: null })
    })
  })

  it('PPD → UNPAID, sin paidPeriod ni paidCents', async () => {
    const data = (await createExpense('v1', { ...BASE, metodoPago: 'PPD' }, { staffId: 's' }), p.expense.create.mock.calls[0][0].data)
    expect(data.paymentStatus).toBe('UNPAID')
    expect(data.paidPeriod).toBeNull()
    expect(data.paidCents).toBe(0)
    expect(data.fechaPago).toBeNull()
  })

  it('paid:false fuerza UNPAID aun siendo PUE (no asumir pago a ciegas)', async () => {
    await createExpense('v1', { ...BASE, metodoPago: 'PUE', paid: false }, { staffId: 's' })
    expect(p.expense.create.mock.calls[0][0].data.paymentStatus).toBe('UNPAID')
  })

  describe('deducibilidad por forma de pago, importe y tipo de gasto (LISR 27-III)', () => {
    const deduc = () => p.expense.create.mock.calls[0][0].data
    const BIG = { subtotalCents: 2500_00, ivaCents: 400_00, totalCents: 2900_00 } // > $2,000

    it('efectivo ≤ $2,000 → SÍ deducible (no es un no-deducible plano)', async () => {
      await createExpense('v1', { ...BASE, formaPago: '01' }, { staffId: 's' }) // total 116
      expect(deduc().deducible).toBe(true)
      expect(deduc().ivaAcreditable).toBe(true)
    })

    it('efectivo > $2,000 → NO deducible', async () => {
      await createExpense('v1', { ...BASE, ...BIG, formaPago: '01' }, { staffId: 's' })
      expect(deduc().deducible).toBe(false)
      expect(deduc().ivaAcreditable).toBe(false)
    })

    it('combustible en efectivo (cualquier monto) → NO deducible', async () => {
      await createExpense('v1', { ...BASE, formaPago: '01', categoria: 'COMBUSTIBLE' }, { staffId: 's' }) // total 116
      expect(deduc().deducible).toBe(false)
    })

    it('pago electrónico > $2,000 → SÍ deducible', async () => {
      await createExpense('v1', { ...BASE, ...BIG, formaPago: '03' }, { staffId: 's' }) // transferencia
      expect(deduc().deducible).toBe(true)
    })

    it('devuelve con qué se pagó, para que la tabla lo enseñe', async () => {
      expect((await createExpense('v1', { ...BASE, formaPago: '01' }, { staffId: 's' })).formaPago).toBe('01')
      expect((await createExpense('v1', BASE, { staffId: 's' })).formaPago).toBeNull()
    })

    it('sin pagar todavía: la regla del efectivo se decide al PAGAR, no con la forma que se piensa usar', async () => {
      await createExpense('v1', { ...BASE, ...BIG, formaPago: '01', paid: false }, { staffId: 's' })
      expect(deduc().deducible).toBe(true)
      expect(deduc().ivaAcreditable).toBe(true)
    })

    it('deducible a mano → su IVA lo sigue si no se dice otra cosa', async () => {
      await createExpense('v1', { ...BASE, formaPago: '03', deducible: false }, { staffId: 's' })
      expect(deduc()).toMatchObject({ deducible: false, ivaAcreditable: false })
    })

    it('sin deducción no hay IVA acreditable aunque lo pidan suelto (LIVA 5-I)', async () => {
      const e = await createExpense('v1', { ...BASE, ...BIG, formaPago: '01', ivaAcreditable: true }, { staffId: 's' })
      expect(e).toMatchObject({ deducible: false, ivaAcreditable: false })
    })

    it('override explícito gana sobre el default (efectivo > $2,000 marcado deducible)', async () => {
      await createExpense('v1', { ...BASE, ...BIG, formaPago: '01', deducible: true }, { staffId: 's' })
      expect(deduc().deducible).toBe(true)
    })
  })

  it('la sucursal cambia de RFC mientras se importa un XML: se guarda en el RFC contra el que se validó', async () => {
    p.venue.findUnique.mockResolvedValueOnce({ organizationId: 'org1', rfc: 'EKU9003173C9', type: 'AUTO_SERVICE' })
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: 'OTRO010101AB1', type: 'AUTO_SERVICE' })
    const xml = `<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Fecha="2026-06-10T10:00:00" TipoDeComprobante="I" MetodoPago="PUE" FormaPago="03" Moneda="MXN" SubTotal="100.00" Total="100.00"><cfdi:Emisor Rfc="AAA010101AAA" Nombre="Proveedor" RegimenFiscal="601"/><cfdi:Receptor Rfc="EKU9003173C9" UsoCFDI="G03"/><cfdi:Complemento><tfd:TimbreFiscalDigital UUID="6F9619FF-8B86-4D01-B42D-00CF4FC964F7"/></cfdi:Complemento></cfdi:Comprobante>`
    await importExpenseFromXml('v1', xml, { staffId: 's' })
    expect(p.expense.create.mock.calls[0][0].data.rfc).toBe('EKU9003173C9')
  })

  it('invariante: el comprobante que no cuadra → BadRequestError', async () => {
    await expect(createExpense('v1', { ...BASE, totalCents: 120_00 }, { staffId: 's' })).rejects.toThrow(/no cuadra/i)
  })

  it('tolera 1¢ de diferencia de redondeo', async () => {
    await expect(createExpense('v1', { ...BASE, totalCents: 116_01 }, { staffId: 's' })).resolves.toBeDefined()
  })

  it('respeta retenciones en el cuadre (servicios profesionales)', async () => {
    // subtotal 1000 + IVA 160 − IVA ret 106.67 − ISR ret 100 = 953.33
    const input = {
      ...BASE,
      subtotalCents: 1000_00,
      ivaCents: 160_00,
      ivaRetenidoCents: 106_67,
      isrRetenidoCents: 100_00,
      totalCents: 953_33,
    }
    await expect(createExpense('v1', input, { staffId: 's' })).resolves.toBeDefined()
  })

  it('🔴 impuestos locales (hz:f2a864fc:D1): suman al total lo que cobra el hotel y restan lo que se le retiene', async () => {
    const hotel = { ...BASE, subtotalCents: 1000_00, ivaCents: 160_00, impuestosLocalesCents: 30_00, totalCents: 1190_00 }
    await expect(createExpense('v1', hotel, { staffId: 's' })).resolves.toMatchObject({
      impuestosLocalesCents: 30_00,
      retencionesLocalesCents: 0,
    })
    expect(p.expense.create.mock.calls[0][0].data).toMatchObject({ impuestosLocalesCents: 30_00, retencionesLocalesCents: 0 })
    const conRetencion = { ...hotel, retencionesLocalesCents: 20_00, totalCents: 1170_00 }
    await expect(createExpense('v1', conRetencion, { staffId: 's' })).resolves.toMatchObject({ retencionesLocalesCents: 20_00 })
    await expect(createExpense('v1', { ...hotel, totalCents: 1160_00 }, { staffId: 's' })).rejects.toThrow(/impuestos locales/)
    await expect(createExpense('v1', { ...hotel, impuestosLocalesCents: -1 }, { staffId: 's' })).rejects.toThrow(/negativ/i)
  })

  it('🔴 no se le puede retener al proveedor más IVA del que cobró (hz:f2a864fc:D2)', async () => {
    const mal = { ...BASE, subtotalCents: 1000_00, ivaCents: 160_00, ivaRetenidoCents: 1066_70, totalCents: 93_30 }
    await expect(createExpense('v1', mal, { staffId: 's' })).rejects.toThrow(/IVA retenido/)
    // Ni un centavo: el IVA acreditable de ese mes saldría en −$0.01 (Codex plan r1 #3).
    await expect(createExpense('v1', { ...mal, ivaRetenidoCents: 160_01, totalCents: 999_99 }, { staffId: 's' })).rejects.toThrow(
      /IVA retenido/,
    )
    const todo = { ...mal, ivaRetenidoCents: 160_00, totalCents: 1000_00 }
    await expect(createExpense('v1', todo, { staffId: 's' })).resolves.toBeDefined()
  })

  it('subtotal <= 0 y montos negativos → BadRequestError', async () => {
    await expect(createExpense('v1', { ...BASE, subtotalCents: 0 }, { staffId: 's' })).rejects.toThrow(BadRequestError)
    await expect(createExpense('v1', { ...BASE, descuentoCents: -1 }, { staffId: 's' })).rejects.toThrow(/negativ/i)
  })

  // hz:5c5a6715:D3, Codex r2 #4: con el IVA el total seguía saliendo positivo y cuadraba, pero la póliza no se podía armar.
  it('un descuento mayor que el subtotal se rechaza, aunque el total cuadre', async () => {
    const mal = { ...BASE, subtotalCents: 100_00, descuentoCents: 110_00, ivaCents: 16_00, totalCents: 6_00 }
    await expect(createExpense('v1', mal, { staffId: 's' })).rejects.toThrow('El descuento no puede ser mayor que el subtotal.')
    const todo = { ...BASE, subtotalCents: 100_00, descuentoCents: 100_00, ivaCents: 16_00, totalCents: 16_00 }
    await expect(createExpense('v1', todo, { staffId: 's' })).resolves.toBeDefined()
  })

  it('dedupeKey = UUID si existe; si no, composición estable', async () => {
    await createExpense('v1', { ...BASE, uuid: 'abcd-1234' }, { staffId: 's' })
    expect(p.expense.create.mock.calls[0][0].data.dedupeKey).toBe('ABCD-1234')
    jest.clearAllMocks()
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', type: 'AUTO_SERVICE' })
    p.fiscalEmisor.findFirst.mockResolvedValue(null)
    p.expense.create.mockImplementation(echoCreate)
    await createExpense('v1', { ...BASE, folio: 'F-9' }, { staffId: 's' })
    expect(p.expense.create.mock.calls[0][0].data.dedupeKey).toBe('AAA010101AAA|2026-06-10|11600|F-9')
  })

  it('duplicado (P2002) → BadRequestError legible', async () => {
    p.expense.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }))
    await expect(createExpense('v1', BASE, { staffId: 's' })).rejects.toThrow(/ya fue registrado/i)
  })
})

describe('listExpenses', () => {
  it('sin RFC → needsFiscalSetup, sin consultar', async () => {
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: null, type: 'AUTO_SERVICE' })
    const r = await listExpenses('v1')
    expect(r.needsFiscalSetup).toBe(true)
    expect(p.expense.findMany).not.toHaveBeenCalled()
  })

  // Fila completa de Expense (lo que devuelve la DB) para que mapExpense no truene.
  const row = (over: Record<string, unknown>) => ({
    id: 'exp1',
    proveedorRfc: 'AAA010101AAA',
    proveedorNombre: 'Prov',
    tipoTercero: 'NACIONAL',
    comprobanteTipo: 'INGRESO',
    metodoPago: 'PUE',
    categoria: 'GASTO_GENERAL',
    fechaEmision: new Date('2026-06-10T12:00:00.000Z'),
    fechaPago: null,
    subtotalCents: 100_00,
    descuentoCents: 0,
    ivaCents: 16_00,
    iva16Cents: 16_00,
    iva8Cents: 0,
    iepsCents: 0,
    isrRetenidoCents: 0,
    ivaRetenidoCents: 0,
    totalCents: 116_00,
    deducible: true,
    ivaAcreditable: true,
    paymentStatus: 'PAID',
    paidCents: 116_00,
    paidPeriod: '2026-06',
    posted: false,
    uuid: null,
    serie: null,
    folio: null,
    source: 'MANUAL',
    status: 'REGISTERED',
    createdAt: new Date('2026-06-10T12:00:00.000Z'),
    ...over,
  })

  const grupo = (deducible: boolean, n: number, total: number, iva: number, subtotal: number) => ({
    deducible,
    _sum: { totalCents: total, ivaCents: iva, subtotalCents: subtotal, descuentoCents: 0, iepsCents: 0 },
    _count: { _all: n },
  })

  it('el resumen suma todo lo que cumple el filtro, no la página (excluye no-deducible del base)', async () => {
    p.expense.findMany.mockResolvedValue([row({})])
    p.expense.groupBy.mockResolvedValue([grupo(true, 300, 348_00, 48_00, 300_00), grupo(false, 1, 58_00, 8_00, 50_00)])
    const r = await listExpenses('v1', { period: '2026-06' })
    expect(r.summary).toEqual({ count: 301, totalCents: 406_00, ivaCents: 56_00, deducibleCents: 300_00 })
    expect(p.expense.groupBy.mock.calls[0][0].where).toEqual(p.expense.findMany.mock.calls[0][0].where)
    // Lista y resumen, de la misma foto: si no, una factura que entra en medio sale en uno y no en la otra.
    expect(p.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: 'RepeatableRead' })
  })

  it('si caben más, da cómo seguir y no enseña la fila de sobra; pedir de más no pasa de 500', async () => {
    p.expense.findMany.mockResolvedValue([row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' })])
    const r = await listExpenses('v1', { limit: 2 })
    expect(r.expenses.map(e => e.id)).toEqual(['a', 'b'])
    expect(r.nextCursor).toEqual(expect.any(String))
    await listExpenses('v1', { limit: 1_000_000 })
    expect(p.expense.findMany.mock.calls[1][0].take).toBe(501)
  })

  it('un cursor que no es nuestro → BadRequestError', async () => {
    await expect(listExpenses('v1', { cursor: 'basura' })).rejects.toThrow(BadRequestError)
  })

  it('filtro por periodo arma rango UTC [mes, mes+1) sobre fechaEmision', async () => {
    await listExpenses('v1', { period: '2026-06' })
    const where = p.expense.findMany.mock.calls[0][0].where
    expect(where.fechaEmision.gte.toISOString()).toBe('2026-06-01T00:00:00.000Z')
    expect(where.fechaEmision.lt.toISOString()).toBe('2026-07-01T00:00:00.000Z')
    expect(where.status).toBe('REGISTERED') // por defecto solo no-cancelados
  })

  it('periodo inválido → BadRequestError', async () => {
    await expect(listExpenses('v1', { period: '2026/06' })).rejects.toThrow(BadRequestError)
  })
})

describe('getAcreditablePagado', () => {
  it('sin RFC → null', async () => {
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: null, type: 'AUTO_SERVICE' })
    expect(await getAcreditablePagado('v1', '2026-06')).toBeNull()
  })

  const grupo = (paidPeriod: string, acreditable: boolean, iva: number, ivaRet: number, isrRet: number, n: number) => ({
    comprobanteTipo: 'INGRESO',
    paidPeriod,
    deducible: acreditable,
    ivaAcreditable: acreditable,
    _sum: { ivaCents: iva, ivaRetenidoCents: ivaRet, isrRetenidoCents: isrRet },
    _count: { _all: n },
  })

  // hz:f2a864fc:D2 · LIVA 5-IV: lo que se le retuvo al proveedor se acredita en la declaración que sigue a la del mes en que se enteró.
  it('🔴 lo retenido a proveedores se resta el mes siguiente; retenciones de todos los pagados; en UNA lectura', async () => {
    p.expense.groupBy.mockResolvedValue([
      grupo('2026-05', true, 160_00, 106_67, 100_00, 1),
      grupo('2026-05', false, 480_00, 320_00, 300_00, 1), // no deducible: ni entonces ni después
      grupo('2026-06', true, 32_00, 5_00, 10_00, 3),
      { ...grupo('2026-06', true, 8_00, 0, 0, 1), ivaAcreditable: false },
      grupo('2026-06', false, 480_00, 320_00, 300_00, 1),
      { ...grupo('2026-06', true, 16_00, 1_00, 0, 1), comprobanteTipo: 'EGRESO' }, // nota de crédito: hubo movimiento, pero no suma IVA
    ])
    expect(await getAcreditablePagado('v1', '2026-06')).toMatchObject({
      acreditablePagadoCents: 32_00 - 5_00 + 106_67,
      retenidoMesAnteriorCents: 106_67,
      retenidoPorAcreditarCents: 5_00,
      expenseCount: 3,
      gastosPagados: 6, // también los que no se acreditan
      ivaRetenidoTercerosCents: 325_00,
      isrRetenidoTercerosCents: 310_00,
    })
    // Dos lecturas podían mezclar el antes y el después de un pago (Codex código r1 #6).
    expect(p.expense.groupBy).toHaveBeenCalledTimes(1)
    expect(p.expense.groupBy.mock.calls[0][0].where).toEqual({
      rfc: 'EKU9003173C9',
      paymentStatus: 'PAID',
      paidPeriod: { in: ['2026-05', '2026-06'] },
      status: 'REGISTERED',
    })
  })

  it('en enero, el mes anterior es diciembre del año pasado', async () => {
    p.expense.groupBy.mockResolvedValue([grupo('2025-12', true, 160_00, 106_67, 0, 1)])
    expect(await getAcreditablePagado('v1', '2026-01')).toMatchObject({ acreditablePagadoCents: 106_67, ivaRetenidoTercerosCents: 0 })
    expect(p.expense.groupBy.mock.calls[0][0].where.paidPeriod).toEqual({ in: ['2025-12', '2026-01'] })
  })

  it('sin gastos → 0 (no null) cuando hay RFC', async () => {
    p.expense.groupBy.mockResolvedValue([])
    expect(await getAcreditablePagado('v1', '2026-06')).toMatchObject({
      acreditablePagadoCents: 0,
      ivaRetenidoTercerosCents: 0,
      expenseCount: 0,
    })
  })

  it('periodo inválido → BadRequestError', async () => {
    await expect(getAcreditablePagado('v1', '2026')).rejects.toThrow(BadRequestError)
  })
})

describe('sugerencia de activo fijo por monto (sugerir + confirmar a mano)', () => {
  // Por su importe, un gasto GENERAL/OTRO ≥ $5,000 (subtotal) SUGIERE registrarse como activo fijo.
  // Solo sugiere — nada se deprecia sin que el usuario lo confirme en Activos fijos.
  const ASSETY = { subtotalCents: 6_000_00, ivaCents: 960_00, totalCents: 6_960_00 }

  it('gasto general ≥ $5,000 → sugiere activo fijo', async () => {
    const e = await createExpense('v1', { ...BASE, ...ASSETY }, { staffId: 's' })
    expect(e.fixedAssetSuggestion).toBe(true)
  })

  it('categoría OTRO ≥ $5,000 → también sugiere', async () => {
    const e = await createExpense('v1', { ...BASE, ...ASSETY, categoria: 'OTRO' }, { staffId: 's' })
    expect(e.fixedAssetSuggestion).toBe(true)
  })

  it('combustible / arrendamiento grandes → NO sugiere (no son bienes)', async () => {
    const c = await createExpense('v1', { ...BASE, ...ASSETY, categoria: 'COMBUSTIBLE' }, { staffId: 's' })
    expect(c.fixedAssetSuggestion).toBe(false)
    const r = await createExpense('v1', { ...BASE, ...ASSETY, categoria: 'ARRENDAMIENTO', folio: 'F2' }, { staffId: 's' })
    expect(r.fixedAssetSuggestion).toBe(false)
  })

  it('gasto chico → NO sugiere', async () => {
    const e = await createExpense('v1', BASE, { staffId: 's' })
    expect(e.fixedAssetSuggestion).toBe(false)
  })
})

describe('importExpenseFromXml: sólo guarda lo que está en pesos (hz:57ef22f9:D2)', () => {
  const xml = (moneda: string) => `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0"
  Fecha="2026-06-10T14:30:00" SubTotal="100.00" Total="116.00" TipoDeComprobante="I" MetodoPago="PUE" ${moneda}>
  <cfdi:Emisor Rfc="AAA010101AAA" Nombre="Proveedor SA"/><cfdi:Receptor Rfc="EKU9003173C9"/>
  <cfdi:Impuestos><cfdi:Traslados>
    <cfdi:Traslado Base="100.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="16.00"/>
  </cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital UUID="6128396f-c09b-4ec6-8699-43c5f7e3b230"/></cfdi:Complemento>
</cfdi:Comprobante>`
  const enDolares = xml('Moneda="USD" TipoCambio="17.50"')

  it('en pesos se guarda', async () => {
    await importExpenseFromXml('v1', xml('Moneda="MXN"'), {})
    expect(p.expense.create.mock.calls[0][0].data.totalCents).toBe(116_00)
  })

  it('en dólares no se guarda, y el aviso trae su total en pesos', async () => {
    p.expense.findFirst.mockResolvedValue(null)
    await expect(importExpenseFromXml('v1', enDolares, {})).rejects.toThrow(/^Esta factura está en USD.*\$2,030\.00 pesos\.$/)
    await expect(importExpenseFromXml('v1', enDolares, {})).rejects.toBeInstanceOf(BadRequestError)
    expect(p.expense.create).not.toHaveBeenCalled()
  })

  it('en dólares y ya registrada a mano con su UUID: dice que ya está, no que la registre otra vez', async () => {
    p.expense.findFirst.mockResolvedValue({ id: 'exp1' })
    await expect(importExpenseFromXml('v1', enDolares, {})).rejects.toThrow(
      'Este gasto ya fue registrado (folio fiscal o comprobante duplicado).',
    )
    expect(p.expense.findFirst.mock.calls[0][0].where).toEqual({
      organizationId: 'org1',
      rfc: 'EKU9003173C9',
      dedupeKey: '6128396F-C09B-4EC6-8699-43C5F7E3B230',
    })
    expect(p.expense.create).not.toHaveBeenCalled()
  })

  it('en dólares y sin UUID no se compara con lo registrado: su importe en dólares coincidiría con uno en pesos', async () => {
    p.expense.findFirst.mockResolvedValue({ id: 'exp1' })
    const sinUuid = enDolares.replace(/ UUID="[^"]*"/, '')
    await expect(importExpenseFromXml('v1', sinUuid, {})).rejects.toThrow(/^Esta factura está en USD/)
  })

  it('🔴 sin timbrar todavía (sin folio fiscal) no entra: al llegar la timbrada se registraría dos veces (hz:f2a864fc:D1, Codex código r2 #1)', async () => {
    const enPesos = xml('Moneda="MXN"')
    const conFolio = (uuid: string) => enPesos.replace(/ UUID="[^"]*"/, uuid && ` UUID="${uuid}"`)
    const sinTimbre = [
      conFolio(''),
      enPesos.replace(/<cfdi:Complemento>.*<\/cfdi:Complemento>/, ''),
      // Un folio provisional o a medias tampoco: con el bueno haría otra llave (Codex código r3 #1).
      conFolio('PENDIENTE'),
      conFolio('6128396f-c09b-4ec6-8699-43c5f7e3b23'),
      conFolio('6128396f&#45;c09b-4ec6-8699-43c5f7e3b230'),
    ]
    for (const x of sinTimbre) await expect(importExpenseFromXml('v1', x, {})).rejects.toThrow(/no está timbrado/)
    expect(p.expense.create).not.toHaveBeenCalled()
  })
})
