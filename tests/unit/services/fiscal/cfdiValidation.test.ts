// tests/unit/services/fiscal/cfdiValidation.test.ts
import { validateBeforeStamp, PreStampInput } from '../../../../src/services/fiscal/cfdiValidation'

const ok: PreStampInput = {
  csdStatus: 'ACTIVE',
  formaPago: '01',
  receptor: {
    rfc: 'EKU9003173C9',
    razonSocial: 'ESCUELA KEMPER URGATE SA DE CV',
    regimenFiscal: '601',
    codigoPostal: '64000',
    usoCfdi: 'G03',
  },
  items: [
    {
      satProductKey: '90101500',
      satUnitKey: 'E48',
      description: 'Servicio',
      quantity: 1,
      unitPriceCents: 10000,
      discountCents: 0,
      objetoImp: '02',
      taxes: [{ type: 'IVA', factor: 'Tasa', rate: 0.16, withholding: false }],
    },
  ],
  expectedSubtotalCents: 10000,
  expectedTaxCents: 1600,
  expectedTotalCents: 11600,
}

describe('validateBeforeStamp (D1)', () => {
  it('passes a clean payload', () => {
    expect(validateBeforeStamp(ok)).toEqual({ valid: true, reasons: [] })
  })

  it('rejects a missing SAT product key (the #1 blocker)', () => {
    const r = validateBeforeStamp({ ...ok, items: [{ ...ok.items[0], satProductKey: '' }] })
    expect(r.valid).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/clave SAT|ClaveProdServ/i)
  })

  // hz:0f68e878:D2: con IVA 8 % (frontera) el SAT exige una clave con la marca del estímulo; 01010101 sólo pasa en la factura global.
  describe('IVA 8 % (frontera) con la clave genérica 01010101', () => {
    const ocho = {
      ...ok.items[0],
      description: 'Café americano',
      taxes: [{ type: 'IVA' as const, factor: 'Tasa' as const, rate: 0.08, withholding: false }],
    }
    const con = (it: PreStampInput['items'][number], extra: Partial<PreStampInput> = {}) =>
      validateBeforeStamp({ ...ok, items: [it], expectedTaxCents: 800, expectedTotalCents: 10800, ...extra })

    it('detiene la factura de un cliente y dice qué producto y qué hacer', () => {
      const r = con({ ...ocho, satProductKey: '01010101' })
      expect(r.valid).toBe(false)
      expect(r.reasons).toEqual([
        'Concepto 1 ("Café americano") lleva IVA 8 % (frontera) con la clave genérica del SAT (01010101), que el SAT sólo acepta en la factura global. Ponle su clave de producto SAT en el menú y vuelve a facturar.',
      ])
    })

    it('al de un encargo, que no está en el menú, lo manda a Configuración › Encargos', () => {
      expect(con({ ...ocho, satProductKey: '01010101' }, { esEncargo: true }).reasons).toEqual([
        'Concepto 1 ("Café americano") lleva IVA 8 % (frontera) con la clave genérica del SAT (01010101), que el SAT sólo acepta en la factura global. Ponle su clave de producto SAT en Configuración › Encargos y vuelve a facturar.',
      ])
    })

    it('deja pasar el 8 % con su propia clave, el 16 % con la genérica, la global y la nota de la global', () => {
      expect(con({ ...ocho, satProductKey: '90101500' }).valid).toBe(true)
      expect(con({ ...ok.items[0], satProductKey: '01010101' }, { expectedTaxCents: 1600, expectedTotalCents: 11600 }).valid).toBe(true)
      const publico = { ...ok.receptor, rfc: 'XAXX010101000' }
      expect(con({ ...ocho, satProductKey: '01010101' }, { isGlobal: true, receptor: publico }).valid).toBe(true)
      expect(con({ ...ocho, satProductKey: '01010101' }, { relacionadaConGlobal: true, receptor: publico }).valid).toBe(true)
    })
  })

  it('rejects a bad RFC and a non-5-digit CP', () => {
    expect(validateBeforeStamp({ ...ok, receptor: { ...ok.receptor, rfc: 'BAD' } }).valid).toBe(false)
    expect(validateBeforeStamp({ ...ok, receptor: { ...ok.receptor, codigoPostal: '123' } }).valid).toBe(false)
  })

  it('rejects when money does not cuadrar al centavo', () => {
    const r = validateBeforeStamp({ ...ok, expectedTotalCents: 11601 })
    expect(r.valid).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/centavo|no cuadra/i)
  })

  it('rejects when the emisor CSD is not ACTIVE', () => {
    expect(validateBeforeStamp({ ...ok, csdStatus: 'EXPIRED' }).valid).toBe(false)
    expect(validateBeforeStamp({ ...ok, csdStatus: 'RESTRICTED' }).valid).toBe(false)
  })

  // hz:b0c28cec:D3 (Codex r3 #1): nadie pasa el CSD a EXPIRED al vencer; un CSD «ACTIVE» con la fecha pasada no se manda al PAC.
  it('rejects an ACTIVE CSD whose expiry date already passed, and keeps a future or unknown date valid', () => {
    const vencido = validateBeforeStamp({ ...ok, csdStatus: 'ACTIVE', csdExpiresAt: new Date(Date.now() - 60_000) })
    expect(vencido.valid).toBe(false)
    expect(vencido.reasons.join(' ')).toMatch(/venci/i)
    expect(validateBeforeStamp({ ...ok, csdStatus: 'ACTIVE', csdExpiresAt: new Date(Date.now() + 86_400_000) }).valid).toBe(true)
    expect(validateBeforeStamp({ ...ok, csdStatus: 'ACTIVE', csdExpiresAt: null }).valid).toBe(true)
  })

  it('rejects objetoImp 02 with no traslado, and 01 with a traslado', () => {
    expect(validateBeforeStamp({ ...ok, items: [{ ...ok.items[0], objetoImp: '02', taxes: [] }] }).valid).toBe(false)
    expect(
      validateBeforeStamp({
        ...ok,
        items: [
          {
            ...ok.items[0],
            objetoImp: '01',
            taxes: [{ type: 'IVA', factor: 'Tasa', rate: 0.16, withholding: false }],
          },
        ],
      }).valid,
    ).toBe(false)
  })

  // ── XAXX010101000 "Público en General" gating ────────────────────────────

  it('rejects XAXX010101000 on an individual CFDI (isGlobal omitted → false)', () => {
    const r = validateBeforeStamp({
      ...ok,
      receptor: { ...ok.receptor, rfc: 'XAXX010101000' },
    })
    expect(r.valid).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/Público en General|global/i)
  })

  it('rejects XAXX010101000 on an individual CFDI (isGlobal explicitly false)', () => {
    const r = validateBeforeStamp({
      ...ok,
      receptor: { ...ok.receptor, rfc: 'XAXX010101000' },
      isGlobal: false,
    })
    expect(r.valid).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/Público en General|global/i)
  })

  it('allows XAXX010101000 on the global CFDI (isGlobal: true)', () => {
    const r = validateBeforeStamp({
      ...ok,
      receptor: { ...ok.receptor, rfc: 'XAXX010101000' },
      isGlobal: true,
    })
    // The XAXX reason must NOT appear; other fields may still be valid
    const xaxxReason = r.reasons.find(reason => /Público en General|XAXX/i.test(reason))
    expect(xaxxReason).toBeUndefined()
  })

  // ── C2 · Tarea 8: la nota de crédito RELACIONADA con una global lleva el mismo Público en General ──
  it('🔴 C2 T8: una nota relacionada con una global (relacionadaConGlobal) admite XAXX010101000, 616 y G02', () => {
    const r = validateBeforeStamp({
      ...ok,
      receptor: { rfc: 'XAXX010101000', razonSocial: 'PÚBLICO EN GENERAL', regimenFiscal: '616', codigoPostal: '01000', usoCfdi: 'G02' },
      relacionadaConGlobal: true,
    })
    expect(r).toEqual({ valid: true, reasons: [] })
  })

  it('control — C2 T8: sin relacionadaConGlobal (o en false) una factura o nota individual sigue rechazando XAXX010101000', () => {
    for (const relacionadaConGlobal of [undefined, false]) {
      const r = validateBeforeStamp({ ...ok, receptor: { ...ok.receptor, rfc: 'XAXX010101000' }, relacionadaConGlobal })
      expect(r.valid).toBe(false)
      expect(r.reasons.join(' ')).toMatch(/Público en General/)
    }
  })
})
