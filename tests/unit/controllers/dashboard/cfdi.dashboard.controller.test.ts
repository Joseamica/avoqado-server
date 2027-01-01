// tests/unit/controllers/dashboard/cfdi.dashboard.controller.test.ts

const mockIssue = jest.fn()
const mockCancel = jest.fn()
const mockGetStatus = jest.fn()
const mockListCfdis = jest.fn()
const mockExtraccionesPendientes = jest.fn()
const mockLoadOrder = jest.fn()
const mockCfdiFindFirst = jest.fn()
jest.mock('../../../../src/services/fiscal/cfdi.service', () => ({
  issueCfdiForOrder: (...a: any[]) => mockIssue(...a),
  loadOrderForCfdiFromDb: (...a: any[]) => mockLoadOrder(...a),
  // D11: la clase de verdad es trivial; aquí una igual para que `instanceof` funcione sin cargar el servicio.
  NoFacturableError: class NoFacturableError extends Error {
    constructor(
      message: string,
      readonly motivo?: unknown,
    ) {
      super(message)
    }
  },
  cancelCfdi: (...a: any[]) => mockCancel(...a),
  getCfdiStatus: (...a: any[]) => mockGetStatus(...a),
  listCfdisForVenue: (...a: any[]) => mockListCfdis(...a),
  extraccionesPendientes: (...a: any[]) => mockExtraccionesPendientes(...a),
  // Literales distintos a propósito del texto real: una constante `undefined` no puede pasar las pruebas.
  MOTIVO_CONTRATO_DESCONOCIDO: 'MOTIVO-CONTRATO-DESCONOCIDO',
  MOTIVO_IVA_APARTE: 'MOTIVO-IVA-APARTE',
  PROCESANDO: 'PROCESANDO-LITERAL', // C1 · Tarea 11 (M9): «en proceso» se reconoce por este texto exacto
}))

const mockVistaPrevia = jest.fn()
const mockConfirmar = jest.fn()
jest.mock('../../../../src/services/fiscal/confirmarContratoDePrecio.service', () => ({
  vistaPreviaContrato: (...a: any[]) => mockVistaPrevia(...a),
  confirmarContratoIvaIncluido: (...a: any[]) => mockConfirmar(...a),
}))

// resolveRequestVenueId: real implementation (priority: URL param → x-venue-id header → token).
// We mock the whole module so prisma/logger side-effects don't leak into unit tests,
// but expose the real resolveRequestVenueId logic so venue-resolution tests are meaningful.
jest.mock('../../../../src/middlewares/checkPermission.middleware', () => ({
  resolveRequestVenueId: (req: any, authContext: any) => {
    const fromParams = req.params?.venueId
    if (fromParams) return fromParams
    const fromHeader = req.headers?.['x-venue-id']
    if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
    return authContext?.venueId
  },
}))

// C2 · ronda QA (D1): la nota de crédito, para su 502.
const mockEmitNota = jest.fn()
jest.mock('../../../../src/services/fiscal/cfdiCreditNote.service', () => ({
  emitRefundCreditNote: (...a: any[]) => mockEmitNota(...a),
  getRefundCreditNoteStatus: jest.fn(),
}))

const mockSendCfdiByEmail = jest.fn()
jest.mock('../../../../src/services/fiscal/cfdiEmail.service', () => ({
  sendCfdiByEmail: (...a: any[]) => mockSendCfdiByEmail(...a),
}))

import {
  SatCatalogUnavailableError,
  ConflictError,
  BadRequestError,
  NotFoundError,
  ProviderUnavailableError,
  ServiceUnavailableError,
} from '../../../../src/errors/AppError'
import { MOTIVO_ANIO_FUERA, MOTIVO_BIMESTRAL_SOLO_621 } from '../../../../src/services/fiscal/globalPeriod'

const mockSearchSatCatalog = jest.fn()
jest.mock('../../../../src/services/fiscal/satCatalogLookup.service', () => ({
  searchSatCatalog: (...a: any[]) => mockSearchSatCatalog(...a),
}))

const mockReplace = jest.fn()
jest.mock('../../../../src/services/fiscal/cfdiReplacement.service', () => ({
  replaceCfdi: (...a: any[]) => mockReplace(...a),
}))

const mockIssueGlobal = jest.fn()
const mockPeriodosDeLaGlobal = jest.fn()
const mockVistaPreviaComplementaria = jest.fn()
const mockEmitirComplementaria = jest.fn()
const mockListarExcluidas = jest.fn()
const mockPaginaDelContador = jest.fn()
jest.mock('../../../../src/services/fiscal/archivoDelContador.service', () => ({
  paginaDelContador: (...a: any[]) => mockPaginaDelContador(...a),
}))
jest.mock('../../../../src/services/fiscal/cfdiGlobal.service', () => ({
  listarExcluidasDeLaGlobal: (...a: any[]) => mockListarExcluidas(...a),
  issueGlobalForEmisor: (...a: any[]) => mockIssueGlobal(...a),
  periodosDeLaGlobal: (...a: any[]) => mockPeriodosDeLaGlobal(...a),
  vistaPreviaComplementaria: (...a: any[]) => mockVistaPreviaComplementaria(...a),
  emitirGlobalComplementaria: (...a: any[]) => mockEmitirComplementaria(...a),
}))

// Mock prisma for tenant guards (triggerGlobalCfdiController + listCfdisController).
// prismaClient uses `export default prisma` (ESM default) so jest needs __esModule:true.
const mockPrismaFiscalEmisorFindFirst = jest.fn()
const mockPrismaVenueFindUnique = jest.fn()
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    fiscalEmisor: { findFirst: (...a: any[]) => mockPrismaFiscalEmisorFindFirst(...a) },
    venue: { findUnique: (...a: any[]) => mockPrismaVenueFindUnique(...a) },
    cfdi: { findUnique: jest.fn(), upsert: jest.fn(), findFirst: (...a: any[]) => mockCfdiFindFirst(...a) },
  },
}))

const mockGetFiscalConfig = jest.fn()
const mockUpsertEmisor = jest.fn()
const mockUpsertMerchantFiscalConfig = jest.fn()
const mockQuitarComercio = jest.fn()
jest.mock('../../../../src/services/fiscal/fiscalConfig.service', () => ({
  getFiscalConfig: (...a: any[]) => mockGetFiscalConfig(...a),
  upsertEmisor: (...a: any[]) => mockUpsertEmisor(...a),
  upsertMerchantFiscalConfig: (...a: any[]) => mockUpsertMerchantFiscalConfig(...a),
  quitarComercio: (...a: any[]) => mockQuitarComercio(...a),
}))

const mockProvisionEmisor = jest.fn()
const mockUploadEmisorCsd = jest.fn()
const mockSyncEmisorLogo = jest.fn()
jest.mock('../../../../src/services/fiscal/fiscalOnboarding.service', () => ({
  provisionEmisor: (...a: any[]) => mockProvisionEmisor(...a),
  uploadEmisorCsd: (...a: any[]) => mockUploadEmisorCsd(...a),
  syncEmisorLogo: (...a: any[]) => mockSyncEmisorLogo(...a),
}))

const mockLogAction = jest.fn()
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({
  logAction: (...a: any[]) => mockLogAction(...a),
}))

jest.mock('../../../../src/config/logger', () => ({
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}))

jest.mock('../../../../src/config/env', () => ({
  env: { NODE_ENV: 'test' },
}))

import {
  issueCfdiForOrderController,
  quienFacturaLaVentaController,
  replaceCfdiController,
  listCfdisController,
  extraccionesPendientesController,
  cancelCfdiController,
  getCfdiStatusController,
  getFiscalConfigController,
  upsertEmisorController,
  upsertMerchantFiscalConfigController,
  quitarComercioController,
  provisionEmisorController,
  uploadEmisorCsdController,
  triggerGlobalCfdiController,
  listGlobalPeriodosController,
  listGlobalExcluidasController,
  paraElContadorController,
  previewGlobalComplementariaController,
  emitGlobalComplementariaController,
  searchSatCatalogController,
  syncEmisorLogoController,
  downloadCfdiFileController,
  sendCfdiEmailController,
  confirmOrderPriceContractController,
  emitRefundCreditNoteController,
} from '../../../../src/controllers/dashboard/cfdi.dashboard.controller'

// ==========================================
// HELPERS
// ==========================================

function mockRes() {
  const res: any = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  return res
}

function mockReq(overrides: Partial<any> = {}): any {
  return {
    params: { orderId: 'o1', venueId: 'v1' },
    body: {
      rfc: 'XAXX010101000',
      razonSocial: 'Público General',
      regimenFiscal: '616',
      codigoPostal: '83240',
      usoCfdi: 'S01',
    },
    ...overrides,
  }
}

// ==========================================
// TESTS
// ==========================================

describe('issueCfdiForOrderController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 201 with cfdi fields on STAMPED status', async () => {
    mockIssue.mockResolvedValue({
      status: 'STAMPED',
      cfdi: {
        id: 'c1',
        uuid: 'U1',
        serie: 'F',
        folio: '2',
        status: 'STAMPED',
        xmlUrl: 'https://example.com/cfdi.xml',
        pdfUrl: 'https://example.com/cfdi.pdf',
        receptorRfc: 'EKU9003173C9',
        stampedAt: new Date('2026-09-30T23:50:00.000Z'),
      },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        cfdi: expect.objectContaining({ uuid: 'U1', serie: 'F', folio: '2' }),
      }),
    )
    // «Nueva factura» (28-oct, Codex código r3): el RFC de la factura DEVUELTA, que en una recuperación puede no ser el de la petición.
    expect(res.json.mock.calls[0][0].cfdi).toHaveProperty('receptorRfc', 'EKU9003173C9')
    // …y cuándo se timbró: una recuperada puede ser de un mes anterior y la lista tiene que ampliar sus fechas para enseñarla (Codex r4).
    expect(res.json.mock.calls[0][0].cfdi).toHaveProperty('stampedAt', '2026-09-30T23:50:00.000Z')
    // ActivityLog: CFDI_ISSUED must fire on STAMPED
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'CFDI_ISSUED', entity: 'Cfdi', entityId: 'c1' }))
  })

  it('does NOT call logAction on VALIDATION_FAILED', async () => {
    mockIssue.mockResolvedValue({
      status: 'VALIDATION_FAILED',
      reasons: ['RFC inválido'],
      cfdi: { id: 'c1' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(422)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('does NOT call logAction on STAMP_FAILED', async () => {
    mockIssue.mockResolvedValue({
      status: 'STAMP_FAILED',
      cfdi: { id: 'c1', lastError: 'SAT service unavailable' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 422 with reasons on VALIDATION_FAILED status', async () => {
    mockIssue.mockResolvedValue({
      status: 'VALIDATION_FAILED',
      reasons: ['RFC inválido', 'Uso de CFDI no corresponde al régimen'],
      cfdi: { id: 'c1' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(422)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'No se pudo facturar',
        reasons: expect.arrayContaining(['RFC inválido']),
      }),
    )
  })

  it('returns 502 on STAMP_FAILED status', async () => {
    mockIssue.mockResolvedValue({
      status: 'STAMP_FAILED',
      cfdi: { id: 'c1', lastError: 'SAT service unavailable' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'El PAC rechazó el timbrado',
      }),
    )
  })

  it('returns 404 when the service throws an order-not-found error', async () => {
    mockIssue.mockRejectedValue(new Error('Order o1 not found or has no fiscal emisor configured'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    // Testarudo 24-sep: «sin emisor fiscal configurado» mandaba a revisar una configuración que estaba bien.
    // El mensaje dice qué revisar y cuál es el caso que de verdad no se puede facturar todavía.
    const body = res.json.mock.calls[0][0]
    expect(body.code).toBe('CFDI_NO_EMISOR')
    expect(body.error).toMatch(/Facturación › Configuración/)
    // D11: el founder pidió no mencionar efectivo en lo de facturación.
    expect(body.error).not.toMatch(/efectivo/i)
  })

  describe('D11: con el motivo del cargador, el texto dice lo que de verdad falta', () => {
    const { NoFacturableError } = jest.requireMock('../../../../src/services/fiscal/cfdi.service')
    const motivo = (code: string, texto: string) => ({ code, texto, venueId: 'venue-1' })

    it('comercio sin configurar ⇒ 404 CFDI_NO_EMISOR con su texto y su código', async () => {
      mockIssue.mockRejectedValue(
        new NoFacturableError(
          'Order o1 not found or has no fiscal emisor configured',
          motivo('COMERCIO_SIN_CONFIGURAR', 'El comercio «PAX 1» con el que se cobró esta venta no tiene la facturación configurada.'),
        ),
      )
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(404)
      expect(res.json.mock.calls[0][0]).toEqual({
        code: 'CFDI_NO_EMISOR',
        motivo: 'COMERCIO_SIN_CONFIGURAR',
        error: 'El comercio «PAX 1» con el que se cobró esta venta no tiene la facturación configurada.',
      })
    })

    it('facturación apagada ⇒ 403 de siempre, con el texto del motivo', async () => {
      mockIssue.mockRejectedValue(
        new NoFacturableError('Facturación no habilitada para este comercio', motivo('FACTURACION_APAGADA', 'TEXTO-A')),
      )
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json.mock.calls[0][0]).toEqual({ error: 'TEXTO-A', motivo: 'FACTURACION_APAGADA' })
    })

    it('la venta no existe ⇒ 404 ORDER_NOT_FOUND', async () => {
      mockIssue.mockRejectedValue(
        new NoFacturableError('Order o1 not found or has no fiscal emisor configured', {
          code: 'VENTA_NO_ENCONTRADA',
          texto: 'Esta venta no existe o no es de este negocio.',
          venueId: null,
        }),
      )
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(404)
      expect(res.json.mock.calls[0][0].code).toBe('ORDER_NOT_FOUND')
    })
  })

  // /full-testing 24-sep: una orden de OTRO negocio respondía «no se pudo determinar quién factura», un texto
  // pensado para el emisor. No es lo mismo: aquí la venta no es de este negocio.
  it('orden de otro negocio (aislamiento) ⇒ 404 ORDER_NOT_FOUND con su propio texto, sin hablar de emisores', async () => {
    mockIssue.mockRejectedValue(new Error('Order o1 not found'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    const body = res.json.mock.calls[0][0]
    expect(body.code).toBe('ORDER_NOT_FOUND')
    expect(body.error).toMatch(/no existe o no es de este negocio/)
    expect(body.error).not.toMatch(/RFC|Configuración/)
  })

  it('returns 500 on unexpected errors', async () => {
    mockIssue.mockRejectedValue(new Error('Connection refused'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al facturar' }))
  })

  it('returns 403 when the service throws "Facturación no habilitada para este merchant"', async () => {
    mockIssue.mockRejectedValue(new Error('Facturación no habilitada para este merchant'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Facturación no habilitada para este merchant' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 403 when the service throws "Autofactura no habilitada para este merchant"', async () => {
    mockIssue.mockRejectedValue(new Error('Autofactura no habilitada para este merchant'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Autofactura no habilitada para este merchant' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 409 when the service throws "CFDI en proceso para esta orden" (concurrent in-flight)', async () => {
    mockIssue.mockRejectedValue(new Error('CFDI en proceso para esta orden'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'CFDI en proceso para esta orden' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  // Testarudo 24-sep-2026: «Facturar» sobre una venta que YA tenía factura devolvía la vieja con 201 y la
  // pantalla decía «éxito» — a otra razón social o tras cancelar. Nunca más un 2xx sin timbre.
  it('venta que YA tiene factura vigente ⇒ 409 CFDI_ALREADY_ISSUED con el folio, sin CFDI_ISSUED en la bitácora', async () => {
    mockIssue.mockResolvedValue({
      status: 'STAMPED',
      alreadyIssued: true,
      cfdi: { id: 'c14', uuid: 'U14', serie: 'A', folio: '14', status: 'STAMPED', receptorNombre: 'WORKY', xmlUrl: 'x', pdfUrl: 'p' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    const body = res.json.mock.calls[0][0]
    expect(body.code).toBe('CFDI_ALREADY_ISSUED')
    expect(body.error).toMatch(/A-14/)
    expect(body.error).toMatch(/cancela/i)
    expect(body.cfdi).toMatchObject({ id: 'c14', serie: 'A', folio: '14' })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  // C2 · OF-2 (T10 N-2): la venta ya está facturada con la SUSTITUTA y la original sigue vigente. El texto no manda a «Corregir importe»
  // (la fila de la original no lo ofrece): nombra a las dos y manda a «Terminar la sustitución» sólo si la original no tiene una
  // cancelación viva (la condición con la que la fila lo ofrece).
  describe('C2 · OF-2 (T10 N-2) — ya facturada con la sustituta y la original vigente', () => {
    const sustituta = { id: 'cb', uuid: 'UB', serie: 'A', folio: '15', status: 'STAMPED', receptorNombre: 'WORKY' }
    const conOriginal = (original: Record<string, unknown>) =>
      mockIssue.mockResolvedValue({
        status: 'STAMPED',
        alreadyIssued: true,
        cfdi: sustituta,
        originalVigente: { id: 'ca', uuid: 'UA', serie: 'A', folio: '14', status: 'STAMPED', ...original },
      })

    it('🔴 original sin cancelación viva ⇒ nombra la A-15 y la A-14, y manda a «Terminar la sustitución», nunca a «Corregir importe»', async () => {
      conOriginal({ cancelStatus: 'REJECTED' })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(409)
      const body = res.json.mock.calls[0][0]
      expect(body.code).toBe('CFDI_ALREADY_ISSUED')
      expect(body.error).toBe(
        'Esta venta ya está facturada con la factura A-15, que sustituye a la A-14. La A-14 todavía no queda cancelada: en Facturación, usa «Terminar la sustitución» en la A-14.',
      )
      expect(body.cfdi).toMatchObject({ id: 'cb', folio: '15' })
      expect(mockLogAction).not.toHaveBeenCalled()
    })

    it('🔴 original con la cancelación en trámite ⇒ lo dice, sin botones que la fila no ofrece', async () => {
      conOriginal({ cancelStatus: 'REQUESTED' })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      const body = res.json.mock.calls[0][0]
      expect(body.error).toBe(
        'Esta venta ya está facturada con la factura A-15, que sustituye a la A-14; la cancelación de la A-14 sigue pendiente ante el SAT.',
      )
      expect(body.error).not.toMatch(/Corregir importe|Terminar la sustitución/)
    })
  })

  // Ronda de la ola (review-OF m2): ya facturada con la ORIGINAL y su sustituta se está cancelando. Nunca «Corregir importe» (la fila de la
  // original ya tiene sustituta: no lo ofrece); «Cancelar» sólo si la original no tiene una cancelación viva (la condición de la fila).
  describe('ronda de la ola (m2) — ya facturada con la original y la sustituta en cancelación', () => {
    const original = { id: 'ca', uuid: 'UA', serie: 'A', folio: '14', status: 'STAMPED', receptorNombre: 'WORKY' }
    const conSustituta = (originalOver: Record<string, unknown>) =>
      mockIssue.mockResolvedValue({
        status: 'STAMPED',
        alreadyIssued: true,
        cfdi: { ...original, ...originalOver },
        sustitutaEnCancelacion: { id: 'cb', uuid: 'UB', serie: 'A', folio: '15', status: 'STAMPED', cancelStatus: 'REQUESTED' },
      })

    it('🔴 la original sin cancelación viva ⇒ nombra las dos y manda a cancelar también la original', async () => {
      conSustituta({ cancelStatus: null })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(409)
      const body = res.json.mock.calls[0][0]
      expect(body.code).toBe('CFDI_ALREADY_ISSUED')
      expect(body.error).toBe(
        'Esta venta ya está facturada con la factura A-14: la A-15, que la corregía, tiene su cancelación en trámite. Para facturarla a otra razón social, cancela también la A-14 en Facturación.',
      )
      expect(body.cfdi).toMatchObject({ id: 'ca', folio: '14' })
    })

    it('🔴 la original también con su cancelación en trámite ⇒ lo dice, sin mandar a botones que la fila no ofrece', async () => {
      conSustituta({ cancelStatus: 'REQUESTED' })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      const body = res.json.mock.calls[0][0]
      expect(body.error).toBe(
        'Esta venta ya está facturada con la factura A-14; su cancelación y la de la A-15, que la corregía, siguen en trámite ante el SAT.',
      )
      expect(body.error).not.toMatch(/Corregir importe|Terminar la sustitución|cancela (la|también)/)
    })
  })

  // C2 · T10 ronda 1 (M3, cambia A PROPÓSITO): el servicio lanza `ConflictError(texto, 'CFDI_CANCEL_PENDING')` y el texto depende del estado
  // (aquí «se está enviando», sin «en trámite»): el 409 y su código salen del CÓDIGO, no de la regex del texto.
  it('🔴 M3: cancelación de la factura anterior pendiente ⇒ 409 con el código del ConflictError y su texto (sin depender de «en trámite»)', async () => {
    const msg = 'La cancelación de la factura A-14 se está enviando al SAT; en cuanto quede cancelada podrás volver a facturar esta venta.'
    mockIssue.mockRejectedValue(new ConflictError(msg, 'CFDI_CANCEL_PENDING'))

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: msg, code: 'CFDI_CANCEL_PENDING' })
  })

  it('🔴 M3: un Error suelto que dice «en trámite» ya NO se adivina como CFDI_CANCEL_PENDING (se mapea por código)', async () => {
    mockIssue.mockRejectedValue(new Error('algo sigue en trámite'))
    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('code', 'CFDI_CANCEL_PENDING')
  })

  it('control — M3: un ConflictError SIN código sigue saliendo como antes, sin `code`', async () => {
    mockIssue.mockRejectedValue(new ConflictError('La venta está incluida en una factura global.'))
    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: 'La venta está incluida en una factura global.' })
  })

  it('calls issueCfdiForOrder with the correct receptor and orderId', async () => {
    mockIssue.mockResolvedValue({
      status: 'STAMPED',
      cfdi: { id: 'c1', uuid: 'U1', serie: 'F', folio: '2', status: 'STAMPED', xmlUrl: 'x', pdfUrl: 'p' },
    })

    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(mockIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'o1',
        receptor: expect.objectContaining({ rfc: 'XAXX010101000' }),
        flow: 'STAFF_B',
      }),
    )
  })

  describe('F6 — facturar una venta con devoluciones', () => {
    const emitida = (entrada?: unknown) => ({
      id: 'c1',
      uuid: 'U1',
      serie: 'F',
      folio: '2',
      status: 'STAMPED',
      xmlUrl: 'https://example.com/cfdi.xml',
      pdfUrl: 'https://example.com/cfdi.pdf',
      ...(entrada ? { entrada } : {}),
    })
    it('🔴 por el total con sus notas ⇒ 201 con `devoluciones` y `notasDeDevolucion` (aditivos) y la bitácora lo registra', async () => {
      const notas = [{ refundPaymentId: 'r1', status: 'PENDIENTE', motivo: 'Falta el XML.' }]
      mockIssue.mockResolvedValue({
        status: 'STAMPED',
        cfdi: emitida({ devoluciones: { modo: 'CON_NOTA', pagos: ['r1'] } }),
        notasDeDevolucion: notas,
      })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json.mock.calls[0][0]).toEqual({
        cfdi: {
          id: 'c1',
          uuid: 'U1',
          serie: 'F',
          folio: '2',
          status: 'STAMPED',
          xmlUrl: 'https://example.com/cfdi.xml',
          pdfUrl: 'https://example.com/cfdi.pdf',
        },
        devoluciones: 'CON_NOTA',
        notasDeDevolucion: notas,
      })
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CFDI_ISSUED',
          data: expect.objectContaining({ devoluciones: { modo: 'CON_NOTA', pagos: ['r1'] } }),
        }),
      )
    })
    it('la factura neta ⇒ 201 con `devoluciones: DESCONTADAS`, sin notas', async () => {
      mockIssue.mockResolvedValue({ status: 'STAMPED', cfdi: emitida({ devoluciones: { modo: 'DESCONTADAS', pagos: ['r1'] } }) })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.json.mock.calls[0][0]).toMatchObject({ devoluciones: 'DESCONTADAS' })
      expect(res.json.mock.calls[0][0]).not.toHaveProperty('notasDeDevolucion')
    })
    it('🔴 C3: la factura de un ticket que salió de la global ⇒ 201 con `conExtraccion: true` (aditivo; el aviso lo dice)', async () => {
      mockIssue.mockResolvedValue({ status: 'STAMPED', cfdi: emitida({ extraccion: { cfdiId: 'nc-56' } }) })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json.mock.calls[0][0]).toMatchObject({ conExtraccion: true })
      expect(res.json.mock.calls[0][0]).not.toHaveProperty('devoluciones')
    })
    it('control — sin devoluciones, el 201 de hoy (sin campos nuevos)', async () => {
      mockIssue.mockResolvedValue({ status: 'STAMPED', cfdi: emitida() })
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(Object.keys(res.json.mock.calls[0][0])).toEqual(['cfdi'])
    })
    it('🔴 decisión 1 ⇒ 409 con el código `CFDI_VENTA_DEVUELTA` y su texto', async () => {
      const msg = 'Esta venta se devolvió completa: no hay nada que facturar.'
      mockIssue.mockRejectedValue(new ConflictError(msg, 'CFDI_VENTA_DEVUELTA'))
      const res = mockRes()
      await issueCfdiForOrderController(mockReq(), res)
      expect(res.status).toHaveBeenCalledWith(409)
      expect(res.json).toHaveBeenCalledWith({ error: msg, code: 'CFDI_VENTA_DEVUELTA' })
    })
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// B3b, Tarea 1: el 422 de «Facturar» trae la vista previa del contrato de precio
// ──────────────────────────────────────────────────────────────────────────────

describe('issueCfdiForOrderController — vista previa del contrato de precio en el 422', () => {
  const VISTA = { orderId: 'o1', version: 7, huella: 'h-7', confirmable: true, totalMxn: 6040, paymentStatus: 'PAID' }
  let req: any
  let res: any

  beforeEach(() => {
    jest.clearAllMocks()
    mockVistaPrevia.mockReset()
    mockLogAction.mockResolvedValue(undefined)
    req = mockReq({ params: { orderId: 'o1', venueId: 'venue-1' } })
    res = mockRes()
  })

  it('422 por contrato desconocido ⇒ conserva error/reasons/cfdiId y trae la vista previa', async () => {
    mockIssue.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['otro', 'MOTIVO-CONTRATO-DESCONOCIDO'], cfdi: { id: 'cfdi-9' } })
    mockVistaPrevia.mockResolvedValue(VISTA)
    await issueCfdiForOrderController(req, res)
    expect(res.status).toHaveBeenCalledWith(422)
    expect(res.json).toHaveBeenCalledWith({
      error: 'No se pudo facturar',
      reasons: ['otro', 'MOTIVO-CONTRATO-DESCONOCIDO'],
      cfdiId: 'cfdi-9',
      priceContract: VISTA,
    })
    expect(mockVistaPrevia).toHaveBeenCalledWith('venue-1', 'o1')
  })

  it('vista previa NO confirmable ⇒ su motivo reemplaza al de «confírmalo», en el mismo lugar', async () => {
    mockIssue.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['MOTIVO-CONTRATO-DESCONOCIDO', 'otro'], cfdi: { id: 'cfdi-9' } })
    mockVistaPrevia.mockResolvedValue({ ...VISTA, confirmable: false, motivo: 'Esta venta separó el impuesto al cobrar…' })
    await issueCfdiForOrderController(req, res)
    expect(res.json.mock.calls[0][0].reasons).toEqual(['Esta venta separó el impuesto al cobrar…', 'otro'])
    expect(res.json.mock.calls[0][0].priceContract.confirmable).toBe(false)
  })

  it('422 por otra causa ⇒ sin vista previa ni consulta', async () => {
    mockIssue.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['otro motivo'], cfdi: { id: 'cfdi-9' } })
    await issueCfdiForOrderController(req, res)
    expect(res.json).toHaveBeenCalledWith({ error: 'No se pudo facturar', reasons: ['otro motivo'], cfdiId: 'cfdi-9' })
    expect(mockVistaPrevia).not.toHaveBeenCalled()
  })

  it('si leer la vista previa falla, el 422 sale igual (sin priceContract) y no responde 500', async () => {
    mockIssue.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['MOTIVO-CONTRATO-DESCONOCIDO'], cfdi: { id: 'cfdi-9' } })
    mockVistaPrevia.mockRejectedValue(new Error('conexión perdida'))
    await issueCfdiForOrderController(req, res)
    expect(res.status).toHaveBeenCalledWith(422)
    expect(res.json).toHaveBeenCalledWith({ error: 'No se pudo facturar', reasons: ['MOTIVO-CONTRATO-DESCONOCIDO'], cfdiId: 'cfdi-9' })
    // Review Focus 6: el problema queda registrado, no se traga en silencio.
    expect(jest.requireMock('../../../../src/config/logger').warn).toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// B3b, Tarea 2: confirmar el contrato de precio desde el dashboard
// ──────────────────────────────────────────────────────────────────────────────

describe('confirmOrderPriceContractController', () => {
  const reqCon = (body: any, overrides: Partial<any> = {}): any => ({
    params: { orderId: 'o1', venueId: 'venue-1' },
    body,
    authContext: { userId: 'staff-1', venueId: 'venue-1' },
    ...overrides,
  })
  let res: any

  beforeEach(() => {
    jest.clearAllMocks()
    mockConfirmar.mockReset()
    res = mockRes()
  })

  it('confirma con la versión y la huella vistas y el autor de la sesión', async () => {
    mockConfirmar.mockResolvedValue({ ok: true })
    await confirmOrderPriceContractController(reqCon({ version: 7, huella: 'h-7' }), res)
    expect(mockConfirmar).toHaveBeenCalledWith({
      venueId: 'venue-1',
      orderId: 'o1',
      versionVista: 7,
      huellaVista: 'h-7',
      staffId: 'staff-1',
      motivo: 'Confirmado desde el dashboard al facturar',
    })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ ok: true })
  })

  it.each([
    ['NO_ENCONTRADA', 404],
    ['NO_CONFIRMABLE', 409],
    ['CAMBIO_DESDE_LA_VISTA', 409],
  ])('%s ⇒ %i con el mensaje y el código del servicio', async (code, http) => {
    mockConfirmar.mockResolvedValue({ ok: false, code, message: 'texto' })
    await confirmOrderPriceContractController(reqCon({ version: 7, huella: 'h-7' }), res)
    expect(res.status).toHaveBeenCalledWith(http)
    expect(res.json).toHaveBeenCalledWith({ error: 'texto', code })
  })

  it('el negocio sale de la URL (el mismo que validó checkPermission), no del token', async () => {
    mockConfirmar.mockResolvedValue({ ok: true })
    await confirmOrderPriceContractController(
      reqCon({ version: 7, huella: 'h-7' }, { authContext: { userId: 'staff-1', venueId: 'venue-del-token' } }),
      res,
    )
    expect(mockConfirmar).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'venue-1' }))
  })

  it('no escribe su propia bitácora: el servicio ya deja ORDER_PRICE_CONTRACT_CONFIRMED en su transacción', async () => {
    mockConfirmar.mockResolvedValue({ ok: true })
    await confirmOrderPriceContractController(reqCon({ version: 7, huella: 'h-7' }), res)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('si el servicio lanza (p. ej. se cae la base), responde 500 en español y lo registra', async () => {
    mockConfirmar.mockRejectedValue(new Error('conexión perdida'))
    await confirmOrderPriceContractController(reqCon({ version: 7, huella: 'h-7' }), res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json.mock.calls[0][0].error).toMatch(/No se pudo confirmar/)
    expect(jest.requireMock('../../../../src/config/logger').error).toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// cancelCfdiController
// ──────────────────────────────────────────────────────────────────────────────

function cancelReq(overrides: Partial<any> = {}): any {
  return {
    params: { cfdiId: 'c1', venueId: 'v1' },
    body: { motivo: '02' },
    authContext: { venueId: 'v1' },
    ...overrides,
  }
}

// 🔴 H24 (auditoría 2026-09-30): «Reenviar por correo» desde la lista de facturas.
describe('sendCfdiEmailController', () => {
  const emailReq = (overrides: Partial<any> = {}): any => ({
    params: { cfdiId: 'c1', venueId: 'v1' },
    body: {},
    authContext: { venueId: 'v1', userId: 's1' },
    ...overrides,
  })

  beforeEach(() => jest.clearAllMocks())

  it('sin otro correo, reenvía al registrado y contesta a dónde fue', async () => {
    mockSendCfdiByEmail.mockResolvedValue({ folio: 'A-36', destination: 'capturado@cliente.mx' })
    const res = mockRes()

    await sendCfdiEmailController(emailReq(), res)

    expect(mockSendCfdiByEmail).toHaveBeenCalledWith(
      expect.objectContaining({ cfdiId: 'c1', venueId: 'v1', origin: 'REENVIO', staffId: 's1', email: undefined }),
    )
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ folio: 'A-36', destination: 'capturado@cliente.mx' })
  })

  it('con otro correo, lo manda a ése', async () => {
    mockSendCfdiByEmail.mockResolvedValue({ folio: 'A-36', destination: 'nuevo@correo.mx' })
    const res = mockRes()

    await sendCfdiEmailController(emailReq({ body: { email: 'nuevo@correo.mx' } }), res)

    expect(mockSendCfdiByEmail).toHaveBeenCalledWith(expect.objectContaining({ email: 'nuevo@correo.mx' }))
  })

  it.each([
    ['otra sucursal o inexistente', new NotFoundError('Factura no encontrada'), 404],
    ['no timbrada', new BadRequestError('Sólo se puede enviar por correo una factura timbrada.'), 400],
    ['el proveedor falló', new ProviderUnavailableError('No se pudo enviar la factura por correo: timeout'), 502],
  ])('%s ⇒ su código con el mensaje del servicio', async (_label, err, status) => {
    mockSendCfdiByEmail.mockRejectedValue(err)
    const res = mockRes()

    await sendCfdiEmailController(emailReq(), res)

    expect(res.status).toHaveBeenCalledWith(status)
    expect(res.json).toHaveBeenCalledWith({ error: (err as Error).message })
  })

  it('un error inesperado ⇒ 500 sin detalles internos', async () => {
    mockSendCfdiByEmail.mockRejectedValue(new Error('conexión a la base perdida'))
    const res = mockRes()

    await sendCfdiEmailController(emailReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ error: 'No se pudo enviar la factura por correo' })
  })
})

describe('cancelCfdiController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with cancelStatus on successful cancel', async () => {
    mockCancel.mockResolvedValue({
      cancelStatus: 'ACCEPTED',
      cancelledAt: new Date('2026-01-01'),
      cfdi: { id: 'c1' },
    })

    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        cancelStatus: 'ACCEPTED',
        cfdiId: 'c1',
      }),
    )
    // ActivityLog: CFDI_CANCELLED must fire on success
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'CFDI_CANCELLED', entity: 'Cfdi', entityId: 'c1' }))
  })

  it('CAS perdido: responde sin duplicar la bitácora ni exponer metadata interna', async () => {
    mockCancel.mockResolvedValue({ cancelStatus: 'CANCELLED', cancelledAt: null, cfdi: { id: 'c1' }, applied: false })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(mockLogAction).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ cancelStatus: 'CANCELLED', cancelledAt: null, cfdiId: 'c1' })
  })

  it('returns 409 when the cfdi is not STAMPED', async () => {
    mockCancel.mockRejectedValue(new Error('Solo se puede cancelar un CFDI timbrado (STAMPED)'))

    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringMatching(/timbrad/i) }))
  })

  it('returns 409 when motivo 01 is sent without a substituteUuid', async () => {
    mockCancel.mockRejectedValue(new Error('El motivo 01 requiere el UUID de sustitución'))

    const res = mockRes()
    await cancelCfdiController(cancelReq({ body: { motivo: '01' } }), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringMatching(/motivo|sustituci/i) }))
  })

  it('returns 404 when the cfdi is not found (tenant isolation)', async () => {
    mockCancel.mockRejectedValue(new Error('CFDI c1 not found'))

    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'CFDI no encontrado' }))
  })

  it('returns 500 on unexpected errors', async () => {
    mockCancel.mockRejectedValue(new Error('Connection refused'))

    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al cancelar el CFDI' }))
  })

  it('resolves expectedVenueId from URL :venueId (URL wins over authContext)', async () => {
    // cancelReq sets params.venueId = 'v1'. resolveRequestVenueId returns 'v1' (URL wins).
    mockCancel.mockResolvedValue({ cancelStatus: 'REQUESTED', cancelledAt: null, cfdi: { id: 'c1' } })

    const res = mockRes()
    await cancelCfdiController(cancelReq({ authContext: { venueId: 'myVenue' } }), res)

    // params.venueId='v1' wins over authContext.venueId='myVenue'
    expect(mockCancel).toHaveBeenCalledWith(expect.objectContaining({ expectedVenueId: 'v1', cfdiId: 'c1', motivo: '02' }))
  })

  it('falls back to authContext.venueId when req.params has no venueId', async () => {
    mockCancel.mockResolvedValue({ cancelStatus: 'REQUESTED', cancelledAt: null, cfdi: { id: 'c1' } })

    const res = mockRes()
    await cancelCfdiController(cancelReq({ params: { cfdiId: 'c1' /* no venueId */ }, authContext: { venueId: 'token-venue' } }), res)

    expect(mockCancel).toHaveBeenCalledWith(expect.objectContaining({ expectedVenueId: 'token-venue' }))
  })

  // C2 · Tarea 2 (Codex C2-6): la intención no se anota si la factura tiene documentos relacionados vivos. Es un ConflictError con su
  // texto (que no menciona «timbrad/motivo/sustituci»): sin el caso tipado caía en el 500 genérico «Error interno al cancelar».
  it('🔴 C2: un ConflictError (nota de crédito viva, otra cancelación en trámite) ⇒ 409 con SU texto, como aviso', async () => {
    const texto = 'Esta factura tiene la nota de crédito A-3 en proceso; el SAT exige cancelar primero lo relacionado.'
    mockCancel.mockRejectedValue(new ConflictError(texto))
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: texto })
    expect(mockLogAction).not.toHaveBeenCalled() // la cancelación rechazada por relacionados no escribe (no pasó nada)
  })

  it('🔴 C2: la respuesta lleva el estado derivado (CANCELACION_EN_DUDA incluido) para que el panel lo diga', async () => {
    mockCancel.mockResolvedValue({
      applied: true,
      cancelStatus: 'REQUESTED',
      cancelledAt: null,
      cfdi: { id: 'c1' },
      enDuda: true,
      estado: 'CANCELACION_EN_DUDA',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ cancelStatus: 'REQUESTED', estado: 'CANCELACION_EN_DUDA' }))
  })

  // C2 ronda 1 (I1): el panel prefiere `enDuda` (el dueño sabe que su POST terminó sin respuesta clara).
  it('🔴 C2 ronda 1 (I1): la respuesta lleva `enDuda` cuando el envío quedó en duda', async () => {
    mockCancel.mockResolvedValue({
      applied: true,
      cancelStatus: 'REQUESTED',
      cancelledAt: null,
      cfdi: { id: 'c1' },
      enDuda: true,
      estado: 'CANCELACION_EN_DUDA',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ enDuda: true, estado: 'CANCELACION_EN_DUDA' }))
  })

  // C2 ronda 1 (M1): la consulta previa al PAC falló: no se envió nada (el intento ya se cerró). 502 con un texto claro, nunca 500.
  it('🔴 C2 ronda 1 (M1): ProviderUnavailableError ⇒ 502 con SU texto, como aviso, sin bitácora', async () => {
    const texto =
      'No se pudo consultar al SAT antes de enviar la cancelación: no se envió nada y la factura sigue vigente. Intenta de nuevo en unos minutos.'
    mockCancel.mockRejectedValue(new ProviderUnavailableError(texto))
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith({ error: texto })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  // C2 ronda 1 (M6): si ESTA petición anotó el intento pero otra escritura ganó (y la auditó como confirmación), queda registrado
  // QUIÉN lo pidió, con una acción propia que no duplica CFDI_CANCELLED ni CFDI_CANCEL_CONFIRMED.
  it('🔴 C2 ronda 1 (M6): anotó el intento y no ganó la escritura ⇒ CFDI_CANCEL_REQUESTED con su staffId; CFDI_CANCELLED no', async () => {
    mockCancel.mockResolvedValue({
      applied: false,
      intencionNueva: true,
      cancelStatus: 'CANCELLED',
      cancelledAt: null,
      cfdi: { id: 'c1' },
      estado: 'CANCELADA',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq({ authContext: { venueId: 'v1', userId: 'staff-1' } }), res)
    expect(mockLogAction).toHaveBeenCalledTimes(1)
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CFDI_CANCEL_REQUESTED', staffId: 'staff-1', entityId: 'c1' }),
    )
  })

  it('control — C2 ronda 1 (M6): anotó el intento y ganó ⇒ sólo CFDI_CANCELLED (no se duplica)', async () => {
    mockCancel.mockResolvedValue({
      applied: true,
      intencionNueva: true,
      cancelStatus: 'REQUESTED',
      cancelledAt: null,
      cfdi: { id: 'c1' },
      estado: 'EN_TRAMITE',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(mockLogAction.mock.calls.map(c => c[0].action)).toEqual(['CFDI_CANCELLED'])
  })

  it('C2: el intento ya estaba abierto por otro (sólo se consultó) ⇒ 200 con su estado y SIN bitácora', async () => {
    mockCancel.mockResolvedValue({
      applied: false,
      cancelStatus: 'REQUESTED',
      cancelledAt: null,
      cfdi: { id: 'c1' },
      enTramitePorOtro: true,
      estado: 'EN_TRAMITE',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ estado: 'EN_TRAMITE' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })
})

// C2 · T10 (M9 de la T2): tras un rechazo concluyente el panel decía «Cancelación solicitada.» sin más. La respuesta dice por qué.
describe('cancelCfdiController — C2 · T10 (M9): el porqué de un rechazo', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })
  it('🔴 cancelación RECHAZADA ⇒ `motivoRechazoCancelacion` con el texto de la fila', async () => {
    mockCancel.mockResolvedValue({
      applied: true,
      cancelStatus: 'REJECTED',
      cancelledAt: null,
      cfdi: { id: 'c1', cancelStatus: 'REJECTED', lastError: 'Esta factura ya tiene notas de crédito; cancélalas primero.' },
      estado: 'RECHAZADA',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        cancelStatus: 'REJECTED',
        estado: 'RECHAZADA',
        motivoRechazoCancelacion: 'Esta factura ya tiene notas de crédito; cancélalas primero.',
      }),
    )
  })
  it('control — sin rechazo no viaja (ni el `lastError` de la fila)', async () => {
    mockCancel.mockResolvedValue({
      applied: true,
      cancelStatus: 'REQUESTED',
      cancelledAt: null,
      cfdi: { id: 'c1', cancelStatus: 'REQUESTED', lastError: 'algo viejo' },
      estado: 'EN_TRAMITE',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('motivoRechazoCancelacion')
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('lastError')
  })
})

// C2 · T10 ronda 1 (I-1): «Consultar estado» manda `{ soloConsultar: true }`: el servicio sólo consulta y aquí no se registra nada.
describe('cancelCfdiController — C2 · T10 ronda 1 (I-1): «Consultar estado»', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })
  it('🔴 `{ soloConsultar: true }` llega al servicio (sin motivo) y NO escribe bitácora aunque el resultado no diga `applied`', async () => {
    mockCancel.mockResolvedValue({
      cancelStatus: 'REJECTED',
      cancelledAt: null,
      cfdi: { id: 'c1', cancelStatus: 'REJECTED', lastError: 'El receptor rechazó la cancelación ante el SAT: la factura sigue vigente.' },
      estado: 'RECHAZADA',
    })
    const res = mockRes()
    await cancelCfdiController(cancelReq({ body: { soloConsultar: true }, authContext: { venueId: 'v1', userId: 'staff-1' } }), res)
    expect(mockCancel).toHaveBeenCalledWith(expect.objectContaining({ cfdiId: 'c1', soloConsultar: true, motivo: undefined }))
    expect(mockLogAction).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        estado: 'RECHAZADA',
        motivoRechazoCancelacion: 'El receptor rechazó la cancelación ante el SAT: la factura sigue vigente.',
      }),
    )
  })
  it('control — sin `soloConsultar`, el servicio no recibe la bandera (cancelar de siempre)', async () => {
    mockCancel.mockResolvedValue({ applied: true, cancelStatus: 'REQUESTED', cancelledAt: null, cfdi: { id: 'c1' }, estado: 'EN_TRAMITE' })
    const res = mockRes()
    await cancelCfdiController(cancelReq(), res)
    expect(mockCancel.mock.calls[0][0]).not.toHaveProperty('soloConsultar', true)
    expect(mockLogAction.mock.calls.map(c => c[0].action)).toEqual(['CFDI_CANCELLED'])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// getCfdiStatusController
// ──────────────────────────────────────────────────────────────────────────────

function statusReq(overrides: Partial<any> = {}): any {
  return {
    params: { cfdiId: 'c1', venueId: 'v1' },
    authContext: { venueId: 'v1' },
    ...overrides,
  }
}

describe('getCfdiStatusController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with the cfdi on success', async () => {
    const cfdi = { id: 'c1', uuid: 'U1', status: 'STAMPED', cancelStatus: null }
    mockGetStatus.mockResolvedValue(cfdi)

    const res = mockRes()
    await getCfdiStatusController(statusReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ cfdi })
  })

  it('returns 404 when the cfdi is not found (tenant isolation)', async () => {
    mockGetStatus.mockRejectedValue(new Error('CFDI c1 not found'))

    const res = mockRes()
    await getCfdiStatusController(statusReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'CFDI no encontrado' }))
  })

  it('returns 500 on unexpected errors', async () => {
    mockGetStatus.mockRejectedValue(new Error('DB connection failed'))

    const res = mockRes()
    await getCfdiStatusController(statusReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al consultar el CFDI' }))
  })

  it('resolves expectedVenueId from URL :venueId (URL wins over authContext)', async () => {
    // statusReq sets params.venueId = 'v1'. resolveRequestVenueId returns 'v1' (URL wins).
    mockGetStatus.mockResolvedValue({ id: 'c1' })

    const res = mockRes()
    await getCfdiStatusController(statusReq({ authContext: { venueId: 'tenantVenue' } }), res)

    // params.venueId='v1' wins over authContext.venueId='tenantVenue'
    expect(mockGetStatus).toHaveBeenCalledWith(expect.objectContaining({ cfdiId: 'c1', expectedVenueId: 'v1' }))
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// getFiscalConfigController
// ──────────────────────────────────────────────────────────────────────────────

function fiscalConfigReq(overrides: Partial<any> = {}): any {
  return {
    params: { venueId: 'v1' },
    authContext: { venueId: 'v1' },
    ...overrides,
  }
}

describe('getFiscalConfigController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with emisores and merchantConfigs on success', async () => {
    mockGetFiscalConfig.mockResolvedValue({
      emisores: [{ id: 'e1', rfc: 'EKU9003173C9' }],
      merchantConfigs: [{ id: 'mc1', facturacionEnabled: true }],
    })

    const res = mockRes()
    await getFiscalConfigController(fiscalConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        emisores: expect.arrayContaining([expect.objectContaining({ id: 'e1' })]),
        merchantConfigs: expect.arrayContaining([expect.objectContaining({ id: 'mc1' })]),
      }),
    )
  })

  it('resolves venueId from URL :venueId (URL wins over authContext)', async () => {
    // fiscalConfigReq sets params.venueId = 'v1'. resolveRequestVenueId returns 'v1' (URL wins).
    mockGetFiscalConfig.mockResolvedValue({ emisores: [], merchantConfigs: [] })

    const res = mockRes()
    await getFiscalConfigController(fiscalConfigReq({ authContext: { venueId: 'myVenue' } }), res)

    // params.venueId='v1' wins over authContext.venueId='myVenue'
    expect(mockGetFiscalConfig).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v1' }))
  })

  it('returns 500 on unexpected errors', async () => {
    mockGetFiscalConfig.mockRejectedValue(new Error('DB error'))

    const res = mockRes()
    await getFiscalConfigController(fiscalConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al obtener la configuración fiscal' }))
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// upsertEmisorController
// ──────────────────────────────────────────────────────────────────────────────

function emisorReq(overrides: Partial<any> = {}): any {
  return {
    params: { venueId: 'v1' },
    body: {
      rfc: 'EKU9003173C9',
      legalName: 'Empresa Ejemplo SA de CV',
      regimenFiscal: '601',
      lugarExpedicion: '64000',
    },
    authContext: { venueId: 'v1' },
    ...overrides,
  }
}

describe('upsertEmisorController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with the emisor on success (create)', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', csdStatus: 'NONE' })

    const res = mockRes()
    await upsertEmisorController(emisorReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ emisor: expect.objectContaining({ id: 'e1' }) }))
    // ActivityLog: FISCAL_EMISOR_UPSERTED must fire on success
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'FISCAL_EMISOR_UPSERTED', entity: 'FiscalEmisor', entityId: 'e1' }),
    )
  })

  it('returns 200 with the emisor on success (update with emisorId)', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', csdStatus: 'NONE' })

    const res = mockRes()
    await upsertEmisorController(emisorReq({ params: { venueId: 'v1', emisorId: 'e1' } }), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ emisorId: 'e1' }))
  })

  it('resolves venue from URL :venueId (not authContext) when the path param is present', async () => {
    // resolveRequestVenueId priority: URL param → x-venue-id header → token.
    // When the URL has :venueId, that wins — matching the venue the checkPermission already verified.
    mockUpsertEmisor.mockResolvedValue({ id: 'e1' })

    const res = mockRes()
    await upsertEmisorController(emisorReq({ params: { venueId: 'path-v1' }, authContext: { venueId: 'auth-v1' } }), res)

    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'path-v1' }))
  })

  it('falls back to authContext.venueId when req.params has no venueId', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1' })

    const res = mockRes()
    await upsertEmisorController(emisorReq({ params: { emisorId: 'e1' }, authContext: { venueId: 'token-venue' } }), res)

    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'token-venue' }))
  })

  it('returns 404 when the service throws not found (tenant mismatch)', async () => {
    mockUpsertEmisor.mockRejectedValue(new Error('Emisor e1 not found'))

    const res = mockRes()
    await upsertEmisorController(emisorReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Emisor no encontrado' }))
  })

  it('returns 500 on unexpected errors', async () => {
    mockUpsertEmisor.mockRejectedValue(new Error('DB connection failed'))

    const res = mockRes()
    await upsertEmisorController(emisorReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al guardar el emisor fiscal' }))
  })

  // ── C1 · Tarea 9 (Codex C1-4): la regla del SAT llega al dashboard con su código y su texto ──
  describe('C1 · bimestral sólo con régimen 621', () => {
    const log = jest.requireMock('../../../../src/config/logger') as { error: jest.Mock; warn: jest.Mock }
    it('🔴 un AppError 4xx del servicio (bimestral con régimen 601) ⇒ su código y su texto, como warn; sin ActivityLog', async () => {
      mockUpsertEmisor.mockRejectedValue(new BadRequestError(MOTIVO_BIMESTRAL_SOLO_621))
      const res = mockRes()
      await upsertEmisorController(emisorReq({ body: { ...emisorReq().body, globalPeriodicity: 'BIMESTRAL' } }), res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({ error: MOTIVO_BIMESTRAL_SOLO_621 })
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[cfdi.controller] upsertEmisor failed'))
      expect(log.error).not.toHaveBeenCalled()
      expect(mockLogAction).not.toHaveBeenCalled()
    })
    it('control — un AppError 5xx no expone su texto: 500 genérico, como error', async () => {
      mockUpsertEmisor.mockRejectedValue(new ProviderUnavailableError('detalle interno del proveedor'))
      const res = mockRes()
      await upsertEmisorController(emisorReq(), res)

      expect(res.status).toHaveBeenCalledWith(500)
      expect(res.json).toHaveBeenCalledWith({ error: 'Error interno al guardar el emisor fiscal' })
      expect(log.error).toHaveBeenCalled()
    })
  })

  // Ajuste del founder (7-oct): el interruptor «Incluir en la factura global las ventas cobradas fuera de la terminal», por RFC.
  it('🔴 founder: pasa `includeOffTerminalSalesInGlobal` al servicio, lo deja en el ActivityLog y devuelve el emisor con el campo', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', includeOffTerminalSalesInGlobal: true })
    const res = mockRes()
    await upsertEmisorController(emisorReq({ body: { ...emisorReq().body, includeOffTerminalSalesInGlobal: true } }), res)

    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ includeOffTerminalSalesInGlobal: true }))
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FISCAL_EMISOR_UPSERTED',
        data: expect.objectContaining({ includeOffTerminalSalesInGlobal: true }),
      }),
    )
    expect(res.json).toHaveBeenCalledWith({ emisor: expect.objectContaining({ includeOffTerminalSalesInGlobal: true }) })
  })

  // «Que el cliente se facture solo con el QR del ticket»: el interruptor del negocio (hz:9d7aece9:D2). `autofacturaSinComercio` lo mandan
  // los paneles de antes; con comercios el servicio lo ignora, y la bitácora guarda lo que QUEDÓ, no lo que se mandó.
  it.each([
    ['autofacturaDelNegocio', true],
    ['autofacturaSinComercio', false],
  ])('🔴 pasa `%s` al servicio, deja en el ActivityLog lo que quedó y devuelve el emisor', async (campo, mandado) => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', autofacturaSinComercio: true })
    const res = mockRes()
    await upsertEmisorController(emisorReq({ body: { ...emisorReq().body, [campo]: mandado } }), res)

    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ [campo]: mandado }))
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FISCAL_EMISOR_UPSERTED',
        data: expect.objectContaining({ autofacturaDelNegocio: true }),
      }),
    )
    expect(res.json).toHaveBeenCalledWith({ emisor: expect.objectContaining({ autofacturaSinComercio: true }) })
  })

  it('🔴 pasa `globalDelNegocio` al servicio y la bitácora guarda lo que quedó', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', globalDelNegocio: true })
    await upsertEmisorController(emisorReq({ body: { ...emisorReq().body, globalDelNegocio: true } }), mockRes())
    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ globalDelNegocio: true }))
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ globalDelNegocio: true }) }))
  })

  it('🔴 hz:eebc2dd4:D2 · pasa `globalPorFormaDePago` al servicio y la bitácora guarda lo que quedó', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9', globalPorFormaDePago: true })
    await upsertEmisorController(emisorReq({ body: { ...emisorReq().body, globalPorFormaDePago: true } }), mockRes())
    expect(mockUpsertEmisor).toHaveBeenCalledWith(expect.objectContaining({ globalPorFormaDePago: true }))
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ globalPorFormaDePago: true }) }))
  })

  it('control — si no viene, el servicio lo recibe indefinido (no lo apaga por omisión)', async () => {
    mockUpsertEmisor.mockResolvedValue({ id: 'e1', rfc: 'EKU9003173C9' })
    await upsertEmisorController(emisorReq(), mockRes())
    expect(mockUpsertEmisor.mock.calls[0][0].globalDelNegocio).toBeUndefined()
    expect(mockUpsertEmisor.mock.calls[0][0].globalPorFormaDePago).toBeUndefined()
    expect(mockUpsertEmisor.mock.calls[0][0].autofacturaDelNegocio).toBeUndefined()
    expect(mockUpsertEmisor.mock.calls[0][0].autofacturaSinComercio).toBeUndefined()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// upsertMerchantFiscalConfigController
// ──────────────────────────────────────────────────────────────────────────────

function merchantConfigReq(overrides: Partial<any> = {}): any {
  return {
    params: { venueId: 'v1' },
    body: {
      merchantAccountId: 'ma1',
      fiscalEmisorId: 'e1',
      facturacionEnabled: true,
      autofacturaEnabled: false,
      includeInGlobal: true,
    },
    authContext: { venueId: 'v1' },
    ...overrides,
  }
}

describe('upsertMerchantFiscalConfigController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with the config on success', async () => {
    mockUpsertMerchantFiscalConfig.mockResolvedValue({ id: 'mc1', facturacionEnabled: true })

    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ id: 'mc1' }) }))
    // ActivityLog: MERCHANT_FISCAL_CONFIG_UPSERTED must fire on success
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'MERCHANT_FISCAL_CONFIG_UPSERTED', entity: 'MerchantFiscalConfig', entityId: 'mc1' }),
    )
  })

  it('resolves venue from URL :venueId (not authContext) when the path param is present', async () => {
    mockUpsertMerchantFiscalConfig.mockResolvedValue({ id: 'mc1' })

    const res = mockRes()
    await upsertMerchantFiscalConfigController(
      merchantConfigReq({ params: { venueId: 'path-v1' }, authContext: { venueId: 'auth-v1' } }),
      res,
    )

    expect(mockUpsertMerchantFiscalConfig).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'path-v1' }))
  })

  it('returns 409 when the service throws XOR violation', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(
      new Error('Debe especificar exactamente un merchant (merchantAccountId o ecommerceMerchantId)'),
    )

    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringMatching(/merchant/i) }))
  })

  // Otra persona ya lo agregó distinto, o ya lo regresó a «Igual que tu negocio»: el panel enseña ese texto.
  it('🔴 409 con su texto cuando otra persona ya lo cambió', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(new ConflictError('Texto para la dueña'))
    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq({ body: { ...merchantConfigReq().body, configId: 'mc1' } }), res)
    expect(mockUpsertMerchantFiscalConfig).toHaveBeenCalledWith(expect.objectContaining({ configId: 'mc1' }))
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: 'Texto para la dueña' })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('la bitácora guarda la autofactura que quedó, también si el panel no la mandó', async () => {
    mockUpsertMerchantFiscalConfig.mockResolvedValue({ id: 'mc1', autofacturaEnabled: true })
    const body = { ...merchantConfigReq().body, autofacturaEnabled: undefined }
    await upsertMerchantFiscalConfigController(merchantConfigReq({ body }), mockRes())
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ autofacturaEnabled: true }) }))
  })

  // hz:9d7aece9:D3: la casilla «también las terminales y canales que no has agregado» viaja en el mismo guardado.
  it.each([true, false])('🔴 pasa la casilla de la factura global del negocio (%s) y la bitácora la guarda', async globalDelNegocio => {
    mockUpsertMerchantFiscalConfig.mockResolvedValue({ id: 'mc1', includeInGlobal: globalDelNegocio })
    const body = { ...merchantConfigReq().body, includeInGlobal: globalDelNegocio, globalDelNegocio }
    await upsertMerchantFiscalConfigController(merchantConfigReq({ body }), mockRes())
    expect(mockUpsertMerchantFiscalConfig).toHaveBeenCalledWith(expect.objectContaining({ globalDelNegocio }))
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ includeInGlobal: globalDelNegocio, globalDelNegocio }) }),
    )
  })

  it('🔴 un alta sin decir la global: la bitácora guarda lo que quedó, y no inventa la casilla', async () => {
    mockUpsertMerchantFiscalConfig.mockResolvedValue({ id: 'mc1', includeInGlobal: true })
    const body = { ...merchantConfigReq().body, includeInGlobal: undefined }
    await upsertMerchantFiscalConfigController(merchantConfigReq({ body }), mockRes())
    const { data } = mockLogAction.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(data.includeInGlobal).toBe(true)
    expect(data).not.toHaveProperty('globalDelNegocio')
  })

  it('🔴 400 con su texto cuando el negocio tiene varios RFC', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(new BadRequestError('Tu negocio tiene varios RFC'))
    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: 'Tu negocio tiene varios RFC' })
  })

  it('returns 404 when the service throws merchant not found (tenant mismatch)', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(new Error('Merchant not found'))

    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Comercio o emisor no encontrado' }))
  })

  it('returns 404 when the service throws emisor not found (tenant mismatch)', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(new Error('Emisor e1 not found'))

    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Comercio o emisor no encontrado' }))
  })

  it('returns 500 on unexpected errors', async () => {
    mockUpsertMerchantFiscalConfig.mockRejectedValue(new Error('DB connection failed'))

    const res = mockRes()
    await upsertMerchantFiscalConfigController(merchantConfigReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al guardar la configuración de facturación' }))
  })
})

// hz:9d7aece9:D2: el comercio vuelve a «Igual que tu negocio».
describe('quitarComercioController', () => {
  const req = () => ({ params: { venueId: 'v1', configId: 'mc1' }, authContext: { venueId: 'v1', userId: 's1' } }) as any
  beforeEach(() => jest.clearAllMocks())

  it('200, y la bitácora guarda qué tenía', async () => {
    mockQuitarComercio.mockResolvedValue({ id: 'mc1', merchantAccountId: 'ma1', ecommerceMerchantId: null, autofacturaEnabled: false })
    const res = mockRes()
    await quitarComercioController(req(), res, jest.fn())
    expect(mockQuitarComercio).toHaveBeenCalledWith({ venueId: 'v1', configId: 'mc1' })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ ok: true })
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 's1',
        venueId: 'v1',
        action: 'MERCHANT_FISCAL_CONFIG_REMOVED',
        entityId: 'mc1',
        data: expect.objectContaining({ merchantAccountId: 'ma1', autofacturaEnabled: false }),
      }),
    )
  })

  it('🔴 otra vez (respuesta perdida, doble toque) ⇒ 200 igual, sin otro renglón en la bitácora', async () => {
    mockQuitarComercio.mockResolvedValue(null)
    const res = mockRes()
    await quitarComercioController(req(), res, jest.fn())
    expect(res.status).toHaveBeenCalledWith(200)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('un rechazo (varios RFC) pasa con su texto al manejador de errores', async () => {
    const err = new BadRequestError('Texto para la dueña')
    mockQuitarComercio.mockRejectedValue(err)
    const next = jest.fn()
    await quitarComercioController(req(), mockRes(), next)
    expect(next).toHaveBeenCalledWith(err)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// provisionEmisorController
// ──────────────────────────────────────────────────────────────────────────────

function provisionReq(overrides: Partial<any> = {}): any {
  return {
    params: { venueId: 'v1', emisorId: 'e1' },
    body: {},
    authContext: { venueId: 'v1', userId: 'u1' },
    ...overrides,
  }
}

describe('provisionEmisorController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with the emisor on success', async () => {
    mockProvisionEmisor.mockResolvedValue({ id: 'e1', providerOrgId: 'org1', csdStatus: 'NONE' })

    const res = mockRes()
    await provisionEmisorController(provisionReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ emisor: expect.objectContaining({ id: 'e1', providerOrgId: 'org1' }) }))
  })

  it('writes ActivityLog with FISCAL_EMISOR_PROVISIONED on success', async () => {
    mockProvisionEmisor.mockResolvedValue({ id: 'e1', providerOrgId: 'org1', csdStatus: 'NONE' })

    const res = mockRes()
    await provisionEmisorController(provisionReq(), res)

    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'FISCAL_EMISOR_PROVISIONED', entity: 'FiscalEmisor', entityId: 'e1' }),
    )
    // Security: CSD material must NOT appear in the log data
    const logCall = (mockLogAction as jest.Mock).mock.calls[0][0]
    expect(JSON.stringify(logCall.data)).not.toMatch(/password|cer|key|sk_live|sk_test/i)
  })

  it('resolves venue from URL :venueId when present, for the service expectedVenueId', async () => {
    // resolveRequestVenueId: URL param wins. checkPermission already verified access to this venue.
    mockProvisionEmisor.mockResolvedValue({ id: 'e1', providerOrgId: 'org1' })

    const res = mockRes()
    await provisionEmisorController(
      provisionReq({ params: { venueId: 'path-v1', emisorId: 'e1' }, authContext: { venueId: 'auth-v1', userId: 'u1' } }),
      res,
    )

    expect(mockProvisionEmisor).toHaveBeenCalledWith(expect.objectContaining({ expectedVenueId: 'path-v1' }))
  })

  it('returns 404 when service throws not found (tenant mismatch)', async () => {
    mockProvisionEmisor.mockRejectedValue(new Error('Emisor e1 not found'))

    const res = mockRes()
    await provisionEmisorController(provisionReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Emisor no encontrado' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 500 on unexpected errors', async () => {
    mockProvisionEmisor.mockRejectedValue(new Error('facturapi network error'))

    const res = mockRes()
    await provisionEmisorController(provisionReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al provisionar el emisor fiscal' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// uploadEmisorCsdController
// ──────────────────────────────────────────────────────────────────────────────

function csdReq(overrides: Partial<any> = {}): any {
  return {
    params: { venueId: 'v1', emisorId: 'e1' },
    body: { cerBase64: 'AA==', keyBase64: 'BB==', password: 'secretpw' },
    authContext: { venueId: 'v1', userId: 'u1' },
    ...overrides,
  }
}

describe('uploadEmisorCsdController', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with the emisor on success', async () => {
    mockUploadEmisorCsd.mockResolvedValue({ id: 'e1', csdStatus: 'ACTIVE', csdExpiresAt: new Date('2030-01-01') })

    const res = mockRes()
    await uploadEmisorCsdController(csdReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ emisor: expect.objectContaining({ id: 'e1', csdStatus: 'ACTIVE' }) }))
  })

  it('writes ActivityLog with FISCAL_CSD_UPLOADED on success — no CSD secrets in data', async () => {
    const expiresAt = new Date('2030-01-01')
    mockUploadEmisorCsd.mockResolvedValue({ id: 'e1', csdStatus: 'ACTIVE', csdExpiresAt: expiresAt })

    const res = mockRes()
    await uploadEmisorCsdController(csdReq(), res)

    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'FISCAL_CSD_UPLOADED', entity: 'FiscalEmisor', entityId: 'e1' }),
    )
    // Security: CSD password/key must NEVER appear in the log
    const logCall = (mockLogAction as jest.Mock).mock.calls[0][0]
    expect(JSON.stringify(logCall.data)).not.toMatch(/password|cerBase64|keyBase64/i)
  })

  it('resolves venue from URL :venueId when present, for the service expectedVenueId', async () => {
    // resolveRequestVenueId: URL param wins. checkPermission already verified access to this venue.
    mockUploadEmisorCsd.mockResolvedValue({ id: 'e1', csdStatus: 'ACTIVE', csdExpiresAt: null })

    const res = mockRes()
    await uploadEmisorCsdController(
      csdReq({ params: { venueId: 'path-v1', emisorId: 'e1' }, authContext: { venueId: 'auth-v1', userId: 'u1' } }),
      res,
    )

    expect(mockUploadEmisorCsd).toHaveBeenCalledWith(expect.objectContaining({ expectedVenueId: 'path-v1' }))
  })

  it('returns 404 on not found (tenant mismatch)', async () => {
    mockUploadEmisorCsd.mockRejectedValue(new Error('Emisor e1 not found'))

    const res = mockRes()
    await uploadEmisorCsdController(csdReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Emisor no encontrado' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 409 when emisor not yet provisioned', async () => {
    mockUploadEmisorCsd.mockRejectedValue(new Error('El emisor debe provisionarse antes de subir el CSD'))

    const res = mockRes()
    await uploadEmisorCsdController(csdReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringMatching(/provision/i) }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 500 on unexpected errors', async () => {
    mockUploadEmisorCsd.mockRejectedValue(new Error('facturapi upload failed'))

    const res = mockRes()
    await uploadEmisorCsdController(csdReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al subir el CSD del emisor fiscal' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  // hz:b0c28cec:D1 — el rechazo de Facturapi que el servicio ya explicó llega al dueño tal cual, con su código, y se anota
  // como aviso (no como error): es un archivo equivocado, no una falla nuestra.
  describe('hz:b0c28cec:D1 — el dueño ve qué está mal en su CSD', () => {
    const log = () => jest.requireMock('../../../../src/config/logger') as { error: jest.Mock; warn: jest.Mock }

    it('400 del servicio ⇒ 400 con el mensaje claro y el código, log warn y sin ActivityLog', async () => {
      const mensaje = 'La contraseña no abre ese archivo .key. Usa la contraseña de tu CSD (sello digital), no la de tu e.firma.'
      mockUploadEmisorCsd.mockRejectedValue(new BadRequestError(mensaje, 'private_key_password_incorrect'))
      const res = mockRes()
      await uploadEmisorCsdController(csdReq(), res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({ error: mensaje, code: 'private_key_password_incorrect' })
      expect(log().warn).toHaveBeenCalled()
      expect(log().error).not.toHaveBeenCalled()
      expect(mockLogAction).not.toHaveBeenCalled()
    })

    it('un 400 cuyo texto dice «not found» o «provision» sigue siendo 400, no 404 ni 409', async () => {
      mockUploadEmisorCsd.mockRejectedValue(new BadRequestError('File not found in provision request', 'codigo_nuevo'))
      const res = mockRes()
      await uploadEmisorCsdController(csdReq(), res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('503 del servicio (Facturapi caído) ⇒ 503 con «no pudimos conectar», nunca 500 «Error interno»', async () => {
      const mensaje = 'No pudimos conectar con el servicio de facturación. Tus archivos no se guardaron; intenta de nuevo en unos minutos.'
      mockUploadEmisorCsd.mockRejectedValue(new ServiceUnavailableError(mensaje, 'csd_servicio_no_disponible'))
      const res = mockRes()
      await uploadEmisorCsdController(csdReq(), res)

      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith({ error: mensaje, code: 'csd_servicio_no_disponible' })
      expect(log().warn).not.toHaveBeenCalled()
    })
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// I1 (ola final C1): ningún controlador responde la fila entera del emisor
// ──────────────────────────────────────────────────────────────────────────────

describe('I1 — la respuesta del emisor nunca lleva la llave del PAC ni el secreto del webhook', () => {
  // La fila tal como la devuelve Prisma (`update`/`create`/`findUnique` sin `select`): con los dos secretos cifrados.
  const filaEntera = {
    id: 'e1',
    venueId: 'v1',
    rfc: 'EKU9003173C9',
    legalName: 'Empresa Ejemplo SA de CV',
    regimenFiscal: '601',
    lugarExpedicion: '64000',
    provider: 'FACTURAPI',
    providerOrgId: 'org1',
    providerKeyEnc: 'CIFRADO-LLAVE-DEL-PAC',
    webhookId: 'wh1',
    webhookSecretEnc: 'CIFRADO-SECRETO-WEBHOOK',
    webhookUrl: 'https://api.avoqado.io/webhooks/facturapi/e1',
    webhookConfiguredAt: new Date('2026-09-24T00:00:00Z'),
    csdStatus: 'ACTIVE',
    csdExpiresAt: new Date('2030-01-01T00:00:00Z'),
    csdLastCheckedAt: new Date('2026-10-01T00:00:00Z'),
    serie: 'A',
    defaultUsoCfdi: 'G03',
    globalPeriodicity: 'MENSUAL',
    invoiceCashSales: true,
    includeOffTerminalSalesInGlobal: false,
    autofacturaSinComercio: false,
    includeCashInAccounting: false,
    isnRate: '0.03',
    createdAt: new Date('2026-06-01T00:00:00Z'),
    updatedAt: new Date('2026-10-08T00:00:00Z'),
  }
  // Lo que el dashboard lee del emisor (tipo `Emisor` de `cfdi.service.ts`, `CfdiConfiguracion`, `EmisorFormModal`) + el interruptor nuevo.
  const camposDelDashboard = [
    'id',
    'venueId',
    'rfc',
    'legalName',
    'regimenFiscal',
    'lugarExpedicion',
    'provider',
    'providerOrgId',
    'csdStatus',
    'csdExpiresAt',
    'csdLastCheckedAt',
    'serie',
    'defaultUsoCfdi',
    'globalPeriodicity',
    'invoiceCashSales',
    'includeOffTerminalSalesInGlobal',
    'autofacturaSinComercio',
    'includeCashInAccounting',
    'isnRate',
    'createdAt',
    'updatedAt',
  ]

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it.each([
    [
      'upsertEmisorController',
      async (res: any) => {
        mockUpsertEmisor.mockResolvedValue({ ...filaEntera })
        await upsertEmisorController(emisorReq({ params: { venueId: 'v1', emisorId: 'e1' } }), res)
      },
    ],
    [
      'provisionEmisorController',
      async (res: any) => {
        mockProvisionEmisor.mockResolvedValue({ ...filaEntera })
        await provisionEmisorController(provisionReq(), res)
      },
    ],
    [
      'uploadEmisorCsdController',
      async (res: any) => {
        mockUploadEmisorCsd.mockResolvedValue({ ...filaEntera })
        await uploadEmisorCsdController(csdReq(), res)
      },
    ],
  ])('%s: sin providerKeyEnc ni webhookSecretEnc, con lo que lee el dashboard', async (_nombre, llamar) => {
    const res = mockRes()
    await llamar(res)

    expect(res.status).toHaveBeenCalledWith(200)
    const cuerpo = res.json.mock.calls[0][0]
    expect(cuerpo.emisor).not.toHaveProperty('providerKeyEnc')
    expect(cuerpo.emisor).not.toHaveProperty('webhookSecretEnc')
    expect(JSON.stringify(cuerpo)).not.toContain('CIFRADO')
    for (const campo of camposDelDashboard) expect(cuerpo.emisor[campo]).toEqual((filaEntera as Record<string, unknown>)[campo])
  })
})

// ==========================================
// triggerGlobalCfdiController
// ==========================================

describe('triggerGlobalCfdiController', () => {
  function globalReq(overrides: Partial<any> = {}): any {
    return {
      params: { venueId: 'v1', emisorId: 'e1' },
      body: {},
      authContext: { venueId: 'v1', userId: 'u1' },
      ...overrides,
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
    // Default: emisor belongs to the venue (tenant guard passes)
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
  })

  it('returns 201 with cfdi fields and calls logAction on STAMPED', async () => {
    mockIssueGlobal.mockResolvedValue({
      status: 'STAMPED',
      cfdi: {
        id: 'cfdi-g1',
        uuid: 'GLOBAL-UUID-1',
        serie: null,
        folio: '1',
        globalPeriod: { periodicidad: '04', meses: '05', anio: 2026 },
        pdfUrl: 'https://cdn/cfdi.pdf',
      },
      period: { meses: '05', anio: 2026, satPeriodicidad: '04' },
      candidateCount: 3,
      excluidasPorIvaMixto: 2,
    })

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        cfdi: expect.objectContaining({ uuid: 'GLOBAL-UUID-1', globalPeriod: expect.objectContaining({ meses: '05' }) }),
        excluidasPorIvaMixto: 2,
      }),
    )
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CFDI_GLOBAL_ISSUED',
        entity: 'Cfdi',
        entityId: 'cfdi-g1',
        staffId: 'u1',
        venueId: 'v1',
      }),
    )
  })

  // ── C1 · Tarea 10: cada respuesta que lleva `excluidasPorIvaMixto` lleva además `excluidas` (por motivo); nada se quita ──
  describe('C1 · Tarea 10 — `excluidas` por motivo en cada respuesta y en el ActivityLog', () => {
    const excluidas = { SIN_TERMINAL: 3, EFECTIVO: 1, PRODUCTO_POR_REVISAR: 1 }
    it.each([
      ['NOTHING_TO_INVOICE', 200, { status: 'NOTHING_TO_INVOICE', excluidasPorIvaMixto: 1, excluidas }],
      ['VALIDATION_FAILED', 422, { status: 'VALIDATION_FAILED', reasons: ['x'], excluidasPorIvaMixto: 1, excluidas }],
      ['STAMP_FAILED', 502, { status: 'STAMP_FAILED', cfdi: { lastError: 'PAC' }, excluidasPorIvaMixto: 1, excluidas }],
      [
        'STAMPED',
        201,
        {
          status: 'STAMPED',
          cfdi: { id: 'g1', uuid: 'U', entrada: {} },
          period: { meses: '05', anio: 2026 },
          excluidasPorIvaMixto: 1,
          excluidas,
        },
      ],
    ])('🔴 %s ⇒ `excluidas` junto a `excluidasPorIvaMixto` (que se conserva)', async (_n, codigo, resultado) => {
      mockIssueGlobal.mockResolvedValue(resultado)
      const res = mockRes()
      await triggerGlobalCfdiController(globalReq(), res)
      expect(res.status).toHaveBeenCalledWith(codigo)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ excluidasPorIvaMixto: 1, excluidas }))
    })
    it('🔴 sin conteo por motivo (una global v1) ⇒ `excluidas: {}`, nunca ausente', async () => {
      mockIssueGlobal.mockResolvedValue({ status: 'NOTHING_TO_INVOICE', excluidasPorIvaMixto: 0 })
      const res = mockRes()
      await triggerGlobalCfdiController(globalReq(), res)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ excluidas: {} }))
    })
    it('🔴 CFDI_GLOBAL_ISSUED lleva `excluidas`, `ajustes` y `complementariaDe` (de la entrada de la global) en `data`', async () => {
      const ajustes = [{ indice: 0, deCents: 0, aCents: 1 }]
      mockIssueGlobal.mockResolvedValue({
        status: 'STAMPED',
        cfdi: { id: 'g1', uuid: 'U', entrada: { version: 2, ajustes, complementariaDe: 'g0' } },
        period: { meses: '05', anio: 2026 },
        candidateCount: 2,
        excluidasPorIvaMixto: 0,
        excluidas,
      })
      await triggerGlobalCfdiController(globalReq(), mockRes())
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CFDI_GLOBAL_ISSUED',
          data: expect.objectContaining({ excluidas, ajustes, complementariaDe: 'g0', count: 2, uuid: 'U' }),
        }),
      )
    })
    it('🔴 una global v1 (sin ajustes ni complementaria en su entrada) ⇒ `ajustes: []` y `complementariaDe: null`', async () => {
      mockIssueGlobal.mockResolvedValue({
        status: 'STAMPED',
        cfdi: { id: 'g1', uuid: 'U', entrada: { version: 1 } },
        period: { meses: '05', anio: 2026 },
        excluidasPorIvaMixto: 0,
      })
      await triggerGlobalCfdiController(globalReq(), mockRes())
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ excluidas: {}, ajustes: [], complementariaDe: null }) }),
      )
    })
  })

  it('returns 200 with NOTHING_TO_INVOICE message when no candidates in period', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'NOTHING_TO_INVOICE', excluidasPorIvaMixto: 2 })

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'NOTHING_TO_INVOICE', message: expect.stringContaining('No hay'), excluidasPorIvaMixto: 2 }),
    )
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('maps shared processing conflicts to 409 without an issue audit', async () => {
    mockIssueGlobal.mockRejectedValueOnce(new ConflictError('La factura se está procesando'))
    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 409 when SKIPPED (inactive CSD)', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'SKIPPED', reason: 'CSD inactivo' })

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 422 on VALIDATION_FAILED', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['El código postal no es válido'] })

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(422)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reasons: expect.arrayContaining(['El código postal no es válido']) }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 502 on STAMP_FAILED', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'STAMP_FAILED', cfdi: { lastError: 'PAC timeout' } })

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'El PAC rechazó el timbrado de la factura global' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 404 when the emisor does not belong to the caller venue (foreign emisor guard)', async () => {
    // Tenant guard returns null → 404
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue(null)

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Emisor fiscal no encontrado' }))
    // Service must NOT be called for a foreign emisor
    expect(mockIssueGlobal).not.toHaveBeenCalled()
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 500 on unexpected error from issueGlobalForEmisor', async () => {
    mockIssueGlobal.mockRejectedValue(new Error('Database connection failed'))

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al generar la factura global' }))
  })

  it('🔴 C1 (Tarea 8): pasa `desde` (un periodo reciente) al servicio; sin él, nada', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'NOTHING_TO_INVOICE', excluidasPorIvaMixto: 0 })
    await triggerGlobalCfdiController(globalReq({ body: { desde: '2026-10-09T06:00:00.000Z' } }), mockRes())
    expect(mockIssueGlobal).toHaveBeenLastCalledWith(expect.objectContaining({ emisorId: 'e1', desde: '2026-10-09T06:00:00.000Z' }))
    await triggerGlobalCfdiController(globalReq(), mockRes())
    expect(mockIssueGlobal.mock.calls.at(-1)[0].desde).toBeUndefined()
  })

  it('🔴 C1 (Tarea 8, C1-P16 = B): un periodo fuera de la ventana responde 400 con «pídelo a soporte», sin auditoría', async () => {
    mockIssueGlobal.mockRejectedValueOnce(new BadRequestError('Ese periodo ya no se emite desde aquí; pídelo a soporte.'))
    const res = mockRes()
    await triggerGlobalCfdiController(globalReq({ body: { desde: '2026-09-01T06:00:00.000Z' } }), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: 'Ese periodo ya no se emite desde aquí; pídelo a soporte.' })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('🔴 ronda 1 de la T11 (m4): una principal que YA estaba timbrada ⇒ 200 `yaTimbrada`, sin auditar una emisión nueva', async () => {
    mockIssueGlobal.mockResolvedValue({
      status: 'STAMPED',
      yaTimbrada: true,
      cfdi: { id: 'g1', uuid: 'U', serie: 'G', folio: '1', globalPeriod: { meses: '05', anio: 2026 }, pdfUrl: null, entrada: {} },
      period: { meses: '05', anio: 2026 },
      excluidasPorIvaMixto: 0,
      excluidas: {},
    })
    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'YA_TIMBRADA', yaTimbrada: true, cfdi: expect.objectContaining({ id: 'g1' }) }),
    )
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('🔴 C1 (Tarea 11): un periodo cuyo año ya no se admite responde 400 con su motivo (no «CSD inactivo»)', async () => {
    mockIssueGlobal.mockResolvedValue({ status: 'SKIPPED', reason: MOTIVO_ANIO_FUERA })
    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: MOTIVO_ANIO_FUERA })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 409 when issueGlobalForEmisor throws "Global en proceso" (concurrent in-flight)', async () => {
    mockIssueGlobal.mockRejectedValue(new Error('Global en proceso para este emisor y periodo'))

    const res = mockRes()
    await triggerGlobalCfdiController(globalReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Global en proceso para este emisor y periodo' }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })
})

// ==========================================
// listGlobalPeriodosController (C1, Tarea 8)
// ==========================================

describe('listGlobalPeriodosController', () => {
  const req = (overrides: Partial<any> = {}): any => ({
    params: { venueId: 'v1', emisorId: 'e1' },
    query: {},
    authContext: { venueId: 'v1', userId: 'u1' },
    ...overrides,
  })
  beforeEach(() => {
    jest.clearAllMocks()
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
  })

  it('🔴 200 con los periodos recientes del emisor tal como los da el servicio', async () => {
    const periodos = [
      {
        desde: '2026-10-04T06:00:00.000Z',
        hasta: '2026-10-05T06:00:00.000Z',
        meses: '10',
        anio: 2026,
        estado: 'SIN_GLOBAL',
        cfdiId: null,
        folio: null,
        motivo: null,
        corregidasPendientes: null,
        complementarias: [],
      },
    ]
    mockPeriodosDeLaGlobal.mockResolvedValue({ periodos })
    const res = mockRes()
    await listGlobalPeriodosController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ periodos })
    expect(mockPeriodosDeLaGlobal).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v1', emisorId: 'e1', now: expect.any(Date) }))
  })

  it('control — ola final: `globalApagada` llega al dashboard con ese nombre exacto (lo consume el panel en paralelo)', async () => {
    const respuesta = { periodos: [], otrasPeriodicidades: { globales: [], completo: true }, globalApagada: true }
    mockPeriodosDeLaGlobal.mockResolvedValue(respuesta)
    const res = mockRes()
    await listGlobalPeriodosController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json.mock.calls[0][0]).toHaveProperty('globalApagada', true)
  })

  it('🔴 404 si el emisor no es del negocio (no se consulta nada)', async () => {
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue(null)
    const res = mockRes()
    await listGlobalPeriodosController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Emisor fiscal no encontrado' }))
    expect(mockPeriodosDeLaGlobal).not.toHaveBeenCalled()
  })

  it('🔴 500 con mensaje en español si el servicio truena', async () => {
    mockPeriodosDeLaGlobal.mockRejectedValue(new Error('db down'))
    const res = mockRes()
    await listGlobalPeriodosController(req(), res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ error: 'Error interno al consultar los periodos de la factura global' })
  })
})

// ==========================================
// paraElContadorController (hz:eebc2dd4:D1)
// ==========================================

describe('paraElContadorController', () => {
  const req = (): any => ({
    params: { venueId: 'v1', emisorId: 'e1' },
    query: { mes: '2026-12', corte: '2027-01-01T00:00:00.000Z', cursor: 'o9' },
    authContext: { venueId: 'v1', userId: 'u1' },
  })

  it('200 con la página tal cual, para la sucursal de la dirección', async () => {
    mockPaginaDelContador.mockResolvedValue({ mes: '2026-12', ventas: [] })
    const res = mockRes()
    await paraElContadorController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ mes: '2026-12', ventas: [] })
    expect(mockPaginaDelContador).toHaveBeenCalledWith({
      venueId: 'v1',
      emisorId: 'e1',
      mes: '2026-12',
      corte: '2027-01-01T00:00:00.000Z',
      cursor: 'o9',
      now: expect.any(Date),
    })
  })

  it.each([
    [new BadRequestError('Ese mes todavía no empieza.'), 400, 'Ese mes todavía no empieza.'],
    [new Error('Emisor fiscal not found'), 404, 'Emisor fiscal no encontrado'],
    [new Error('db down'), 500, 'Error interno al juntar las ventas del mes'],
  ])('%s ⇒ %i con su texto', async (err, status, error) => {
    mockPaginaDelContador.mockRejectedValue(err)
    const res = mockRes()
    await paraElContadorController(req(), res)
    expect(res.status).toHaveBeenCalledWith(status)
    expect(res.json).toHaveBeenCalledWith({ error })
  })
})

// ==========================================
// listGlobalExcluidasController (C1, Tarea 12)
// ==========================================

describe('listGlobalExcluidasController', () => {
  const req = (query: Record<string, unknown> = {}): any => ({
    params: { venueId: 'v1', emisorId: 'e1' },
    query,
    authContext: { venueId: 'v1', userId: 'u1' },
  })
  const listado = {
    periodo: { meses: '05', anio: 2026, desde: new Date('2026-05-01T06:00:00.000Z'), hasta: new Date('2026-06-01T06:00:00.000Z') },
    estadoDelPeriodo: 'TIMBRADA',
    totales: { porMotivo: { EFECTIVO: 1 }, total: 1, completo: true, revisadas: 0 },
    corregidasPendientes: { n: 0, completo: true },
    ultimaCaptura: null,
    excluidas: [{ orderId: 'o1', folio: 'A-1', cobradoCents: 11600, motivo: 'EFECTIVO', texto: 't', detalle: 't' }],
    siguiente: null,
    revisadas: 1,
  }
  beforeEach(() => {
    jest.clearAllMocks()
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
    mockListarExcluidas.mockResolvedValue(listado)
  })

  it('🔴 200 con el listado tal como lo da el servicio, con lo que pidió la consulta (ya validada por el esquema)', async () => {
    const res = mockRes()
    await listGlobalExcluidasController(req({ principalId: 'g1', desde: '2026-05-01T06:00:00.000Z', cursor: 'o0', limite: 10 }), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(listado)
    expect(mockListarExcluidas).toHaveBeenCalledWith({
      venueId: 'v1',
      emisorId: 'e1',
      principalId: 'g1',
      desde: '2026-05-01T06:00:00.000Z',
      cursor: 'o0',
      limite: 10,
      now: expect.any(Date),
    })
  })

  it('🔴 sin consulta: el último periodo cerrado (no se inventa nada)', async () => {
    const res = mockRes()
    await listGlobalExcluidasController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(mockListarExcluidas).toHaveBeenCalledWith({ venueId: 'v1', emisorId: 'e1', now: expect.any(Date) })
  })

  it('🔴 404 si el emisor no es del negocio (no se consulta nada)', async () => {
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue(null)
    const res = mockRes()
    await listGlobalExcluidasController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith({ error: 'Emisor fiscal no encontrado' })
    expect(mockListarExcluidas).not.toHaveBeenCalled()
  })

  it('🔴 un periodo viejo o una global que no es principal de este emisor (BadRequestError) ⇒ 400 con su texto', async () => {
    mockListarExcluidas.mockRejectedValue(new BadRequestError('Ese periodo ya no se emite desde aquí; pídelo a soporte.'))
    const res = mockRes()
    await listGlobalExcluidasController(req({ desde: '2020-01-01T06:00:00.000Z' }), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: 'Ese periodo ya no se emite desde aquí; pídelo a soporte.' })
  })

  it('🔴 «not found» del servicio ⇒ 404; cualquier otro error ⇒ 500 en español', async () => {
    mockListarExcluidas.mockRejectedValueOnce(new Error('Emisor fiscal not found'))
    const res = mockRes()
    await listGlobalExcluidasController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith({ error: 'Emisor fiscal no encontrado' })
    mockListarExcluidas.mockRejectedValueOnce(new Error('db down'))
    const res2 = mockRes()
    await listGlobalExcluidasController(req(), res2)
    expect(res2.status).toHaveBeenCalledWith(500)
    expect(res2.json).toHaveBeenCalledWith({ error: 'Error interno al consultar las ventas que no entraron a la factura global' })
  })
})

// ==========================================
// C1 · Tarea 11: la complementaria de una global principal (vista previa y emisión)
// ==========================================

describe('previewGlobalComplementariaController / emitGlobalComplementariaController', () => {
  const req = (overrides: Partial<any> = {}): any => ({
    params: { venueId: 'v1', emisorId: 'e1', principalId: 'g-principal' },
    body: {},
    authContext: { venueId: 'v1', userId: 'u1' },
    ...overrides,
  })
  const excluidas = { PRODUCTO_POR_REVISAR: 1 }
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
  })

  it('🔴 vista previa: 200 con lo que da el servicio, pedido por el id de la principal (ruta)', async () => {
    const vista = {
      periodo: { desde: '2026-05-01T06:00:00.000Z', hasta: '2026-06-01T06:00:00.000Z', meses: '05', anio: 2026 },
      estadoPrincipal: 'TIMBRADA',
      corregidasPendientes: { n: 2, completo: true },
      siguienteLlave: 'k-c2',
      motivo: null,
    }
    mockVistaPreviaComplementaria.mockResolvedValue(vista)
    const res = mockRes()
    await previewGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(vista)
    expect(mockVistaPreviaComplementaria).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'v1', emisorId: 'e1', principalId: 'g-principal', now: expect.any(Date) }),
    )
  })
  it('🔴 vista previa: no es una principal timbrada ⇒ 400 con su texto; emisor ajeno ⇒ 404 sin consultar', async () => {
    mockVistaPreviaComplementaria.mockRejectedValue(
      new BadRequestError('La factura global principal de este periodo todavía no está timbrada; emítela primero.'),
    )
    const res = mockRes()
    await previewGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: expect.stringMatching(/principal/) })
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue(null)
    const res2 = mockRes()
    await previewGlobalComplementariaController(req(), res2)
    expect(res2.status).toHaveBeenCalledWith(404)
    expect(mockVistaPreviaComplementaria).toHaveBeenCalledTimes(1)
  })

  it('🔴 emisión timbrada: 201 con la forma del disparo + `complementariaDe`, y CFDI_GLOBAL_ISSUED con su principal', async () => {
    mockEmitirComplementaria.mockResolvedValue({
      status: 'STAMPED',
      complementariaDe: 'g-principal',
      cfdi: {
        id: 'g-c2',
        uuid: 'U2',
        serie: 'G',
        folio: '7',
        globalPeriod: { meses: '05', anio: 2026 },
        pdfUrl: 'https://cdn/c2.pdf',
        entrada: { version: 2, ajustes: [], complementariaDe: 'g-principal' },
      },
      period: { meses: '05', anio: 2026 },
      candidateCount: 1,
      excluidasPorIvaMixto: 0,
      excluidas,
    })
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(mockEmitirComplementaria).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'v1', emisorId: 'e1', principalId: 'g-principal', now: expect.any(Date), sandbox: true }),
    )
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith({
      excluidasPorIvaMixto: 0,
      excluidas,
      complementariaDe: 'g-principal',
      cfdi: { id: 'g-c2', uuid: 'U2', serie: 'G', folio: '7', globalPeriod: { meses: '05', anio: 2026 }, pdfUrl: 'https://cdn/c2.pdf' },
    })
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CFDI_GLOBAL_ISSUED',
        entityId: 'g-c2',
        staffId: 'u1',
        venueId: 'v1',
        data: expect.objectContaining({ complementariaDe: 'g-principal', count: 1, excluidas, ajustes: [] }),
      }),
    )
  })
  it.each([
    ['NOTHING_TO_INVOICE', 200, { status: 'NOTHING_TO_INVOICE', excluidasPorIvaMixto: 0, excluidas }],
    ['VALIDATION_FAILED', 422, { status: 'VALIDATION_FAILED', reasons: ['no cuadra'], excluidasPorIvaMixto: 0, excluidas }],
    ['STAMP_FAILED', 502, { status: 'STAMP_FAILED', cfdi: { lastError: 'rechazo del PAC' }, excluidasPorIvaMixto: 0, excluidas }],
  ])('🔴 %s ⇒ %i con `excluidas`, sin auditoría de emisión', async (_n, codigo, r) => {
    mockEmitirComplementaria.mockResolvedValue({ ...r, complementariaDe: 'g-principal' })
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(codigo)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ excluidas }))
    expect(mockLogAction).not.toHaveBeenCalled()
  })
  it('🔴 ronda 1 (m4): una complementaria que YA estaba timbrada ⇒ 200 `yaTimbrada`, sin auditar una emisión nueva', async () => {
    mockEmitirComplementaria.mockResolvedValue({
      status: 'STAMPED',
      yaTimbrada: true,
      complementariaDe: 'g-principal',
      cfdi: { id: 'g-c2', uuid: 'U2', serie: 'G', folio: '7', globalPeriod: { meses: '05', anio: 2026 }, pdfUrl: null, entrada: {} },
      excluidasPorIvaMixto: 0,
      excluidas: {},
    })
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'YA_TIMBRADA',
        yaTimbrada: true,
        complementariaDe: 'g-principal',
        message: expect.stringMatching(/ya estaba timbrada/),
        cfdi: expect.objectContaining({ id: 'g-c2', folio: '7' }),
      }),
    )
    expect(mockLogAction).not.toHaveBeenCalled()
  })
  it('🔴 el año ya no se admite (SKIPPED) ⇒ 400 con su motivo; el tope de 20 o «no es principal» (BadRequestError) ⇒ 400 con su texto', async () => {
    mockEmitirComplementaria.mockResolvedValue({ status: 'SKIPPED', reason: MOTIVO_ANIO_FUERA, complementariaDe: 'g-principal' })
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ error: MOTIVO_ANIO_FUERA })
    mockEmitirComplementaria.mockRejectedValue(
      new BadRequestError('Este periodo ya tiene 20 facturas globales complementarias; pide ayuda a soporte.'),
    )
    const res2 = mockRes()
    await emitGlobalComplementariaController(req(), res2)
    expect(res2.status).toHaveBeenCalledWith(400)
    expect(res2.json).toHaveBeenCalledWith({ error: expect.stringMatching(/20 facturas/) })
    expect(mockLogAction).not.toHaveBeenCalled()
  })
  it('🔴 M9: «en proceso» (el texto EXACTO) ⇒ 409 «Se está emitiendo…»; otro ConflictError ⇒ 409 con SU texto', async () => {
    mockEmitirComplementaria.mockRejectedValue(new ConflictError('PROCESANDO-LITERAL'))
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: 'Se está emitiendo; intenta en un minuto' })
    mockEmitirComplementaria.mockRejectedValue(new ConflictError('La entrada fiscal de esta factura requiere revisión de soporte.'))
    const res2 = mockRes()
    await emitGlobalComplementariaController(req(), res2)
    expect(res2.status).toHaveBeenCalledWith(409)
    expect(res2.json).toHaveBeenCalledWith({ error: 'La entrada fiscal de esta factura requiere revisión de soporte.' })
  })
  it('🔴 emisor ajeno ⇒ 404 sin emitir; error inesperado ⇒ 500 en español', async () => {
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue(null)
    const res = mockRes()
    await emitGlobalComplementariaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
    mockEmitirComplementaria.mockRejectedValue(new Error('db down'))
    const res2 = mockRes()
    await emitGlobalComplementariaController(req(), res2)
    expect(res2.status).toHaveBeenCalledWith(500)
    expect(res2.json).toHaveBeenCalledWith({ error: 'Error interno al emitir la factura global complementaria' })
  })
})

// ==========================================
// searchSatCatalogController
// ==========================================

describe('searchSatCatalogController', () => {
  function satReq(overrides: Partial<any> = {}): any {
    return {
      params: { venueId: 'v1' },
      query: { type: 'product', q: 'restaurante' },
      authContext: { venueId: 'v1' },
      ...overrides,
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
  })

  it('returns 200 with { results } for type=product', async () => {
    mockSearchSatCatalog.mockResolvedValue({
      results: [{ key: '90101500', description: 'Servicio de restaurante' }],
    })

    const res = mockRes()
    await searchSatCatalogController(satReq({ query: { type: 'product', q: 'restaurante' } }), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({
      results: [{ key: '90101500', description: 'Servicio de restaurante' }],
    })
    expect(mockSearchSatCatalog).toHaveBeenCalledWith({ type: 'product', q: 'restaurante', venueId: 'v1' })
  })

  it('returns 200 with { results } for type=unit', async () => {
    mockSearchSatCatalog.mockResolvedValue({
      results: [{ key: 'E48', description: 'Unidad de servicio' }],
    })

    const res = mockRes()
    await searchSatCatalogController(satReq({ query: { type: 'unit', q: 'servicio' } }), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({
      results: [{ key: 'E48', description: 'Unidad de servicio' }],
    })
  })

  it('returns 200 with empty results array when no matches', async () => {
    mockSearchSatCatalog.mockResolvedValue({ results: [] })

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ results: [] })
  })

  it('does NOT call logAction (this is a READ)', async () => {
    mockSearchSatCatalog.mockResolvedValue({ results: [] })

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 502 when service throws a facturapi provider error', async () => {
    mockSearchSatCatalog.mockRejectedValue(new Error('facturapi: upstream catalog error'))

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith({ error: 'No se pudo consultar el catálogo SAT' })
  })

  it('returns 502 when service throws an error matching /catalog/i', async () => {
    mockSearchSatCatalog.mockRejectedValue(new Error('catalog service unavailable'))

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith({ error: 'No se pudo consultar el catálogo SAT' })
  })

  it('returns 500 on unexpected errors not matching the provider pattern', async () => {
    mockSearchSatCatalog.mockRejectedValue(new Error('Database connection refused'))

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ error: 'Error interno al consultar el catálogo SAT' })
  })

  // ── Regresión de producción (2026-09-07, Testarudo Cafe, OWNER) ─────────────
  // El picker respondía 500 «La API key proporcionada no es válida»: el servicio usaba
  // la llave de CUENTA de Facturapi, que los catálogos rechazan, y el controlador
  // clasificaba por el texto del error, que no casaba /facturapi|catalog/i.

  it('pasa el venueId al servicio — la llave del catálogo es la del emisor de ESE negocio', async () => {
    mockSearchSatCatalog.mockResolvedValue({ results: [] })

    const res = mockRes()
    await searchSatCatalogController(satReq({ params: { venueId: 'venue-testarudo' }, query: { type: 'unit', q: 'pieza' } }), res)

    expect(mockSearchSatCatalog).toHaveBeenCalledWith({ type: 'unit', q: 'pieza', venueId: 'venue-testarudo' })
  })

  it('con q ausente pide la PRIMERA PÁGINA (q undefined), no una búsqueda por cadena vacía', async () => {
    mockSearchSatCatalog.mockResolvedValue({ results: [] })

    const res = mockRes()
    await searchSatCatalogController(satReq({ query: { type: 'product' } }), res)

    expect(mockSearchSatCatalog).toHaveBeenCalledWith({ type: 'product', q: undefined, venueId: 'v1' })
    expect(res.status).toHaveBeenCalledWith(200)
  })

  it('returns 502 cuando Facturapi RECHAZA LA LLAVE — el mensaje no casa ninguna palabra clave', async () => {
    mockSearchSatCatalog.mockRejectedValue(
      new SatCatalogUnavailableError(
        'PROVIDER_ERROR',
        'Facturapi no pudo devolver el catálogo de productos y servicios del SAT: La API key proporcionada no es válida',
      ),
    )

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith({
      error: 'No se pudo consultar el catálogo del SAT. Vuelve a intentarlo en unos minutos.',
      code: 'SAT_CATALOG_PROVIDER_ERROR',
    })
  })

  it('NO le filtra al usuario el mensaje crudo del proveedor', async () => {
    mockSearchSatCatalog.mockRejectedValue(new SatCatalogUnavailableError('PROVIDER_ERROR', 'La API key proporcionada no es válida'))

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('API key')
  })

  it('returns 400 accionable cuando al negocio le falta el emisor fiscal (NO_KEY)', async () => {
    mockSearchSatCatalog.mockRejectedValue(
      new SatCatalogUnavailableError(
        'NO_KEY',
        'El catálogo del SAT no está disponible para este negocio: falta configurar su emisor fiscal (Facturapi).',
      ),
    )

    const res = mockRes()
    await searchSatCatalogController(satReq(), res)

    // 400 y no 5xx: reintentar no sirve, y un 5xx dispararía alertas por un estado normal
    // (negocio a medio configurar). Mismo criterio que la exportación de gastos sin RFC.
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({
      error: 'El catálogo del SAT no está disponible para este negocio: falta configurar su emisor fiscal (Facturapi).',
      code: 'SAT_CATALOG_NO_KEY',
    })
  })
})

// ==========================================
// listCfdisController
// ==========================================

describe('listCfdisController', () => {
  const VENUE_ID = 'venue-xyz'

  function listReq(overrides: Partial<any> = {}): any {
    return {
      params: { venueId: VENUE_ID },
      query: { page: 1, pageSize: 20 },
      authContext: { venueId: VENUE_ID },
      ...overrides,
    }
  }

  const SAMPLE_RESULT = {
    cfdis: [
      {
        id: 'c1',
        type: 'INGRESO',
        status: 'STAMPED',
        flow: 'STAFF_B',
        isGlobal: false,
        orderId: 'o1',
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'Público en General',
        serie: 'F',
        folio: '1',
        uuid: 'uuid-1',
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
        stampedAt: new Date('2026-06-01T19:00:00.000Z'),
        createdAt: new Date('2026-06-01T19:00:00.000Z'),
        cancelStatus: null,
        xmlUrl: 'https://example.com/cfdi.xml',
        pdfUrl: 'https://example.com/cfdi.pdf',
        globalPeriod: null,
      },
    ],
    total: 1,
    page: 1,
    pageSize: 20,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
    // Default: venue exists with Mexico timezone
    mockPrismaVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockListCfdis.mockResolvedValue(SAMPLE_RESULT)
  })

  it('returns 200 with { cfdis, total, page, pageSize } on success', async () => {
    const res = mockRes()
    await listCfdisController(listReq(), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        cfdis: expect.any(Array),
        total: 1,
        page: 1,
        pageSize: 20,
      }),
    )
  })

  it('resolves venue from URL :venueId when present (URL wins over authContext — regression test)', async () => {
    // This is the core fix: a SUPERADMIN or multi-venue OWNER browsing a venue that differs
    // from their token venue must operate on the URL venue, not the stale JWT venue.
    // checkPermission (which runs before this controller) already verified access to
    // the URL venue via resolveRequestVenueId + resolveUserRoleForVenue, so using
    // the URL venue here is safe — no cross-venue escalation is possible.
    const req = listReq({
      params: { venueId: 'url-venue-id' },
      authContext: { venueId: 'token-venue-id' }, // stale JWT venue (e.g. after venue-switch)
    })

    const res = mockRes()
    await listCfdisController(req, res)

    // URL venue must win
    expect(mockListCfdis).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'url-venue-id' }))
    const callArg = mockListCfdis.mock.calls[0][0]
    expect(callArg.venueId).not.toBe('token-venue-id')
  })

  it('falls back to authContext.venueId when req.params has no venueId', async () => {
    const req = listReq({
      params: {}, // no venueId in params
      authContext: { venueId: 'token-venue-id' },
    })

    const res = mockRes()
    await listCfdisController(req, res)

    expect(mockListCfdis).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'token-venue-id' }))
  })

  it('uses x-venue-id header when params has no venueId and header is present', async () => {
    const req = listReq({
      params: {},
      headers: { 'x-venue-id': 'header-venue-id' },
      authContext: { venueId: 'token-venue-id' },
    })

    const res = mockRes()
    await listCfdisController(req, res)

    expect(mockListCfdis).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'header-venue-id' }))
  })

  it('passes venue timezone from DB to the service', async () => {
    mockPrismaVenueFindUnique.mockResolvedValue({ timezone: 'America/Monterrey' })

    const res = mockRes()
    await listCfdisController(listReq(), res)

    expect(mockListCfdis).toHaveBeenCalledWith(expect.objectContaining({ venueTimezone: 'America/Monterrey' }))
  })

  it('falls back to America/Mexico_City when venue is not found', async () => {
    mockPrismaVenueFindUnique.mockResolvedValue(null)

    const res = mockRes()
    await listCfdisController(listReq(), res)

    expect(mockListCfdis).toHaveBeenCalledWith(expect.objectContaining({ venueTimezone: 'America/Mexico_City' }))
  })

  it('does NOT call logAction (this is a READ)', async () => {
    const res = mockRes()
    await listCfdisController(listReq(), res)

    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('returns 500 with Spanish message on unexpected error', async () => {
    mockListCfdis.mockRejectedValue(new Error('DB connection refused'))

    const res = mockRes()
    await listCfdisController(listReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error interno al listar los CFDIs' }))
  })

  it('passes query filters to the service', async () => {
    const req = listReq({
      query: {
        status: 'STAMPED',
        flow: 'STAFF_B',
        isGlobal: false,
        receptorRfc: 'XAXX',
        from: '2026-06-01',
        to: '2026-06-30',
        page: 2,
        pageSize: 10,
      },
      authContext: { venueId: VENUE_ID },
    })

    const res = mockRes()
    await listCfdisController(req, res)

    expect(mockListCfdis).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'STAMPED',
        flow: 'STAFF_B',
        isGlobal: false,
        receptorRfc: 'XAXX',
        from: '2026-06-01',
        to: '2026-06-30',
        page: 2,
        pageSize: 10,
      }),
    )
  })
})

// ==========================================
// LOGO DEL EMISOR (Testarudo 21-sep: el PDF salía sin logo)
// ==========================================
describe('syncEmisorLogoController', () => {
  beforeEach(() => jest.clearAllMocks())

  it('200 { synced:true } y ActivityLog FISCAL_LOGO_SYNCED', async () => {
    mockSyncEmisorLogo.mockResolvedValue({ synced: true })
    const res = mockRes()
    await syncEmisorLogoController(mockReq({ params: { venueId: 'v1', emisorId: 'e1' }, authContext: { userId: 'u1' } }), res)
    expect(mockSyncEmisorLogo).toHaveBeenCalledWith({ emisorId: 'e1', expectedVenueId: 'v1' })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ synced: true })
    expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'FISCAL_LOGO_SYNCED', entityId: 'e1', venueId: 'v1' }))
  })

  it('200 { synced:false, reason } sin ActivityLog cuando no hay logo o no está provisionado', async () => {
    mockSyncEmisorLogo.mockResolvedValue({ synced: false, reason: 'NO_LOGO' })
    const res = mockRes()
    await syncEmisorLogoController(mockReq({ params: { venueId: 'v1', emisorId: 'e1' }, authContext: { userId: 'u1' } }), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ synced: false, reason: 'NO_LOGO' })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('404 cuando el emisor no es del venue', async () => {
    mockSyncEmisorLogo.mockRejectedValue(new Error('Emisor e1 not found'))
    const res = mockRes()
    await syncEmisorLogoController(mockReq({ params: { venueId: 'v1', emisorId: 'e1' }, authContext: { userId: 'u1' } }), res)
    expect(res.status).toHaveBeenCalledWith(404)
  })
})

// ==========================================
// DESCARGA DE PDF/XML (Testarudo 21-sep: el navegador los abría en vez de descargarlos)
// ==========================================
describe('downloadCfdiFileController', () => {
  const cfdi = { id: 'c1', venueId: 'v1', serie: 'A', folio: '14', pdfUrl: 'https://storage/x.pdf', xmlUrl: 'https://storage/x.xml' }
  const fetchBytes = jest.fn()
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetStatus.mockResolvedValue(cfdi)
    fetchBytes.mockResolvedValue(Buffer.from('%PDF-1.4'))
  })
  function fileRes() {
    const res: any = mockRes()
    res.setHeader = jest.fn().mockReturnValue(res)
    res.send = jest.fn().mockReturnValue(res)
    return res
  }

  it('manda el PDF como ADJUNTO con nombre serie-folio.pdf (el navegador lo guarda en Descargas)', async () => {
    const res = fileRes()
    await downloadCfdiFileController(mockReq({ params: { venueId: 'v1', cfdiId: 'c1' }, query: { type: 'pdf' } }), res, fetchBytes)
    expect(mockGetStatus).toHaveBeenCalledWith({ cfdiId: 'c1', expectedVenueId: 'v1' })
    expect(fetchBytes).toHaveBeenCalledWith('https://storage/x.pdf')
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf')
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="A-14.pdf"')
    expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Expose-Headers', 'Content-Disposition') // el dashboard es otro origen
    expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-1.4'))
  })

  it('type=xml → application/xml y .xml', async () => {
    const res = fileRes()
    await downloadCfdiFileController(mockReq({ params: { venueId: 'v1', cfdiId: 'c1' }, query: { type: 'xml' } }), res, fetchBytes)
    expect(fetchBytes).toHaveBeenCalledWith('https://storage/x.xml')
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/xml')
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="A-14.xml"')
  })

  it('400 con type inválido; 404 si el CFDI no tiene archivo todavía; 404 si es de otro venue', async () => {
    let res = fileRes()
    await downloadCfdiFileController(mockReq({ params: { venueId: 'v1', cfdiId: 'c1' }, query: { type: 'exe' } }), res, fetchBytes)
    expect(res.status).toHaveBeenCalledWith(400)

    mockGetStatus.mockResolvedValue({ ...cfdi, pdfUrl: null })
    res = fileRes()
    await downloadCfdiFileController(mockReq({ params: { venueId: 'v1', cfdiId: 'c1' }, query: { type: 'pdf' } }), res, fetchBytes)
    expect(res.status).toHaveBeenCalledWith(404)

    mockGetStatus.mockRejectedValue(new Error('CFDI c1 not found'))
    res = fileRes()
    await downloadCfdiFileController(mockReq({ params: { venueId: 'v1', cfdiId: 'c1' }, query: { type: 'pdf' } }), res, fetchBytes)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(fetchBytes).not.toHaveBeenCalled()
  })
})

// /full-testing 24-sep: los casos NORMALES (ya tiene factura, cancelación en trámite, venta ajena, sin emisor…)
// salían en el log como `error:`, igual que una caída. Eso ensucia Better Stack y esconde los fallos de verdad.
// Regla (la misma del controlador público): un 4xx esperado es `warn`; sólo lo que termina en 5xx es `error`.
describe('nivel del log en los fallos de facturación', () => {
  const log = jest.requireMock('../../../../src/config/logger') as { error: jest.Mock; warn: jest.Mock }

  beforeEach(() => {
    log.error.mockClear()
    log.warn.mockClear()
  })

  it.each([
    ['venta de otro negocio', 'Order o1 not found', 404],
    ['sin emisor', 'Order o1 not found or has no fiscal emisor configured', 404],
    ['comercio sin facturación', 'Facturación no habilitada para este comercio', 403],
    ['emisión en curso', 'CFDI en proceso para esta orden', 409],
  ])('Facturar: %s ⇒ %s como warn, nunca error', async (_caso, mensaje, status) => {
    mockIssue.mockRejectedValue(new Error(mensaje))
    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(status)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[cfdi.controller] issue failed'))
    expect(log.error).not.toHaveBeenCalled()
  })

  // C2 · T10 ronda 1 (M3, cambia A PROPÓSITO): la cancelación pendiente llega como ConflictError con código; sigue siendo warn.
  it('🔴 M3 — Facturar: cancelación pendiente (ConflictError con código) ⇒ 409 como warn, nunca error', async () => {
    mockIssue.mockRejectedValue(new ConflictError('La cancelación de la factura FT-1 sigue en trámite ante el SAT', 'CFDI_CANCEL_PENDING'))
    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(409)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[cfdi.controller] issue failed'))
    expect(log.error).not.toHaveBeenCalled()
  })

  it('Facturar: un fallo inesperado (500) sí es error', async () => {
    mockIssue.mockRejectedValue(new Error('Connection refused'))
    const res = mockRes()
    await issueCfdiForOrderController(mockReq(), res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Connection refused'))
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('Cancelar: factura no encontrada (404) es warn; un fallo inesperado (500) es error', async () => {
    mockCancel.mockRejectedValue(new Error('CFDI c1 not found'))
    const res404 = mockRes()
    await cancelCfdiController({ params: { cfdiId: 'c1', venueId: 'v1' }, body: { motivo: '02' } } as any, res404)
    expect(res404.status).toHaveBeenCalledWith(404)
    expect(log.warn).toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()

    log.warn.mockClear()
    mockCancel.mockRejectedValue(new Error('socket hang up'))
    const res500 = mockRes()
    await cancelCfdiController({ params: { cfdiId: 'c1', venueId: 'v1' }, body: { motivo: '02' } } as any, res500)
    expect(res500.status).toHaveBeenCalledWith(500)
    expect(log.error).toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
  })

  // El error tipado del catálogo trae su status en una variable (400 sin llave · 502 falló el proveedor).
  // Sin este caso, esa rama se quedaba SIN log alguno.
  it('Catálogo SAT: sin llave (400) es warn; el proveedor falló (502) es error', async () => {
    const req = { params: { venueId: 'v1' }, query: { type: 'product', q: 'cafe' }, authContext: { venueId: 'v1' } } as any
    mockSearchSatCatalog.mockRejectedValue(new SatCatalogUnavailableError('NO_KEY', 'Configura la llave de facturación'))
    const res400 = mockRes()
    await searchSatCatalogController(req, res400)
    expect(res400.status).toHaveBeenCalledWith(400)
    expect(log.warn).toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()

    log.warn.mockClear()
    mockSearchSatCatalog.mockRejectedValue(new SatCatalogUnavailableError('PROVIDER_ERROR', 'timeout'))
    const res502 = mockRes()
    await searchSatCatalogController(req, res502)
    expect(res502.status).toHaveBeenCalledWith(502)
    expect(log.error).toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
  })
})

it.each([
  'La factura de esta venta se está procesando; intenta de nuevo en unos minutos.',
  'La venta está incluida en una factura global.',
])('emisión devuelve el 409 tipado sin depender del texto: %s', async message => {
  mockIssue.mockRejectedValue(new ConflictError(message))
  const res = mockRes()
  await issueCfdiForOrderController(mockReq(), res)
  expect(res.status).toHaveBeenCalledWith(409)
  expect(res.json).toHaveBeenCalledWith({ error: message })
})

// C2 · Tarea 2 (M6/G4): si la cancelación de la original no se pudo ni anotar (nota de crédito viva), la sustituta YA está timbrada:
// la respuesta lo dice con el texto del conflicto, en un campo nuevo y opcional.
it('🔴 C2: la sustitución timbró y la cancelación de la original chocó con una nota viva ⇒ 200 con `cancelConflicto`', async () => {
  const texto = 'Esta factura tiene la nota de crédito A-3 vigente; el SAT exige cancelar primero lo relacionado.'
  mockReplace.mockResolvedValueOnce({
    status: 'REPLACED',
    sustituta: { id: 's1', uuid: 'UUID-SUB' },
    original: { uuid: 'UUID-ORIG' },
    cancelStatus: null,
    cancelPendiente: true,
    cancelConflicto: texto,
  })
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ cancelPendiente: true, cancelConflicto: texto }))
})

it('🔴 C2 ronda 2 (N3): la sustitución timbró y la cancelación de la original no salió por un aviso del PAC ⇒ 200 con `cancelAviso`', async () => {
  const texto = 'No se pudo consultar al SAT antes de enviar la cancelación: no se envió nada y la factura sigue vigente.'
  mockReplace.mockResolvedValueOnce({
    status: 'REPLACED',
    sustituta: { id: 's1', uuid: 'UUID-SUB' },
    original: { uuid: 'UUID-ORIG' },
    cancelStatus: 'REJECTED',
    cancelPendiente: true,
    cancelAviso: texto,
  })
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ cancelPendiente: true, cancelAviso: texto }))
})

// Ronda de la ola (3): la respuesta de «sustituir / terminar la sustitución» dice si la cancelación de la original quedó EN DUDA (sólo cuando
// es verdad, como la de cancelar) y si ESTA petición anotó un intento nuevo (siempre, `false` por omisión).
it('🔴 ronda (3): la sustitución con la cancelación en duda ⇒ `enDuda: true` y `cancelIntentoNuevo: true`', async () => {
  mockReplace.mockResolvedValueOnce({
    status: 'REPLACED',
    sustituta: { id: 's1', uuid: 'UUID-SUB' },
    original: { uuid: 'UUID-ORIG' },
    cancelStatus: 'REQUESTED',
    cancelPendiente: true,
    enDuda: true,
    cancelIntentoNuevo: true,
  })
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ cancelStatus: 'REQUESTED', enDuda: true, cancelIntentoNuevo: true }))
})
it('🔴 ronda (3): sin duda ni intento nuevo ⇒ sin `enDuda` y `cancelIntentoNuevo: false` (aunque el servicio no lo mande)', async () => {
  mockReplace.mockResolvedValueOnce({
    status: 'REPLACED',
    sustituta: { id: 's1', uuid: 'UUID-SUB' },
    original: { uuid: 'UUID-ORIG' },
    cancelStatus: 'REJECTED',
    cancelPendiente: true,
  })
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
  const body = res.json.mock.calls[0][0]
  expect(body).not.toHaveProperty('enDuda')
  expect(body.cancelIntentoNuevo).toBe(false)
})

// C2-pulido · G3 (guía de Facturación): «Corregir importe» nunca contesta 500 ante un rechazo de DOMINIO esperado.
describe('C2-pulido · G3 — sustituir: los rechazos de dominio no son 500', () => {
  const pedir = async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
    return res
  }
  it('control — la nota de crédito (ConflictError del servicio) ⇒ 409 con el texto en español', async () => {
    const texto = 'Esta es una nota de crédito (egreso), no una factura de venta; no se sustituye por este camino.'
    mockReplace.mockRejectedValueOnce(new ConflictError(texto))
    const res = await pedir()
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ error: texto })
  })
  it('🔴 hermano: el comercio con la facturación apagada (lo dice el motor al capturar) ⇒ 403 con el texto, como al facturar; no 500', async () => {
    mockReplace.mockRejectedValueOnce(new Error('Facturación no habilitada para este comercio'))
    const res = await pedir()
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith({ error: 'Facturación no habilitada para este comercio' })
  })
  it('control — un error inesperado sigue siendo 500 sin el texto interno', async () => {
    mockReplace.mockRejectedValueOnce(new Error('connection reset'))
    const res = await pedir()
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ error: 'Error interno al sustituir el CFDI' })
  })
})

it('replacement preserves shared ConflictError as409', async () => {
  mockReplace.mockRejectedValueOnce(new ConflictError('La factura de esta venta se está procesando; intenta de nuevo en unos minutos.'))
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
  expect(res.status).toHaveBeenCalledWith(409)
})

// C2 · ronda QA (D1): con el PAC sin contestar (`enviadoAt` puesto, `falloDefinitivo: false`) el documento quedó EN DUDA, no rechazado. El 502
// conserva `error`, `message` y `cfdiId` (clientes ya desplegados) y AGREGA `timbreEnDuda: true` para que el dashboard lo diga así.
describe('C2 · ronda QA (D1) — 502 de factura y nota: `timbreEnDuda`', () => {
  const enDuda = {
    id: 'c1',
    status: 'STAMP_FAILED',
    protocoloIva: 1,
    enviadoAt: new Date(),
    falloDefinitivo: false,
    lastError: 'fetch failed',
  }
  const rechazo = { ...enDuda, falloDefinitivo: true, lastError: 'RFC del receptor inválido' }
  beforeEach(() => jest.clearAllMocks())
  it.each([
    ['🔴 factura en duda', 'factura', enDuda, true],
    ['control — factura rechazada', 'factura', rechazo, false],
    ['🔴 nota en duda', 'nota', enDuda, true],
    ['control — nota rechazada', 'nota', rechazo, false],
  ] as const)('%s', async (_caso, doc, cfdi, duda) => {
    const res = mockRes()
    if (doc === 'factura') {
      mockIssue.mockResolvedValue({ status: 'STAMP_FAILED', cfdi })
      await issueCfdiForOrderController(mockReq(), res)
    } else {
      mockEmitNota.mockResolvedValue({ status: 'STAMP_FAILED', cfdi })
      await emitRefundCreditNoteController(mockReq({ params: { venueId: 'v1', refundId: 'r1' }, body: undefined }), res)
    }
    expect(res.status).toHaveBeenCalledWith(502)
    const body = res.json.mock.calls[0][0]
    expect(body).toMatchObject({ error: 'El PAC rechazó el timbrado', message: cfdi.lastError, cfdiId: 'c1' })
    if (duda) expect(body.timbreEnDuda).toBe(true)
    else expect(body).not.toHaveProperty('timbreEnDuda')
  })
})

// Ronda QA (hermanos): la factura GLOBAL (principal y complementaria) que quedó EN DUDA. Como la factura y la nota (D1): el 502 conserva
// `error`/`message` y AGREGA `timbreEnDuda: true` para que el dashboard no diga «el PAC rechazó».
describe('hz:eebc2dd4:D2 — una factura global por forma de pago', () => {
  const PROCESANDO = 'PROCESANDO-LITERAL' // el de la doble de cfdi.service, arriba
  const cfdi = (forma: string, extra: any = {}) => ({
    id: `g-${forma}`,
    uuid: `U-${forma}`,
    serie: 'F',
    folio: forma,
    entrada: {},
    ...extra,
  })
  const salio = (forma: string, extra: any = {}) => ({ forma, status: 'STAMPED', cfdi: cfdi(forma), candidateCount: 1, ...extra })
  const rechazada = (forma: string) => ({
    forma,
    status: 'STAMP_FAILED',
    cfdi: cfdi(forma, {
      status: 'STAMP_FAILED',
      folio: null,
      serie: null,
      falloDefinitivo: true,
      enviadoAt: new Date(),
      lastError: 'Lo dijo el SAT',
    }),
  })
  const rutas: Array<[string, (r: any) => Promise<any>, string | undefined]> = [
    [
      'la del periodo',
      async r => {
        mockIssueGlobal.mockResolvedValue(r)
        const res = mockRes()
        await triggerGlobalCfdiController(
          { params: { venueId: 'v1', emisorId: 'e1' }, body: {}, authContext: { userId: 'u1' } } as any,
          res,
        )
        return res
      },
      undefined,
    ],
    [
      'la complementaria',
      async r => {
        mockEmitirComplementaria.mockResolvedValue({ ...r, complementariaDe: 'g-principal' })
        const res = mockRes()
        await emitGlobalComplementariaController(
          { params: { venueId: 'v1', emisorId: 'e1', principalId: 'g-principal' }, body: {}, authContext: { userId: 'u1' } } as any,
          res,
        )
        return res
      },
      'g-principal',
    ],
  ]
  const resultado = (status: string, porForma: any[], extra: any = {}) => ({
    status,
    porForma,
    period: { meses: '05', anio: 2026 },
    excluidasPorIvaMixto: 0,
    excluidas: { EFECTIVO: 2 },
    ...extra,
  })
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
  })
  describe.each(rutas)('%s', (_n, pedir, complementariaDe) => {
    it('🔴 salieron las tres: 201 con cada una y un CFDI_GLOBAL_ISSUED por factura', async () => {
      const res = await pedir(resultado('STAMPED', [salio('01'), salio('04'), salio('28')]))
      expect(res.status).toHaveBeenCalledWith(201)
      const cuerpo = res.json.mock.calls[0][0]
      expect(cuerpo.porForma).toEqual(
        ['01', '04', '28'].map(f => ({ forma: f, status: 'STAMPED', cfdiId: `g-${f}`, folio: `F${f}`, motivo: null })),
      )
      expect(cuerpo).toMatchObject({ cfdi: { id: 'g-01' }, excluidas: { EFECTIVO: 2 } })
      expect(cuerpo.complementariaDe).toBe(complementariaDe)
      expect(cuerpo).not.toHaveProperty('reasons')
      expect(mockLogAction.mock.calls.map(([a]: any) => [a.action, a.entityId, a.data.formaPago, a.staffId])).toEqual(
        ['01', '04', '28'].map(f => ['CFDI_GLOBAL_ISSUED', `g-${f}`, f, 'u1']),
      )
    })
    it('🔴 dos ya estaban y salió la que faltaba: sólo ésa se audita', async () => {
      const res = await pedir(resultado('STAMPED', [salio('01', { yaTimbrada: true }), salio('04', { yaTimbrada: true }), salio('28')]))
      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json.mock.calls[0][0].cfdi.id).toBe('g-28')
      expect(res.json.mock.calls[0][0].porForma.map((f: any) => !!f.yaTimbrada)).toEqual([true, true, false])
      expect(mockLogAction).toHaveBeenCalledTimes(1)
    })
    it('🔴 una no salió: 201 con la que sí, y cuál falta y por qué', async () => {
      const res = await pedir(resultado('STAMP_FAILED', [salio('04'), rechazada('28')]))
      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json.mock.calls[0][0]).toMatchObject({
        reasons: ['Tarjeta de débito: Lo dijo el SAT'],
        porForma: [{ forma: '04' }, { forma: '28', status: 'STAMP_FAILED', motivo: 'Lo dijo el SAT' }],
      })
      expect(mockLogAction).toHaveBeenCalledTimes(1)
    })
    it('🔴 ninguna salió: 422 con el motivo de cada una; sin auditoría', async () => {
      const res = await pedir(
        resultado('STAMP_FAILED', [
          salio('01', { yaTimbrada: true }),
          rechazada('28'),
          { forma: '04', status: 'DETENIDO', reason: 'Pide ayuda.' },
        ]),
      )
      expect(res.status).toHaveBeenCalledWith(422)
      expect(res.json.mock.calls[0][0]).toMatchObject({
        error: 'No se pudo generar la factura global',
        reasons: ['Tarjeta de débito: Lo dijo el SAT', 'Tarjeta de crédito: Pide ayuda.'],
      })
      expect(mockLogAction).not.toHaveBeenCalled()
    })
    it('🔴 en duda: se marca y nunca enseña el error crudo del PAC', async () => {
      const enDuda = { ...rechazada('28') }
      enDuda.cfdi = { ...enDuda.cfdi, falloDefinitivo: false, protocoloIva: 1, lastError: 'ETIMEDOUT 10.0.0.1' } as any
      const res = await pedir(resultado('STAMP_FAILED', [salio('04'), enDuda]))
      const cuerpo = res.json.mock.calls[0][0]
      expect(cuerpo.porForma[1].timbreEnDuda).toBe(true)
      expect(JSON.stringify(cuerpo)).not.toContain('ETIMEDOUT')
    })
    it('🔴 el PAC no contestó ninguna: 502 «en duda» como la global única, no «No se pudo generar»', async () => {
      const enDuda = (f: string) => {
        const r = rechazada(f)
        return { ...r, cfdi: { ...r.cfdi, falloDefinitivo: false, protocoloIva: 1, lastError: 'ETIMEDOUT 10.0.0.1' } as any }
      }
      const res = await pedir(resultado('STAMP_FAILED', [salio('01', { yaTimbrada: true }), enDuda('04'), enDuda('28')]))
      expect(res.status).toHaveBeenCalledWith(502)
      const cuerpo = res.json.mock.calls[0][0]
      expect(cuerpo).toMatchObject({ timbreEnDuda: true, message: expect.stringContaining('No la vuelvas a emitir') })
      expect(cuerpo.porForma).toHaveLength(3)
      expect(JSON.stringify(cuerpo)).not.toContain('ETIMEDOUT')
      // Con una rechazada de verdad entre ellas sí hay algo que corregir: 422, como hoy.
      const mixta = await pedir(resultado('STAMP_FAILED', [enDuda('04'), rechazada('28')]))
      expect(mixta.status).toHaveBeenCalledWith(422)
      expect(mixta.json.mock.calls[0][0]).not.toHaveProperty('timbreEnDuda')
    })
    it('🔴 otra persona la está emitiendo: 409, no «el sello no está activo»', async () => {
      const res = await pedir(
        resultado('SKIPPED', [salio('04', { yaTimbrada: true }), { forma: '28', status: 'SKIPPED', reason: PROCESANDO }]),
      )
      expect(res.status).toHaveBeenCalledWith(409)
      expect(res.json.mock.calls[0][0].error).toBe('Se está emitiendo; intenta en un minuto')
    })
    it('🔴 ya estaban todas: 200 YA_TIMBRADA, sin auditoría; si algo detuvo al periodo entero, se dice', async () => {
      const ya = [salio('01', { yaTimbrada: true }), salio('04', { yaTimbrada: true })]
      const res = await pedir(resultado('STAMPED', ya, { yaTimbrada: true }))
      expect(res.status).toHaveBeenCalledWith(200)
      expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'YA_TIMBRADA', yaTimbrada: true, cfdi: { id: 'g-01' } })
      const frenada = await pedir(resultado('SKIPPED', ya, { reason: 'Ese año ya no lo admite el SAT.' }))
      expect(frenada.status).toHaveBeenCalledWith(422)
      expect(frenada.json.mock.calls[0][0].reasons).toEqual(['Ese año ya no lo admite el SAT.'])
      expect(mockLogAction).not.toHaveBeenCalled()
    })
  })
})

describe('ronda QA (hermanos) — 502 de la global: `timbreEnDuda`', () => {
  const enDuda = {
    id: 'g1',
    status: 'STAMP_FAILED',
    protocoloIva: 1,
    enviadoAt: new Date(),
    falloDefinitivo: false,
    lastError: 'fetch failed',
  }
  const rechazo = { ...enDuda, falloDefinitivo: true, lastError: 'CFDI40999' }
  const peticion = {
    params: { venueId: 'v1', emisorId: 'e1', principalId: 'g-principal' },
    body: {},
    authContext: { venueId: 'v1', userId: 'u1' },
  }
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogAction.mockResolvedValue(undefined)
    mockPrismaFiscalEmisorFindFirst.mockResolvedValue({ id: 'e1' })
  })
  it.each([
    ['🔴 principal en duda', 'principal', enDuda, true],
    ['control — principal rechazada', 'principal', rechazo, false],
    ['🔴 complementaria en duda', 'complementaria', enDuda, true],
    ['control — complementaria rechazada', 'complementaria', rechazo, false],
  ] as const)('%s', async (_caso, cual, cfdi, duda) => {
    const res = mockRes()
    const r = { status: 'STAMP_FAILED', cfdi, excluidasPorIvaMixto: 0, excluidas: {} }
    if (cual === 'principal') {
      mockIssueGlobal.mockResolvedValue(r)
      await triggerGlobalCfdiController({ ...peticion } as any, res)
    } else {
      mockEmitirComplementaria.mockResolvedValue({ ...r, complementariaDe: 'g-principal' })
      await emitGlobalComplementariaController({ ...peticion } as any, res)
    }
    expect(res.status).toHaveBeenCalledWith(502)
    const body = res.json.mock.calls[0][0]
    expect(body).toMatchObject({ message: cfdi.lastError })
    if (duda) expect(body.timbreEnDuda).toBe(true)
    else expect(body).not.toHaveProperty('timbreEnDuda')
  })
})

// Micro-ronda final (review-QA-rereview, Minor): la factura CORREGIDA de «Corregir importe» quedó EN DUDA. El 502 traía sólo el resultado, sin
// texto: el diálogo enseñaba «Request failed with status code 502». Con la MISMA regla (`timbreEnDuda`) agrega `timbreEnDuda` y el texto de
// quien opera (`textoDeTimbreEnDuda`); un rechazo sale como antes.
describe('micro-ronda final — 502 de «Corregir importe» con la corregida en duda', () => {
  const { textoDeTimbreEnDuda } = jest.requireActual('../../../../src/services/fiscal/timbreEnDuda')
  const sustituta = {
    id: 's1',
    status: 'STAMP_FAILED',
    protocoloIva: 1,
    enviadoAt: new Date(),
    falloDefinitivo: false,
    lastError: 'fetch failed',
  }
  const base = { status: 'STAMP_FAILED', original: { id: 'c1', uuid: 'U' }, cancelStatus: null, cancelPendiente: true }
  beforeEach(() => jest.clearAllMocks())
  it.each([
    ['🔴 en duda ⇒ `timbreEnDuda` y el texto «en duda… no la vuelvas a emitir»', sustituta, true],
    ['control — rechazo definitivo ⇒ el 502 de siempre, sin campo ni texto nuevos', { ...sustituta, falloDefinitivo: true }, false],
  ] as const)('%s', async (_caso, s, duda) => {
    mockReplace.mockResolvedValue({ ...base, sustituta: s })
    const res = mockRes()
    await replaceCfdiController({ params: { venueId: 'v1', cfdiId: 'c1' }, authContext: { venueId: 'v1' } } as any, res as any)
    expect(res.status).toHaveBeenCalledWith(502)
    const body = res.json.mock.calls[0][0]
    expect(body).toMatchObject({ status: 'STAMP_FAILED', sustituta: { id: 's1' }, cancelPendiente: true })
    if (duda) expect(body).toMatchObject({ timbreEnDuda: true, error: textoDeTimbreEnDuda('la factura corregida') })
    else {
      expect(body).not.toHaveProperty('timbreEnDuda')
      expect(body).not.toHaveProperty('error')
    }
  })
})

// ==========================================
// extraccionesPendientesController (C3, ola final · I-1)
// ==========================================

describe('extraccionesPendientesController', () => {
  const VENUE_ID = 'venue-xyz'
  const req = (overrides: Partial<any> = {}): any => ({
    params: { venueId: VENUE_ID },
    authContext: { venueId: 'token-venue' },
    ...overrides,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockExtraccionesPendientes.mockResolvedValue({
      total: 3,
      enProceso: 1,
      items: [{ id: 'e1', venueId: VENUE_ID, orderId: 'o1', serie: 'E', folio: '1', totalCents: 11600, stampedAt: new Date() }],
      siguiente: null,
    })
  })

  it('🔴 devuelve SÓLO { total, enProceso } (sin items ni cursor), del venue de la URL, con el tope mínimo', async () => {
    const res = mockRes()
    await extraccionesPendientesController(req(), res)

    expect(mockExtraccionesPendientes).toHaveBeenCalledTimes(1)
    expect(mockExtraccionesPendientes).toHaveBeenCalledWith([VENUE_ID], { limit: 1 })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ total: 3, enProceso: 1 })
  })

  it('el venue sale de la misma resolución que la lista (URL > x-venue-id > token)', async () => {
    await extraccionesPendientesController(req({ params: {} }), mockRes())
    expect(mockExtraccionesPendientes).toHaveBeenLastCalledWith(['token-venue'], { limit: 1 })
  })

  it('sin venue ⇒ 400 y no consulta', async () => {
    const res = mockRes()
    await extraccionesPendientesController(req({ params: {}, authContext: {} }), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(mockExtraccionesPendientes).not.toHaveBeenCalled()
  })

  it('un fallo de la consulta ⇒ 500 en español, sin filtrar el error', async () => {
    mockExtraccionesPendientes.mockRejectedValue(new Error('relation "Cfdi" blew up'))
    const res = mockRes()
    await extraccionesPendientesController(req(), res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('blew up')
  })

  it('🔴 la ruta usa el MISMO permiso que la lista (cfdi:view + plan CFDI) y va ANTES de /:cfdiId', () => {
    const fs = require('fs')
    const path = require('path')
    const rutas = fs.readFileSync(path.join(__dirname, '../../../../src/routes/dashboard.routes.ts'), 'utf8') as string
    const ruta = rutas.indexOf("'/venues/:venueId/cfdi/extracciones-pendientes'")
    expect(ruta).toBeGreaterThan(-1)
    expect(ruta).toBeLessThan(rutas.indexOf("'/venues/:venueId/cfdi/:cfdiId',"))
    const bloque = rutas.slice(ruta, rutas.indexOf('\n)', ruta))
    expect(bloque).toContain("checkFeatureAccess('CFDI')")
    expect(bloque).toContain("checkPermission('cfdi:view')")
    expect(bloque).toContain('extraccionesPendientesController')
  })
})

// D11: antes del formulario, el panel pregunta quién factura la venta (la misma regla que «Facturar», sin efectos).
describe('quienFacturaLaVentaController', () => {
  const req = () => ({ params: { orderId: 'o1', venueId: 'v1' } }) as any
  beforeEach(() => mockCfdiFindFirst.mockResolvedValue(null))
  const conMotivo = (bundle: any, motivo?: any) =>
    mockLoadOrder.mockImplementation(async (_id: string, opts: any) => {
      if (motivo) opts.explicar(motivo)
      return bundle
    })

  it('venta facturable ⇒ { listo: true }, cargada como el personal (permitirEfectivo)', async () => {
    conMotivo({ venueId: 'v1', facturacionEnabled: true })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ listo: true })
    expect(mockLoadOrder.mock.calls[0][1]).toEqual(expect.objectContaining({ permitirEfectivo: true }))
  })

  it('comercio sin configurar ⇒ { listo: false } con el motivo', async () => {
    conMotivo(null, { code: 'COMERCIO_SIN_CONFIGURAR', texto: 'TEXTO', venueId: 'v1' })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.json).toHaveBeenCalledWith({ listo: false, motivo: 'COMERCIO_SIN_CONFIGURAR', error: 'TEXTO' })
  })

  it('facturación apagada ⇒ { listo: false } aunque el bundle cargue', async () => {
    conMotivo({ venueId: 'v1', facturacionEnabled: false }, { code: 'FACTURACION_APAGADA', texto: 'APAGADA', venueId: 'v1' })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.json).toHaveBeenCalledWith({ listo: false, motivo: 'FACTURACION_APAGADA', error: 'APAGADA' })
  })

  it('Codex r1 #2: otro comercio de la cuenta no factura (bundle cargado + motivo) ⇒ { listo: false }', async () => {
    mockCfdiFindFirst.mockResolvedValue(null)
    conMotivo({ venueId: 'v1', facturacionEnabled: true }, { code: 'COMERCIO_SIN_CONFIGURAR', texto: 'OTRO', venueId: 'v1' })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.json).toHaveBeenCalledWith({ listo: false, motivo: 'COMERCIO_SIN_CONFIGURAR', error: 'OTRO' })
  })

  it('Codex r1 #1 / r2 #2-#3: con historia fiscal (un intento en cualquier estado, o en una global) no estorba: decide «Facturar»', async () => {
    mockCfdiFindFirst.mockResolvedValue({ id: 'cfdi-1' })
    conMotivo({ venueId: 'v1', facturacionEnabled: false }, { code: 'FACTURACION_APAGADA', texto: 'APAGADA', venueId: 'v1' })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.json).toHaveBeenCalledWith({ listo: true })
    expect(mockCfdiFindFirst.mock.calls[0][0].where).toEqual({
      venueId: 'v1',
      OR: [{ orderId: 'o1' }, { isGlobal: true, manifiestoGlobal: { some: { orderId: 'o1' } } }],
    })
  })

  it('SEGURIDAD: venta de otro negocio ⇒ 404 sin motivo (ni el nombre de su comercio)', async () => {
    conMotivo(null, { code: 'COMERCIO_SIN_CONFIGURAR', texto: 'El comercio «Ajeno»…', venueId: 'otro' })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('Ajeno')
  })

  it('SEGURIDAD: venta facturable de otro negocio ⇒ 404', async () => {
    conMotivo({ venueId: 'otro', facturacionEnabled: true })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it('la venta no existe ⇒ 404', async () => {
    conMotivo(null, { code: 'VENTA_NO_ENCONTRADA', texto: 'x', venueId: null })
    const res = mockRes()
    await quienFacturaLaVentaController(req(), res)
    expect(res.status).toHaveBeenCalledWith(404)
  })
})
