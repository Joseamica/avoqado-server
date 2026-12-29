/**
 * Unit tests (mock-first) para la DIOT (Declaración Informativa de Operaciones con Terceros).
 *  - agrupa los gastos PAGADOS/acreditables del periodo por proveedor + tipo de tercero;
 *  - mapea tipoTercero → código DIOT (04/05/15) y deriva la base por tasa;
 *  - lo pagado que no se acredita también sale, aparte (LIVA 32-VIII);
 *  - cuadraConIvaFlujo: Σ IVA acreditable de la DIOT == Σ ivaCents de los gastos acreditables.
 */
import { BadRequestError } from '../../../src/errors/AppError'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: jest.fn() }, fiscalEmisor: { findFirst: jest.fn() }, expense: { findMany: jest.fn() } },
}))

import prisma from '../../../src/utils/prismaClient'
import { getDiot } from '../../../src/services/fiscal/diot.service'

const p = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  fiscalEmisor: { findFirst: jest.Mock }
  expense: { findMany: jest.Mock }
}

// Fila de gasto (lo que selecciona getDiot).
const g = (over: Record<string, unknown> = {}) => ({
  proveedorRfc: 'AAA010101AAA',
  proveedorNombre: 'Proveedor SA',
  tipoTercero: 'NACIONAL',
  ivaCents: 16_00,
  iva16Cents: 16_00,
  iva16BaseCents: null,
  iva8Cents: 0,
  iva8BaseCents: null,
  iva0BaseCents: 0,
  exentoBaseCents: 0,
  ivaRetenidoCents: 0,
  deducible: true,
  ivaAcreditable: true,
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', type: 'AUTO_SERVICE' })
  p.fiscalEmisor.findFirst.mockResolvedValue(null)
  p.expense.findMany.mockResolvedValue([])
})

it('sin RFC → needsFiscalSetup', async () => {
  p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: null, type: 'AUTO_SERVICE' })
  const r = await getDiot('v1', '2026-06')
  expect(r.needsFiscalSetup).toBe(true)
  expect(p.expense.findMany).not.toHaveBeenCalled()
})

it('periodo inválido → BadRequestError', async () => {
  await expect(getDiot('v1', '2026-13')).rejects.toThrow(BadRequestError)
})

it('agrupa por proveedor, deriva base 16% y mapea código de tercero', async () => {
  p.expense.findMany.mockResolvedValue([
    g({ proveedorRfc: 'AAA010101AAA', ivaCents: 16_00, iva16Cents: 16_00 }),
    g({ proveedorRfc: 'AAA010101AAA', ivaCents: 32_00, iva16Cents: 32_00 }), // mismo proveedor → se suma
    g({ proveedorRfc: 'BBB020202BB2', proveedorNombre: 'Otro', tipoTercero: 'EXTRANJERO', ivaCents: 8_00, iva16Cents: 8_00 }),
  ])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows).toHaveLength(2)
  const aaa = r.rows.find(x => x.proveedorRfc === 'AAA010101AAA')!
  expect(aaa.iva16Cents).toBe(48_00) // 16 + 32
  expect(aaa.base16Cents).toBe(300_00) // round(4800/0.16)=30000
  expect(aaa.tipoTerceroCodigo).toBe('04') // NACIONAL
  expect(aaa.comprobantes).toBe(2)
  const bbb = r.rows.find(x => x.proveedorRfc === 'BBB020202BB2')!
  expect(bbb.tipoTerceroCodigo).toBe('05') // EXTRANJERO
  expect(r.totals.proveedores).toBe(2)
  expect(r.totals.ivaAcreditableCents).toBe(56_00)
})

it('cross-check cuadraConIvaFlujo: Σ IVA acreditable == Σ ivaCents', async () => {
  p.expense.findMany.mockResolvedValue([
    g({ ivaCents: 16_00, iva16Cents: 16_00 }),
    g({ ivaCents: 8_00, iva16Cents: 8_00, proveedorRfc: 'CCC030303CC3' }),
  ])
  const r = await getDiot('v1', '2026-06')
  expect(r.cuadraConIvaFlujo).toBe(true)
  expect(r.totals.ivaAcreditableCents).toBe(24_00)
})

it('tasa mixta 16% + 8% en un mismo CFDI: reparte ambas bases', async () => {
  p.expense.findMany.mockResolvedValue([g({ ivaCents: 24_00, iva16Cents: 16_00, iva8Cents: 8_00 })])
  const r = await getDiot('v1', '2026-06')
  const row = r.rows[0]
  expect(row.iva16Cents).toBe(16_00)
  expect(row.base16Cents).toBe(100_00) // 1600/0.16
  expect(row.iva8Cents).toBe(8_00)
  expect(row.base8Cents).toBe(100_00) // 800/0.08
  expect(row.ivaAcreditableCents).toBe(24_00)
})

it('🔴 reporta la base guardada, no una calculada desde el IVA (hz:45f9fb9c:D1)', async () => {
  p.expense.findMany.mockResolvedValue([
    g({ ivaCents: 400_08, iva16Cents: 400_08, iva16BaseCents: 2500_48 }), // desde el IVA saldría $2,500.50
    g({ ivaCents: 24_01, iva16Cents: 0, iva8Cents: 24_01, iva8BaseCents: 300_10 }), // y aquí $300.13
  ])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows[0]).toMatchObject({ base16Cents: 2500_48, base8Cents: 300_10 })
  expect(p.expense.findMany.mock.calls[0][0].select).toMatchObject({ iva16BaseCents: true, iva8BaseCents: true })
})

it('sin base guardada (panel de antes, CFDI 3.3) la calcula del IVA', async () => {
  p.expense.findMany.mockResolvedValue([g({ ivaCents: 24_00, iva8Cents: 8_00 })])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows[0]).toMatchObject({ base16Cents: 100_00, base8Cents: 100_00 })
})

it('🔴 cuenta los comprobantes que no dijeron cuánto se compró a cada tasa, y no adivina los que sí', async () => {
  const sinIva = { ivaCents: 0, iva16Cents: 0 }
  p.expense.findMany.mockResolvedValue([
    g({ iva16BaseCents: 100_00, iva8BaseCents: 0 }),
    g({ ...sinIva, iva16BaseCents: 0, iva8BaseCents: 0 }), // lo dijo: no causa IVA
    g({ iva16BaseCents: 0, iva8BaseCents: 0 }), // dijo $0 al 16 %: es $0, no se calcula del IVA
    g(), // un panel de antes: con IVA, su compra se calcula
    g({ ...sinIva, iva0BaseCents: 60_00 }), // y sin IVA, sólo sale lo que dijo
  ])
  expect((await getDiot('v1', '2026-06')).totals).toMatchObject({
    comprobantes: 5,
    comprobantesSinTasa: 2,
    base16Cents: 200_00,
    base0Cents: 60_00,
  })
})

it('IVA sin desglose 16/8 → todo se asume 16%', async () => {
  p.expense.findMany.mockResolvedValue([g({ ivaCents: 16_00, iva16Cents: 0, iva8Cents: 0 })])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows[0].iva16Cents).toBe(16_00)
})

it('retenciones, tasa 0 y exento se acumulan', async () => {
  p.expense.findMany.mockResolvedValue([g({ ivaRetenidoCents: 5_00, iva0BaseCents: 100_00, exentoBaseCents: 50_00 })])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows[0].ivaRetenidoCents).toBe(5_00)
  expect(r.rows[0].base0Cents).toBe(100_00)
  expect(r.rows[0].exentoCents).toBe(50_00)
})

it('un gasto pagado que no se acredita sale aparte: su base cuenta, su IVA no se suma al acreditable', async () => {
  p.expense.findMany.mockResolvedValue([
    g({ ivaCents: 16_00, iva16Cents: 16_00 }),
    // $2,900 en efectivo al mismo proveedor: no deducible (LISR 27-III).
    g({ ivaCents: 400_00, iva16Cents: 400_00, deducible: false, ivaAcreditable: false }),
  ])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows).toHaveLength(1)
  expect(r.rows[0]).toMatchObject({
    base16Cents: 2600_00, // 100 + 2,500: el valor de lo pagado, se acredite o no
    iva16Cents: 16_00,
    iva16NoAcreditableCents: 400_00,
    iva8NoAcreditableCents: 0,
    ivaAcreditableCents: 16_00,
    ivaNoAcreditableCents: 400_00,
    comprobantes: 2,
  })
  expect(r.totals).toMatchObject({ ivaAcreditableCents: 16_00, iva16NoAcreditableCents: 400_00, ivaNoAcreditableCents: 400_00 })
  expect(r.cuadraConIvaFlujo).toBe(true)
})

it.each([
  { deducible: true, ivaAcreditable: false },
  { deducible: false, ivaAcreditable: true },
])('basta uno en falso para no acreditar: %o', async campos => {
  p.expense.findMany.mockResolvedValue([g({ ivaCents: 24_00, iva16Cents: 16_00, iva8Cents: 8_00, ...campos })])
  const r = await getDiot('v1', '2026-06')
  expect(r.rows[0]).toMatchObject({
    base16Cents: 100_00,
    base8Cents: 100_00,
    iva16Cents: 0,
    iva8Cents: 0,
    ivaAcreditableCents: 0,
    iva16NoAcreditableCents: 16_00,
    iva8NoAcreditableCents: 8_00,
    ivaNoAcreditableCents: 24_00,
  })
  expect(r.cuadraConIvaFlujo).toBe(true)
})

it.each([true, false])('IVA por tasa incompleto (acreditable: %s): no se pierde nada, lo que falta cuenta al 16 %', async acreditable => {
  // $240 de IVA y sólo $160 con tasa (se puede por la API).
  p.expense.findMany.mockResolvedValue([g({ ivaCents: 240_00, iva16Cents: 160_00, deducible: acreditable, ivaAcreditable: acreditable })])
  const r = await getDiot('v1', '2026-06')
  expect(r.totals).toMatchObject({
    base16Cents: 1500_00,
    ivaAcreditableCents: acreditable ? 240_00 : 0,
    ivaNoAcreditableCents: acreditable ? 0 : 240_00,
  })
  expect(r.cuadraConIvaFlujo).toBe(true)
})

it('honorarios en efectivo: el IVA retenido sale aunque el gasto no se deduzca', async () => {
  p.expense.findMany.mockResolvedValue([g({ ivaRetenidoCents: 10_67, deducible: false, ivaAcreditable: false })])
  const r = await getDiot('v1', '2026-06')
  expect(r.totals.ivaRetenidoCents).toBe(10_67)
})

it('el filtro es PAID + INGRESO + paidPeriod (por RFC), sin pedir que sea deducible ni acreditable', async () => {
  await getDiot('v1', '2026-06')
  expect(p.expense.findMany.mock.calls[0][0].where).toEqual({
    rfc: 'EKU9003173C9',
    status: 'REGISTERED',
    comprobanteTipo: 'INGRESO',
    paymentStatus: 'PAID',
    paidPeriod: '2026-06',
  })
})
