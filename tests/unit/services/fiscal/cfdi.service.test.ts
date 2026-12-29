import { withIssueTransaction } from '../../../__helpers__/issue-cfdi-transaction'
// tests/unit/services/fiscal/cfdi.service.test.ts
import { Prisma } from '@prisma/client'
import {
  issueCfdiForOrder,
  IssueCfdiDeps,
  getCfdiStatus,
  MOTIVO_AUTOFACTURA_CON_DEVOLUCION,
  NoFacturableError,
} from '../../../../src/services/fiscal/cfdi.service'
import { ConflictError } from '../../../../src/errors/AppError'
import prisma from '../../../../src/utils/prismaClient'

/** Helper: build a realistic P2002 unique-violation error as Prisma would throw. */
function makeP2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`idempotencyKey`)', {
    code: 'P2002',
    clientVersion: 'x',
    meta: { target: ['idempotencyKey'] },
  })
}

const D = (n: number) => new Prisma.Decimal(n)
const PRODUCTO_16 = { satProductKey: '90101500', satUnitKey: 'E48', objetoImp: '02', taxRate: D(0.16), category: null }
// Use a real individual RFC for the happy-path/default service tests.
// XAXX010101000 ("Público en General") is only valid on the global CFDI; individual issuance blocks it.
const receptor = {
  rfc: 'EKU9003173C9',
  razonSocial: 'ESCUELA KEMPER URGATE SA DE CV',
  regimenFiscal: '601',
  codigoPostal: '64000',
  usoCfdi: 'G03',
}

function makeDeps(over: Partial<IssueCfdiDeps> = {}): IssueCfdiDeps {
  const stamped = {
    providerInvoiceId: 'fa1',
    uuid: 'UUID-1',
    serie: 'F',
    folio: '2',
    totalCents: 11600,
    stampedAt: new Date(),
    status: 'valid' as const,
  }
  return withIssueTransaction({
    findExistingCfdi: jest.fn().mockResolvedValue(null),
    // By default, reservation succeeds (no conflict)
    reserveCfdi: jest.fn().mockImplementation(async data => ({ id: 'cfdi1', ...data })),
    // Por default este proceso gana el reclamo del intento (la carrera se prueba aparte)
    claimCfdi: jest.fn().mockResolvedValue(true),
    // Como el dep real: escribe sólo las URLs (jamás el estado) y devuelve la fila completa.
    persistArtifacts: jest.fn().mockImplementation(async (_llave, urls) => ({ id: 'cfdi1', status: 'STAMPED', ...urls })),
    loadOrderForCfdi: jest.fn().mockResolvedValue({
      venueId: 'v1',
      venueSlug: 'demo',
      venueType: 'RESTAURANT',
      emisor: { id: 'e1', provider: 'FACTURAPI', providerKeyEnc: null, csdStatus: 'ACTIVE', serie: 'F' },
      facturacionEnabled: true,
      autofacturaEnabled: true,
      paymentMethod: 'CASH',
      metodoPago: 'PUE',
      subtotalCents: 10000,
      taxCents: 1600,
      totalCents: 11600,
      paidCents: 11600,
      order: {
        clasificacion: 'TODO_16',
        renglonesOrigen: [],
        venueType: 'RESTAURANT',
        tipAmount: D(0),
        items: [
          {
            productName: 'X',
            quantity: 1,
            unitPrice: D(100),
            discountAmount: D(0),
            product: { satProductKey: '90101500', satUnitKey: 'E48', objetoImp: '02', taxRate: D(0.16), category: null },
          },
        ],
      },
    }),
    resolveProvider: jest.fn().mockReturnValue({
      name: 'facturapi',
      createInvoice: jest.fn().mockResolvedValue(stamped),
      // C2 · T5 ronda 1 (M3): un comprobante con sus totales; sin ellos no hay `xmlConceptos` (nunca se inventan).
      downloadXml: jest.fn().mockResolvedValue(Buffer.from('<Comprobante SubTotal="100.00" Total="116.00"/>')),
      downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
    } as any),
    storeArtifact: jest.fn().mockImplementation(async (_b, path) => `https://cdn/${path}`),
    persistCfdi: jest.fn().mockImplementation(async data => ({ id: 'cfdi1', ...data })),
    ...over,
  })
}

describe('issueCfdiForOrder', () => {
  it('happy path: validates, stamps, stores XML/PDF, persists STAMPED', async () => {
    const deps = makeDeps()
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
    expect(res.cfdi.uuid).toBe('UUID-1')
    expect(deps.storeArtifact).toHaveBeenCalledTimes(2) // xml + pdf
    // El TIMBRE se persiste una vez; las URLs van por `persistArtifacts`, que nunca toca el estado
    // fiscal (si no, una cancelación ocurrida durante la descarga se revertiría — Codex P1-4).
    const calls = (deps.persistCfdi as jest.Mock).mock.calls.map(c => c[0])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ status: 'STAMPED', uuid: 'UUID-1' })
    expect(calls[0].xmlUrl ?? null).toBeNull()
    const [llave, urls] = (deps.persistArtifacts as jest.Mock).mock.calls[0]
    expect(llave).toBe('cfdi-order-o1')
    // C2 · T5: los archivos llevan también los conceptos del XML (evidencia, no estado fiscal).
    expect(Object.keys(urls).sort()).toEqual(['pdfUrl', 'taxBreakdown', 'xmlConceptos', 'xmlUrl'])
    expect(urls.xmlUrl).toMatch(/\.xml$/)
  })

  it('passes externalId = idempotencyKey to createInvoice so the PAC stamps external_id', async () => {
    const createInvoice = jest.fn().mockResolvedValue({
      providerInvoiceId: 'fa1',
      uuid: 'UUID-1',
      serie: 'F',
      folio: '2',
      totalCents: 11600,
      stampedAt: new Date(),
      status: 'valid' as const,
    })
    const deps = makeDeps({
      resolveProvider: jest.fn().mockReturnValue({
        name: 'facturapi',
        createInvoice,
        downloadXml: jest.fn().mockResolvedValue(Buffer.from('<Comprobante/>')),
        downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
      } as any),
    })
    await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(createInvoice).toHaveBeenCalledTimes(1)
    const invoiceParams = createInvoice.mock.calls[0][0]
    // externalId must equal the idempotencyKey built from orderId
    expect(invoiceParams.externalId).toBe('cfdi-order-o1#1')
    expect(invoiceParams.idempotencyKey).toBe('cfdi-order-o1#1')
  })

  it('REGRESSION: a GROSS (IVA-included) order stamps tax_included so the CFDI total == what was paid', async () => {
    // The over-invoicing bug: TPV orders carry IVA-included prices (taxAmount=0). The PAC must be told
    // the price already includes IVA, otherwise it adds 16% on top and the CFDI total exceeds the ticket.
    const createInvoice = jest.fn().mockResolvedValue({
      providerInvoiceId: 'fa1',
      uuid: 'UUID-1',
      serie: 'F',
      folio: '2',
      totalCents: 11600,
      stampedAt: new Date(),
      status: 'valid' as const,
    })
    const deps = makeDeps({
      loadOrderForCfdi: jest.fn().mockResolvedValue({
        venueId: 'v1',
        venueSlug: 'demo',
        venueType: 'RESTAURANT',
        emisor: { id: 'e1', provider: 'FACTURAPI', providerKeyEnc: null, csdStatus: 'ACTIVE', serie: 'F' },
        facturacionEnabled: true,
        autofacturaEnabled: true,
        paymentMethod: 'CASH',
        metodoPago: 'PUE',
        // derived gross breakdown: 116 paid → 100 base + 16 IVA
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
        paidCents: 11600,
        order: {
          clasificacion: 'TODO_16',
          renglonesOrigen: [],
          venueType: 'RESTAURANT',
          tipAmount: D(0),
          pricesIncludeIva: true, // ← gross convention
          items: [
            {
              productName: 'X',
              quantity: 1,
              unitPrice: D(116), // IVA-included price the customer paid
              discountAmount: D(0),
              product: { satProductKey: '90101500', satUnitKey: 'E48', objetoImp: '02', taxRate: D(0.16), category: null },
            },
          ],
        },
      }),
      resolveProvider: jest.fn().mockReturnValue({
        name: 'facturapi',
        createInvoice,
        downloadXml: jest.fn().mockResolvedValue(Buffer.from('<Comprobante/>')),
        downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
      } as any),
    })

    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')

    const sentItem = createInvoice.mock.calls[0][0].items[0]
    expect(sentItem.taxIncluded).toBe(true) // PAC keeps the gross → stamped total stays 116, not 134.56
    expect(sentItem.unitPriceCents).toBe(11600) // sends the IVA-included price the customer actually paid
    // and the persisted row records the real split (taxCents ≠ 0), cuadra al centavo
    const persisted = (deps.reserveCfdi as jest.Mock).mock.calls[0][0]
    expect(persisted.subtotalCents + persisted.taxCents).toBe(persisted.totalCents)
    expect(persisted.totalCents).toBe(11600)
  })

  it('idempotent: returns the existing STAMPED Cfdi without calling the PAC — y avisa que NO es nueva (Codex R3-2)', async () => {
    const existing = { id: 'c0', status: 'STAMPED', uuid: 'OLD' }
    const deps = makeDeps({ findExistingCfdi: jest.fn().mockResolvedValue(existing) })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
    expect(res.cfdi.uuid).toBe('OLD')
    // Sin la marca, el dashboard y la autofactura responden 201/200 «facturada» y escriben un CFDI_ISSUED falso.
    expect(res.alreadyIssued).toBe(true)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('🔴 carrera: otra petición timbró la MISMA llave entre la consulta y la reserva ⇒ también avisa que NO es nueva', async () => {
    const timbrada = {
      id: 'c0',
      status: 'STAMPED',
      uuid: 'GANO-LA-OTRA',
      protocoloIva: 1,
      venueId: 'v1',
      fiscalEmisor: {},
      venue: { slug: 's' },
    }
    const deps = makeDeps({ findExistingCfdi: jest.fn().mockResolvedValueOnce(null).mockResolvedValue(timbrada) })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res).toMatchObject({ status: 'STAMPED', alreadyIssued: true })
    expect(res.cfdi.uuid).toBe('GANO-LA-OTRA')
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('tenant isolation: rejects an order whose venue ≠ expectedVenueId, never calls the PAC', async () => {
    const deps = makeDeps() // loadOrderForCfdi returns venueId 'v1'
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, expectedVenueId: 'OTHER' }, deps)).rejects.toThrow(/not found/)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
    expect(deps.persistCfdi).not.toHaveBeenCalled()
  })

  it('validation failure: never calls the PAC, persists VALIDATION_FAILED with reasons', async () => {
    const deps = makeDeps()
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor: { ...receptor, rfc: 'BAD' }, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons && res.reasons.length).toBeGreaterThan(0)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  // hz:0f68e878:D2: un producto al 8 % (frontera) con la clave genérica no se manda al PAC (el SAT lo rechaza con CFDI40999).
  it('IVA 8 % con la clave genérica 01010101: NO llama al PAC y persiste VALIDATION_FAILED diciendo qué producto', async () => {
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    const item = { ...base.order.items[0], productName: 'Café americano' }
    item.product = { ...item.product, satProductKey: '01010101', satUnitKey: 'H87', taxRate: D(0.08) }
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({
      ...base,
      taxCents: 800,
      totalCents: 10800,
      paidCents: 10800,
      order: { ...base.order, clasificacion: 'MIXTA', items: [item] },
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons?.join(' ')).toMatch(/"Café americano"\) lleva IVA 8 % \(frontera\) con la clave genérica del SAT \(01010101\)/)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  // Testarudo 21-sep-2026: se timbraron facturas por MENOS de lo cobrado (extras ignorados). El motor
  // ya carga los extras; esta barrera es la red de seguridad para cualquier otra deriva de datos.
  it('BARRERA de dinero: si el total de la factura ≠ lo pagado, NO llama al PAC y persiste VALIDATION_FAILED con la razón', async () => {
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, paidCents: 12180 }) // cobró 121.80, la factura dice 116.00
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons?.join(' ')).toMatch(/\$116\.00.*\$121\.80/)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
    expect((deps.reserveCfdi as jest.Mock).mock.calls[0][0].status).toBe('VALIDATION_FAILED')
  })

  it('SOBRE SEGURO: una orden con unsupportedReasons NO llama al PAC y responde VALIDATION_FAILED con esa razón', async () => {
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({
      ...base,
      paidCents: 12600, // ≠ documento (11600) a propósito: el cargo por servicio quedó fuera del documento
      unsupportedReasons: ['La cuenta lleva cargo por servicio; la facturación de cargos por servicio llega en la siguiente versión.'],
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons?.join(' ')).toMatch(/cargo por servicio/)
    expect(res.reasons?.join(' ')).not.toMatch(/no coincide con lo cobrado/) // la razón del sobre no se apila con el desajuste
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('BARRERA de dinero: con paidCents == totalCents timbra normal (control positivo)', async () => {
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, paidCents: 11600 })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
  })

  it('BARRERA de dinero: compara el DOCUMENTO que se manda (conceptos como los calcula el PAC), no los agregados de la orden', async () => {
    // Orden NET (precios sin IVA): concepto 100 + 16% = 116 al PAC. Si la orden dice total 120 y se
    // cobraron 120, los agregados cuadran pero el documento diría 116: no se timbra.
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({
      ...base,
      subtotalCents: 10345,
      taxCents: 1655,
      totalCents: 12000,
      paidCents: 12000,
      order: { ...base.order, pricesIncludeIva: false }, // items: 1 × 100 neto, tasa 0.16
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons?.join(' ')).toMatch(/\$116\.00.*\$120\.00/)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  // B3a Tarea 6b: el motor compara el documento que SE MANDA sumado como el PAC (R5 del sandbox: $65 con 2.33 + $5 con 0.17 da
  // $67.49), no la suma por concepto (que daba $67.50 y lo dejaba pasar). Aquí el bundle llega como si el cargador no lo cuadrara.
  const r5 = (descuentoCafe: number) => ({
    subtotalCents: 5819,
    taxCents: 931,
    totalCents: 6750,
    paidCents: 6750,
    order: {
      clasificacion: 'TODO_16',
      renglonesOrigen: [],
      venueType: 'RESTAURANT',
      tipAmount: D(0),
      pricesIncludeIva: true,
      items: [
        { productName: 'CAPUCCINO', quantity: 1, unitPrice: D(65), discountAmount: D(descuentoCafe), product: PRODUCTO_16 },
        { productName: 'Deslactosada (CAPUCCINO)', quantity: 1, unitPrice: D(5), discountAmount: D(0.17), product: PRODUCTO_16 },
      ],
    },
  })
  const MOTIVO_R5 =
    'El total de la factura ($67.49) no coincide con lo cobrado ($67.50). No se timbró; revisa la cuenta o repórtala a soporte.'

  it('6b, BARRERA de dinero con entrada: el documento del R5 sumado como el PAC da $67.49 contra $67.50 ⇒ no llama al PAC', async () => {
    const createInvoice = jest.fn()
    const deps = makeDeps({ resolveProvider: jest.fn().mockReturnValue({ name: 'facturapi', createInvoice } as any) })
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, ...r5(2.33) })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('VALIDATION_FAILED')
    expect(res.reasons).toEqual([MOTIVO_R5])
    expect(createInvoice).not.toHaveBeenCalled()
  })

  it('6b, control con entrada: el R5 ya cuadrado (2.32) timbra', async () => {
    const deps = makeDeps()
    const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
    deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, ...r5(2.32) })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
  })

  describe('6b, camino legado (fila sin protocolo)', () => {
    const P2002 = Object.assign(new Error('unique'), { code: 'P2002', name: 'PrismaClientKnownRequestError' })
    const legado = (
      createInvoice = jest.fn().mockResolvedValue({
        providerInvoiceId: 'fa1',
        uuid: 'U',
        serie: 'F',
        folio: '2',
        totalCents: 6750,
        stampedAt: new Date(),
        status: 'valid',
      }),
    ) =>
      makeDeps({
        reserveCfdi: jest.fn().mockRejectedValue(Object.setPrototypeOf(P2002, Prisma.PrismaClientKnownRequestError.prototype)),
        findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c1', status: 'STAMP_FAILED', updatedAt: new Date() }),
        claimCfdi: jest.fn().mockResolvedValue(true),
        resolveProvider: jest.fn().mockReturnValue({
          name: 'facturapi',
          createInvoice,
          downloadXml: jest.fn().mockResolvedValue(Buffer.from('<Comprobante/>')),
          downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
        } as any),
      })

    it('6b, BARRERA de dinero legado: el R5 sumado como el PAC da $67.49 contra $67.50 ⇒ no llama al PAC', async () => {
      const createInvoice = jest.fn()
      const deps = legado(createInvoice)
      const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
      deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, ...r5(2.33) })
      const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
      expect(res.status).toBe('VALIDATION_FAILED')
      expect(res.reasons).toEqual([MOTIVO_R5])
      expect(createInvoice).not.toHaveBeenCalled()
    })

    it('6b, control legado: el R5 ya cuadrado (2.32) timbra', async () => {
      const deps = legado()
      const base = await (makeDeps().loadOrderForCfdi as jest.Mock)('o1')
      deps.loadOrderForCfdi = jest.fn().mockResolvedValue({ ...base, ...r5(2.32) })
      const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
      expect(res.status).toBe('STAMPED')
    })
  })

  it('tenant isolation: un CFDI ya STAMPED de OTRO venue no se devuelve por idempotencia (404), y no se toca el PAC', async () => {
    const deps = makeDeps({
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'cfdiA', status: 'STAMPED', venueId: 'venueA', pdfUrl: 'https://x/a.pdf' }),
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, expectedVenueId: 'venueB' }, deps)).rejects.toThrow(
      /not found/,
    )
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  describe('PAC error y la fila ya estaba timbrada al querer marcar la falla (Codex r4)', () => {
    const conPacCaido = (filaTimbrada: object) => {
      let pacLlamado = false
      return makeDeps({
        resolveProvider: jest.fn().mockReturnValue({
          name: 'facturapi',
          createInvoice: jest.fn(async () => {
            pacLlamado = true
            throw new Error('SAT down')
          }),
          downloadXml: jest.fn(),
          downloadPdf: jest.fn(),
        } as any),
        // La marca de falla pierde su CAS: otro proceso ya dejó la fila timbrada.
        persistCfdi: jest.fn(async (data: any) => (data.status === 'STAMP_FAILED' ? null : { id: 'cfdi1', ...data })),
        findExistingCfdi: jest.fn(async () => (pacLlamado ? filaTimbrada : null)),
      })
    }

    it('timbrada por OTRO envío (otra versión) ⇒ avisa que NO es nueva (y queda el rastro del timbre duplicado)', async () => {
      const deps = conPacCaido({ id: 'cfdi1', status: 'STAMPED', uuid: 'OTRO', attempts: 2 })
      const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
      expect(res).toMatchObject({ status: 'STAMPED', alreadyIssued: true })
    })

    it('timbrada por ESTE mismo envío (misma versión, la completó la conciliación) ⇒ éxito propio, sin la marca', async () => {
      const res = await issueCfdiForOrder(
        { orderId: 'o1', receptor, sandbox: true },
        conPacCaido({ id: 'cfdi1', status: 'STAMPED', uuid: 'MIO', attempts: 1 }),
      )
      expect(res.status).toBe('STAMPED')
      expect(res.alreadyIssued).toBeUndefined()
    })
  })

  it('PAC error: persists STAMP_FAILED with the error', async () => {
    const deps = makeDeps({
      resolveProvider: jest.fn().mockReturnValue({
        name: 'facturapi',
        createInvoice: jest.fn().mockRejectedValue(new Error('SAT down')),
        downloadXml: jest.fn(),
        downloadPdf: jest.fn(),
      } as any),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMP_FAILED')
    const persisted = (deps.persistCfdi as jest.Mock).mock.calls.at(-1)[0]
    expect(persisted.status).toBe('STAMP_FAILED')
    expect(persisted.lastError).toMatch(/SAT down/)
  })

  // ── Merchant gating tests ──────────────────────────────────────────────────

  it('rejects when facturacionEnabled is false, never calls the PAC', async () => {
    const deps = makeDeps({
      loadOrderForCfdi: jest.fn().mockResolvedValue({
        venueId: 'v1',
        venueSlug: 'demo',
        venueType: 'RESTAURANT',
        emisor: { id: 'e1', provider: 'FACTURAPI', providerKeyEnc: null, csdStatus: 'ACTIVE', serie: 'F' },
        facturacionEnabled: false,
        autofacturaEnabled: false,
        paymentMethod: 'CASH',
        metodoPago: 'PUE',
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
        order: { venueType: 'RESTAURANT', tipAmount: D(0), items: [] },
      }),
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)).rejects.toThrow(/no habilitada/i)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
    expect(deps.persistCfdi).not.toHaveBeenCalled()
  })

  // D11: el error lleva el motivo del cargador (el `message` de siempre), y nunca el de una venta de otro negocio.
  describe('D11: el motivo viaja con el error', () => {
    const conMotivo = (bundle: any, motivo: any) =>
      jest.fn().mockImplementation(async (_id: string, opts: any) => {
        opts?.explicar?.(motivo)
        return bundle
      })
    const COMERCIO = { code: 'COMERCIO_SIN_CONFIGURAR', texto: 'El comercio «PAX» no tiene la facturación configurada.', venueId: 'v1' }

    it('sin emisor ⇒ NoFacturableError con el mensaje de siempre y el motivo', async () => {
      const deps = makeDeps({ loadOrderForCfdi: conMotivo(null, COMERCIO) })
      const err = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, expectedVenueId: 'v1' }, deps).catch(e => e)
      expect(err).toBeInstanceOf(NoFacturableError)
      expect(err.message).toBe('Order o1 not found or has no fiscal emisor configured')
      expect(err.motivo).toEqual(COMERCIO)
      expect(deps.resolveProvider).not.toHaveBeenCalled()
    })

    it('SEGURIDAD: el motivo de una venta de OTRO negocio no viaja: es «not found»', async () => {
      const deps = makeDeps({ loadOrderForCfdi: conMotivo(null, { ...COMERCIO, venueId: 'otro' }) })
      const err = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, expectedVenueId: 'v1' }, deps).catch(e => e)
      expect(err).not.toBeInstanceOf(NoFacturableError)
      expect(err.message).toBe('Order o1 not found')
    })

    it('facturación apagada ⇒ el mensaje de siempre («no habilitada») con su motivo', async () => {
      const apagada = { code: 'SIN_COMERCIO_ENCENDIDO', texto: 'TEXTO', venueId: 'v1' }
      const bundle = await (makeDeps().loadOrderForCfdi as jest.Mock)()
      const deps = makeDeps({ loadOrderForCfdi: conMotivo({ ...bundle, facturacionEnabled: false }, apagada) })
      const err = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, expectedVenueId: 'v1' }, deps).catch(e => e)
      expect(err).toBeInstanceOf(NoFacturableError)
      expect(err.message).toMatch(/no habilitada/)
      expect(err.motivo).toEqual(apagada)
    })
  })

  it('rejects AUTOFACTURA_A flow when autofacturaEnabled is false, never calls the PAC', async () => {
    const deps = makeDeps({
      loadOrderForCfdi: jest.fn().mockResolvedValue({
        venueId: 'v1',
        venueSlug: 'demo',
        venueType: 'RESTAURANT',
        emisor: { id: 'e1', provider: 'FACTURAPI', providerKeyEnc: null, csdStatus: 'ACTIVE', serie: 'F' },
        facturacionEnabled: true,
        autofacturaEnabled: false,
        paymentMethod: 'CASH',
        metodoPago: 'PUE',
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
        order: { venueType: 'RESTAURANT', tipAmount: D(0), items: [] },
      }),
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true, flow: 'AUTOFACTURA_A' }, deps)).rejects.toThrow(
      /Autofactura no habilitada/i,
    )
    expect(deps.resolveProvider).not.toHaveBeenCalled()
    expect(deps.persistCfdi).not.toHaveBeenCalled()
  })

  it('proceeds to STAMPED for AUTOFACTURA_A when both flags are enabled', async () => {
    const autofacturaReceptor = {
      rfc: 'EKU9003173C9',
      razonSocial: 'ESCUELA KEMPER',
      regimenFiscal: '601',
      codigoPostal: '64000',
      usoCfdi: 'G03',
    }
    const deps = makeDeps()
    // default makeDeps has facturacionEnabled:true, autofacturaEnabled:true
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor: autofacturaReceptor, sandbox: true, flow: 'AUTOFACTURA_A' }, deps)
    expect(res.status).toBe('STAMPED')
    expect(deps.resolveProvider).toHaveBeenCalled()
  })

  // ── Concurrent double-stamp reservation tests ──────────────────────────────

  it('concurrent in-flight (fresh STAMPING): P2002 + recent STAMPING → rejects with /en proceso/, never calls PAC', async () => {
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(makeP2002()),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c0', status: 'STAMPING', updatedAt: new Date() }),
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)).rejects.toThrow(/en proceso/)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('stale STAMPING (crashed mid-stamp): P2002 + STAMPING older than TTL → reclaims and proceeds to STAMPED', async () => {
    const stale = new Date(Date.now() - 5 * 60_000) // 5 min ago (> 3 min TTL)
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(makeP2002()),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c0', status: 'STAMPING', updatedAt: stale }),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED') // not permanently locked
    expect(deps.resolveProvider).toHaveBeenCalled()
  })

  it('concurrent already succeeded (STAMPED): P2002 + existing STAMPED → returns that STAMPED without calling PAC', async () => {
    const alreadyStamped = { id: 'c0', status: 'STAMPED', uuid: 'ALREADY-UUID' }
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(makeP2002()),
      findExistingCfdi: jest.fn().mockResolvedValue(alreadyStamped),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
    expect(res.cfdi.uuid).toBe('ALREADY-UUID')
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('ruta vieja: P2002 y la MISMA llave ya timbrada por otra petición ⇒ avisa que NO es nueva (Codex r4)', async () => {
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(makeP2002()),
      findExistingCfdi: jest
        .fn()
        .mockResolvedValueOnce({ id: 'c0', status: 'STAMP_FAILED' }) // reserva heredada: va por la ruta vieja
        .mockResolvedValue({ id: 'c0', status: 'STAMPED', uuid: 'GANO-LA-OTRA' }),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res).toMatchObject({ status: 'STAMPED', alreadyIssued: true })
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('retry after terminal failure (STAMP_FAILED): P2002 + existing STAMP_FAILED → proceeds to stamp (PAC called)', async () => {
    const failedRow = { id: 'c0', status: 'STAMP_FAILED' }
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(makeP2002()),
      findExistingCfdi: jest.fn().mockResolvedValue(failedRow),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    // Should proceed all the way to STAMPED on retry
    expect(res.status).toBe('STAMPED')
    expect(deps.resolveProvider).toHaveBeenCalled()
  })
})

// ─── Recuperación de intentos (R1-R3) — Codex v4, y el incidente real de Laura ──────────────────
// Sin esto: (R1) dos procesos podían seguir sobre el mismo intento fallido y timbrar dos veces;
// (R2) un STAMP_FAILED que en realidad fue un timeout DESPUÉS del timbre se re-timbraba a ciegas;
// (R3) un fallo al bajar el XML/PDF dejaba la fila en STAMPING SIN identificadores — el CFDI existía
// en el PAC y nosotros no sabíamos ni su UUID (pasó el 21-sep con la factura de Laura, 13 minutos).
describe('issueCfdiForOrder — recuperación de intentos', () => {
  const P2002 = Object.assign(new Error('unique'), { code: 'P2002', name: 'PrismaClientKnownRequestError' })
  const asPrisma = (e: any) => Object.setPrototypeOf(e, Prisma.PrismaClientKnownRequestError.prototype)

  it('R1: el reintento de un intento fallido se RECLAMA atómicamente; quien pierde la carrera no llama al PAC', async () => {
    const claimCfdi = jest.fn().mockResolvedValue(false) // otro proceso se lo llevó
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(asPrisma(P2002)),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c1', status: 'STAMP_FAILED', attempts: 7, updatedAt: new Date() }),
      claimCfdi,
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)).rejects.toThrow(/en proceso/)
    // El reclamo lleva la VERSIÓN leída (`attempts`): sin ella, dos reintentos ganan los dos.
    expect(claimCfdi).toHaveBeenCalledWith('c1', expect.any(Array), 7)
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })

  it('R1: quien GANA el claim sí procede a timbrar', async () => {
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(asPrisma(P2002)),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c1', status: 'STAMP_FAILED', updatedAt: new Date() }),
      claimCfdi: jest.fn().mockResolvedValue(true),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.status).toBe('STAMPED')
  })

  it('R2: antes de re-timbrar un intento reclamado se PREGUNTA al PAC por external_id; si ya existe, se completa sin volver a timbrar', async () => {
    const createInvoice = jest.fn()
    const provider = {
      name: 'facturapi',
      createInvoice,
      downloadXml: jest.fn().mockResolvedValue(Buffer.from('<Comprobante/>')),
      downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
      findByExternalId: jest
        .fn()
        .mockResolvedValue({ providerInvoiceId: 'fa-ya', uuid: 'UUID-YA', serie: 'F', folio: '9', status: 'valid', stampedAt: new Date() }),
    }
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(asPrisma(P2002)),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c1', status: 'STAMP_FAILED', updatedAt: new Date() }),
      claimCfdi: jest.fn().mockResolvedValue(true),
      resolveProvider: jest.fn().mockReturnValue(provider as any),
    })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(provider.findByExternalId).toHaveBeenCalledWith('cfdi-order-o1')
    expect(createInvoice).not.toHaveBeenCalled() // ← nunca se timbra dos veces
    expect(res.status).toBe('STAMPED')
    expect(res.cfdi.uuid).toBe('UUID-YA')
  })

  it('R2: un documento CANCELADO en el PAC no se «completa» ni se re-timbra: queda para revisión', async () => {
    const provider = {
      name: 'facturapi',
      createInvoice: jest.fn(),
      downloadXml: jest.fn(),
      downloadPdf: jest.fn(),
      findByExternalId: jest
        .fn()
        .mockResolvedValue({ providerInvoiceId: 'fa-x', uuid: 'U', serie: 'F', folio: '1', status: 'canceled', stampedAt: new Date() }),
    }
    const deps = makeDeps({
      reserveCfdi: jest.fn().mockRejectedValue(asPrisma(P2002)),
      findExistingCfdi: jest.fn().mockResolvedValue({ id: 'c1', status: 'STAMP_FAILED', updatedAt: new Date() }),
      claimCfdi: jest.fn().mockResolvedValue(true),
      resolveProvider: jest.fn().mockReturnValue(provider as any),
    })
    await expect(issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)).rejects.toThrow(/cancelad/i)
    expect(provider.createInvoice).not.toHaveBeenCalled()
  })

  it('R3: el timbre se persiste ANTES de bajar los archivos; si la descarga falla, la fila queda STAMPED con uuid y folio', async () => {
    const provider = {
      name: 'facturapi',
      createInvoice: jest.fn().mockResolvedValue({
        providerInvoiceId: 'fa1',
        uuid: 'UUID-1',
        serie: 'F',
        folio: '2',
        totalCents: 11600,
        stampedAt: new Date(),
        status: 'valid' as const,
      }),
      downloadXml: jest.fn().mockRejectedValue(new Error('fetch failed')), // el caso de Laura
      downloadPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')),
    }
    const deps = makeDeps({ resolveProvider: jest.fn().mockReturnValue(provider as any) })
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)

    expect(res.status).toBe('STAMPED')
    const persistidos = (deps.persistCfdi as jest.Mock).mock.calls.map(c => c[0])
    // el PRIMER persist tras timbrar ya trae los identificadores, sin esperar a los archivos
    const primero = persistidos.find(d => d.status === 'STAMPED')
    expect(primero).toMatchObject({ facturapiId: 'fa1', uuid: 'UUID-1', folio: '2' })
    expect(primero.xmlUrl ?? null).toBeNull()
    expect(res.cfdi.uuid).toBe('UUID-1')
  })

  it('R3: con los archivos OK, el resultado final trae las dos URLs', async () => {
    const deps = makeDeps()
    const res = await issueCfdiForOrder({ orderId: 'o1', receptor, sandbox: true }, deps)
    expect(res.cfdi.xmlUrl).toMatch(/\.xml$/)
    expect(res.cfdi.pdfUrl).toMatch(/\.pdf$/)
  })
})

// C2 · T5 ronda 1 (M1): `xmlConceptos` de una global pesa ~1 MiB de JSON; `GET /dashboard/venues/:venueId/cfdi/:cfdiId` (que devuelve la
// fila de `getCfdiStatus`) no lo trae. No se quita nada más: sigue siendo la fila completa con su `include`.
describe('C2 · T5 ronda 1 (M1) · getCfdiStatus no devuelve `xmlConceptos`', () => {
  it('🔴 la lectura por omisión omite `xmlConceptos` y conserva lo demás (sin `select`, con `include` de las sustitutas)', async () => {
    ;(prisma.cfdi.findUnique as jest.Mock).mockResolvedValueOnce({ id: 'c1', venueId: 'v1' })
    // C2 · T10 (C2-31), cambio A PROPÓSITO: la fila gana `estadoCancelacion` (null = nunca se pidió cancelarla).
    expect(await getCfdiStatus({ cfdiId: 'c1', expectedVenueId: 'v1' })).toEqual({ id: 'c1', venueId: 'v1', estadoCancelacion: null })
    const q = (prisma.cfdi.findUnique as jest.Mock).mock.calls.at(-1)[0]
    expect(q.where).toEqual({ id: 'c1' })
    expect(q.omit).toEqual({ xmlConceptos: true })
    expect(q.select).toBeUndefined()
    expect(q.include.replacedBy).toEqual(expect.objectContaining({ take: 5 }))
  })
})

// T-I2 · A7-R10 (founder, 10-oct): una venta con CUALQUIER devolución completada (total o parcial) no se autofactura. La comprobación que
// decide va DENTRO de la transacción de admisión, después del `FOR UPDATE` de la orden (el mismo candado que toman las devoluciones).
describe('T-I2 · A7-R10 — la autofactura no se ofrece en una venta con devolución', () => {
  /** Tabla `Payment` de mentira que SÍ aplica el `where` (igualdad, `lte` y `OR`): mide QUÉ cuenta como devolución, no la forma de la consulta. */
  const cumple = (f: Record<string, any>, where: Record<string, any>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return v.some((w: Record<string, any>) => cumple(f, w))
      return v && typeof v === 'object' ? f[k] !== null && f[k] <= v.lte : f[k] === v
    })
  const tablaPagos = (filas: Record<string, any>[]) => jest.fn(async ({ where = {} }: any) => filas.find(f => cumple(f, where)) ?? null)
  /** Mete la tabla en la transacción del motor y guarda esa transacción para mirar el orden candado → consulta. */
  function conPagos(deps: IssueCfdiDeps, findFirst: jest.Mock) {
    const vistas: any[] = []
    const base = deps.runInTransaction!
    deps.runInTransaction = work =>
      base(tx => {
        vistas.push(tx)
        return work(Object.assign(tx, { payment: { findFirst } }))
      })
    return { deps, vistas }
  }
  const venta = { orderId: 'o1', type: 'REGULAR', status: 'COMPLETED', amount: 116 }
  const devolucionTotal = { orderId: 'o1', type: 'REFUND', status: 'COMPLETED', amount: -116, reopenedAmount: null }
  const devolucionParcial = { orderId: 'o1', type: 'REFUND', status: 'COMPLETED', amount: -40, reopenedAmount: null }
  const autofactura = { orderId: 'o1', receptor, sandbox: true, flow: 'AUTOFACTURA_A' as const, expectedVenueId: 'v1' }

  it.each([
    ['total', devolucionTotal],
    ['parcial', devolucionParcial],
    ['sólo de la propina de un abono (no reabrió venta)', { ...devolucionParcial, amount: 0, reopenedAmount: 0 }],
  ])(
    '🔴 (1/2) devolución %s ⇒ ConflictError con el motivo (el controlador lo vuelve 409 neutro), sin reservar ni tocar el PAC',
    async (_n, dev) => {
      const { deps } = conPagos(makeDeps(), tablaPagos([venta, dev]))
      const err = await issueCfdiForOrder(autofactura, deps).catch(e => e)
      expect(err).toBeInstanceOf(ConflictError)
      expect(err.message).toBe(MOTIVO_AUTOFACTURA_CON_DEVOLUCION)
      expect(deps.reserveCfdi).not.toHaveBeenCalled()
      expect(deps.resolveProvider).not.toHaveBeenCalled()
    },
  )

  it('🔴 (5) la consulta que decide va en la MISMA transacción y DESPUÉS del `FOR UPDATE` de la orden', async () => {
    const findFirst = tablaPagos([venta, devolucionTotal])
    const { deps, vistas } = conPagos(makeDeps(), findFirst)
    await issueCfdiForOrder(autofactura, deps).catch(() => undefined)
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orderId: 'o1', type: 'REFUND', status: 'COMPLETED' }) }),
    )
    const candado = vistas[0].$queryRaw.mock
    const iCandado = candado.calls.findIndex((c: any[]) => /FOR UPDATE/.test(Array.from(c[0] as string[]).join('?')))
    expect(iCandado).toBeGreaterThanOrEqual(0)
    expect(findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(candado.invocationCallOrder[iCandado])
  })

  it('🔴 (4) una devolución PENDING o FAILED no bloquea: sólo la COMPLETED', async () => {
    const pendiente = { ...devolucionTotal, status: 'PENDING' }
    const fallida = { ...devolucionTotal, status: 'FAILED' }
    const findFirst = tablaPagos([venta, pendiente, fallida])
    const { deps } = conPagos(makeDeps(), findFirst)
    const res = await issueCfdiForOrder(autofactura, deps)
    // La regla SÍ miró los pagos de la venta (y no encontró una devolución completada): no es que no se haya preguntado.
    expect(findFirst).toHaveBeenCalled()
    expect(res.status).toBe('STAMPED')
  })

  it('control — (3) venta sin devolución ⇒ se timbra como hoy', async () => {
    const { deps } = conPagos(makeDeps(), tablaPagos([venta]))
    const res = await issueCfdiForOrder(autofactura, deps)
    expect(res.status).toBe('STAMPED')
    expect(deps.resolveProvider).toHaveBeenCalled()
  })

  // B5 · F6 (cambio A PROPÓSITO, como su gemela de integración): la devolución TOTAL ya no se timbra desde Pedidos. La decisión lee las
  // devoluciones con `$queryRaw` bajo el mismo candado; aquí esa consulta contesta la fila del REFUND (las demás, la fila del candado).
  it('F6 — la factura del PERSONAL (STAFF_B) de una venta devuelta COMPLETA ya no se timbra: 409 CFDI_VENTA_DEVUELTA', async () => {
    const { deps } = conPagos(makeDeps(), tablaPagos([venta, devolucionTotal]))
    const base = deps.runInTransaction!
    deps.runInTransaction = work =>
      base(tx => {
        const candado = tx.$queryRaw
        tx.$queryRaw = jest.fn((sql: TemplateStringsArray, ...v: unknown[]) =>
          /FROM "Payment"/.test(sql.join('?')) ? Promise.resolve([{ id: 'r1', amount: -116, processorData: null }]) : candado(sql, ...v),
        ) as any
        return work(tx)
      })
    const err = await issueCfdiForOrder({ ...autofactura, flow: 'STAFF_B' }, deps).catch(e => e)
    expect(err).toBeInstanceOf(ConflictError)
    expect(err).toMatchObject({ code: 'CFDI_VENTA_DEVUELTA', statusCode: 409 })
    expect(deps.reserveCfdi).not.toHaveBeenCalled()
    expect(deps.resolveProvider).not.toHaveBeenCalled()
  })
})
