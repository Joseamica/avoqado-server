// Provider-agnostic CFDI contract. facturapi is the first adapter (spec §7.4).
// Money is integer cents end-to-end (cuadra al centavo).

export interface CreateOrgParams {
  legalName: string // razón social
  email: string
}

export interface CreateOrgResult {
  providerOrgId: string
  liveKey: string // per-org sk_live_ — caller encrypts before persisting
  testKey: string // per-org sk_test_
}

export interface UpdateOrgLegalParams {
  providerOrgId: string
  legalName: string
  taxSystem: string // c_RegimenFiscal
  zip: string // lugar de expedición
}

export interface UploadCsdParams {
  providerOrgId: string
  cerBase64: string
  keyBase64: string
  csdPassword: string
}

export interface UploadCsdResult {
  csdExpiresAt: Date | null
}

/**
 * Estado de la organización en el PAC (onboarding). `pendingSteps` trae los
 * códigos que el PAC reporta como faltantes para timbrar en Live:
 * 'legal' | 'logo' | 'certificate' | 'manifiesto'.
 */
export interface OrgStatusResult {
  isProductionReady: boolean
  pendingSteps: string[]
}

export interface ReceptorInput {
  rfc: string
  razonSocial: string
  regimenFiscal: string // c_RegimenFiscal
  codigoPostal: string
}

export interface ReceptorValidationResult {
  valid: boolean
  reasons: string[] // human-readable, Spanish (shown to staff/customer on failure)
}

/** Datos para crear/actualizar el Customer espejo en el PAC. */
export interface UpsertCustomerParams extends ReceptorInput {
  email?: string
  /** Id del Customer ya guardado, si existe. Se intenta actualizar antes de crear. */
  existingCustomerId?: string | null
}

/** Campo del formulario al que apunta un error de validación del SAT. */
export type SatValidationField = 'razonSocial' | 'rfc' | 'regimenFiscal' | 'codigoPostal' | 'email' | 'otro'

export interface SatValidationError {
  field: SatValidationField
  message: string
}

/** Resultado de validar los datos del receptor contra el padrón del SAT (sin gastar timbre). */
export interface SatValidationResult {
  valid: boolean
  errors: SatValidationError[]
}

/**
 * El proveedor rechazó el dato al dar de alta al cliente: un RFC que no está en la lista del SAT, un régimen que no le toca, un
 * código postal que no existe. 🔴 Es un veredicto sobre el receptor, no una caída: no se confunde con «el SAT no contestó».
 */
export class CustomerDataRejectedError extends Error {
  constructor(public readonly validation: SatValidationResult) {
    super(validation.errors.map(e => e.message).join(' · '))
    this.name = 'CustomerDataRejectedError'
  }
}

export interface CfdiItemTax {
  type: 'IVA' | 'IEPS' | 'ISR'
  factor: 'Tasa' | 'Cuota' | 'Exento'
  rate: number // e.g. 0.16
  withholding: boolean // true = retención, false = traslado
  /** Base del traslado en pesos con 6 decimales (concepto de la global con varias tasas, D4). Sin ella, el PAC la calcula del precio. */
  base?: string
}

export interface CfdiItemInput {
  satProductKey: string // ClaveProdServ
  satUnitKey: string // ClaveUnidad
  description: string
  quantity: number
  /**
   * Unit price in integer cents. Interpreted per `taxIncluded`:
   *   - taxIncluded=true  → IVA-INCLUDED (gross) — the PAC extracts the IVA so the stamped
   *                          total equals what the customer paid (Mexican POS convention).
   *   - taxIncluded=false → NET (sin IVA) — the PAC adds the IVA on top (separated-tax sources).
   */
  unitPriceCents: number
  /**
   * D9 (IVA por producto): precio unitario en PESOS con hasta 6 decimales, sólo cuando no cae en centavos (venta por peso cuyo
   * cobro redondeó precio × kilos). Si viene, es el precio que se manda al PAC; `unitPriceCents` conserva el redondeo para los
   * lectores de antes. Ausente en todo lo demás: las entradas viejas y su huella no cambian.
   */
  unitPriceDecimal?: string
  discountCents: number
  /**
   * hz:28d26371:D4: el descuento en PESOS con 6 decimales, sólo cuando ningún centavo entero cuadraba la factura con lo cobrado
   * (`conFraccionDeCentavo`). Si viene, es el que se manda al PAC; `discountCents` es su redondeo. Ausente en todo lo demás: las
   * entradas viejas y su huella no cambian.
   */
  discountDecimal?: string
  objetoImp: string // 01/02/03
  taxes: CfdiItemTax[]
  /** When true, `unitPriceCents` is IVA-included and the PAC must back-compute the base (tax_included). Default false. */
  taxIncluded?: boolean
  /** NoIdentificacion (H3: el folio del ticket en la global; C2/C3: el ticket en la nota). */
  sku?: string
}

export interface CreateInvoiceParams {
  receptor: ReceptorInput & { usoCfdi: string; email?: string }
  items: CfdiItemInput[]
  formaPago: string // c_FormaPago
  metodoPago: 'PUE' | 'PPD'
  serie?: string
  idempotencyKey: string
  /** Stamped as `external_id` on the PAC document — enables deterministic orphan lookup in reconcile. */
  externalId?: string
  /** Folio corto del ticket de la venta (hz:d3f83370:D1). Se imprime SÓLO en el PDF del PAC; nunca en un campo que se timbre. */
  ticket?: string
  /**
   * CFDI relacionado (c_TipoRelacion). Hoy sólo se usa '04' = "Sustitución de los CFDI previos":
   * la factura CORREGIDA declara a cuál sustituye, y la original se cancela con motivo 01 apuntando
   * a ésta. Sin la relación, el SAT ve dos ingresos por la misma venta.
   */
  relation?: { tipoRelacion: '04'; relatedUuids: string[] }
}

/**
 * Params para timbrar un CFDI 4.0 tipo "E" (EGRESO = nota de crédito).
 *
 * Ampara una DEVOLUCIÓN/descuento sobre un CFDI de ingreso ya timbrado. La venta original
 * NO se toca y el CFDI de ingreso NO se cancela (decisión del founder 2026-08-18; es también
 * lo que hacen Toast/Square/Clip y lo que pide el SAT): se emite un comprobante NUEVO
 * relacionado al original.
 *
 * `relationship` es c_TipoRelacion — '01' = "Nota de crédito de los documentos relacionados".
 * `receptor.usoCfdi` debe ser 'G02' ("Devoluciones, descuentos o bonificaciones").
 */
export interface CreditNoteParams {
  /** Identidad versionada únicamente para reservas del protocolo IVA. */
  protocoloIva?: 1
  receptor: ReceptorInput & { usoCfdi: string; email?: string }
  items: CfdiItemInput[]
  formaPago: string // c_FormaPago — cómo se devolvió el dinero
  metodoPago: 'PUE' | 'PPD'
  serie?: string
  idempotencyKey: string
  /** Stamped as `external_id` on the PAC document — enables deterministic orphan lookup. */
  externalId?: string
  /** c_TipoRelacion. Hoy siempre '01' (nota de crédito). */
  relationship: '01'
  /** UUID(s) (folios fiscales) del/los CFDI de ingreso que se acreditan. */
  relatedUuids: string[]
}

/** SAT c_Periodicidad: 01=Diario, 02=Semanal, 03=Quincenal, 04=Mensual, 05=Bimestral */
export type SatPeriodicidadCode = '01' | '02' | '03' | '04' | '05'

/** facturapi InvoicingPeriod enum values (verified against SDK enums.d.ts GlobalInvoicePeriodicity). */
export type FacturapiPeriodicity = 'day' | 'week' | 'fortnight' | 'month' | 'two_months'

export interface GlobalInvoiceParams {
  /** XAXX010101000 público-en-general receptor */
  receptor: {
    legal_name: 'PÚBLICO EN GENERAL'
    tax_id: 'XAXX010101000'
    tax_system: '616'
    address: { zip: string }
  }
  /** Factura global items — one per order/ticket */
  items: CfdiItemInput[]
  /** c_FormaPago — typically '01' (efectivo) for mixed-method global; '99' if ambiguous */
  payment_form: string
  /** Use S01 (Sin efectos fiscales) — mandatory for público en general */
  use: 'S01'
  serie?: string
  /** facturapi global period object */
  global: {
    periodicity: FacturapiPeriodicity
    months: string // SAT c_Meses code string (e.g. '05' for May, '13' for Jan+Feb bimestral)
    year: number
  }
  /** Stamped as `external_id` on the PAC document — enables deterministic orphan lookup in reconcile. */
  externalId?: string
  /** Sólo envíos explícitos protocolo1: llave versionada del intento. */
  idempotencyKey?: string
}

export interface StampedInvoice {
  providerInvoiceId: string
  uuid: string | null // null mientras el PAC sigue procesando
  serie: string | null
  folio: string | null
  totalCents: number
  stampedAt: Date
  status: 'valid' | 'canceled' | 'pending'
}

/**
 * Lightweight projection of a PAC invoice used by the reconcile job to detect an
 * orphaned stamp (a document that exists at the PAC but was never persisted on our side).
 * Carries the few fields needed to match a stuck `Cfdi` row: total, receptor, global flag,
 * plus the identifiers required to complete the row if a match is found.
 */
export interface ProviderInvoiceSummary {
  providerInvoiceId: string
  uuid: string | null
  serie: string | null
  folio: string | null
  totalCents: number
  status: 'valid' | 'canceled' | 'pending'
  /** receptor RFC (tax_id) — used to match individual CFDIs by RFC, globals by XAXX010101000 */
  customerTaxId: string | null
  /** true when the PAC document is a factura global (has a global period block) */
  isGlobal: boolean
  stampedAt: Date | null
}

export interface SearchInvoicesParams {
  /** lower bound on the PAC invoice date (inclusive) */
  since: Date
  /** upper bound on the PAC invoice date (inclusive) */
  until: Date
  /** free-text search (PAC matches against receptor RFC / legal name / folio) */
  q?: string
}

export interface InvoiceSearchResult {
  invoices: ProviderInvoiceSummary[]
  /**
   * true when the PAC reported MORE results than were returned (pagination). The reconcile
   * job must NOT treat a "no match" as definitive when results were truncated — otherwise it
   * could reset a row that actually has an orphaned stamp on a later page and double-stamp it.
   */
  truncated: boolean
}

export interface CancelInvoiceParams {
  providerInvoiceId: string
  motivo: '01' | '02' | '03' | '04'
  substituteUuid?: string // required when motivo = 01
}

export interface CancelInvoiceResult {
  /**
   * Desenlace de la SOLICITUD de cancelación ante el PAC/SAT.
   * 🔴 `none` = el PAC NO registró ninguna cancelación (la factura sigue viva) y `expired` = la
   * solicitud caducó sin respuesta del receptor. Ninguno de los dos puede leerse como cancelado:
   * darlos por buenos deja DOS facturas vigentes en una sustitución.
   */
  status: 'pending' | 'accepted' | 'canceled' | 'rejected' | 'expired' | 'none'
  cancelledAt: Date | null
}

/** Tax line of a related document inside a payment complement (Pago 2.0). Money in CENTS. */
export interface PaymentComplementTax {
  baseCents: number
  rate: number
  type: 'IVA' | 'IEPS' | 'ISR'
  factor: 'Tasa' | 'Cuota' | 'Exento'
  withholding: boolean
}

/** A document settled by a payment (the original PPD invoice). Money in CENTS. */
export interface PaymentComplementRelatedDoc {
  uuid: string
  amountCents: number // importe pagado en este recibo
  installment: number // num_parcialidad (1-based)
  lastBalanceCents: number // imp_saldo_ant (saldo antes de este pago)
  taxes: PaymentComplementTax[]
}

/** Params to stamp a CFDI 4.0 tipo "P" (Recibo Electrónico de Pago / complemento de pago). */
export interface PaymentComplementParams {
  receptor: ReceptorInput & { email?: string }
  paymentDate: Date
  paymentForm: string // c_FormaPago (forma real del pago recibido)
  serie?: string
  externalId?: string
  relatedDocuments: PaymentComplementRelatedDoc[]
}

/**
 * A CFDI provider (PAC integration layer). facturapi is the first adapter.
 */
export interface FiscalProvider {
  readonly name: string
  createOrganization(params: CreateOrgParams): Promise<CreateOrgResult>
  updateOrgLegal(params: UpdateOrgLegalParams): Promise<void>
  uploadCsd(params: UploadCsdParams): Promise<UploadCsdResult>
  /** Consulta el estado de onboarding de la org en el PAC (pasos pendientes, p.ej. la Carta Manifiesto). */
  getOrganizationStatus(providerOrgId: string): Promise<OrgStatusResult>
  /** Sube el logo del negocio a la org del PAC: es lo que imprime en el PDF de cada factura. */
  uploadLogo(providerOrgId: string, image: Buffer): Promise<void>
  // NOTA: la validación de formato del receptor NO vive aquí. `validateBeforeStamp()`
  // (src/services/fiscal/cfdiValidation.ts) es el único pre-check antes de timbrar y ya
  // cubre RFC, CP, razón social, régimen y uso de CFDI — además de CSD, forma de pago,
  // conceptos y que el dinero cuadre al centavo. Hubo aquí un `validateReceptor` que
  // duplicaba un subconjunto más débil de eso y que nunca se llamó desde ningún lado;
  // se eliminó porque parecía una defensa activa sin serlo. No lo reintroduzcas: si hace
  // falta más validación de formato, va en `validateBeforeStamp`.
  /** Crea o actualiza el Customer espejo en el PAC. Devuelve su id. */
  upsertCustomer(params: UpsertCustomerParams): Promise<string>
  /** Valida los datos del Customer contra el padrón del SAT. No gasta timbre. */
  validateCustomerTaxInfo(customerId: string): Promise<SatValidationResult>
  createInvoice(params: CreateInvoiceParams): Promise<StampedInvoice>
  /** Issues a factura global to "Público en General" (RFC XAXX010101000). */
  createGlobalInvoice(params: GlobalInvoiceParams): Promise<StampedInvoice>
  getInvoice(providerInvoiceId: string): Promise<StampedInvoice>
  /**
   * Looks up a PAC invoice by the `external_id` we stamped on it at creation time
   * (= our `idempotencyKey`). Returns the matching summary, or null when none is found.
   *
   * Contract:
   *   - A result with status 'valid' → the document is a valid stamp.
   *   - A result with status 'canceled' → a stamp happened but was later canceled; caller treats as INCONCLUSIVE.
   *   - null → no document found with that external_id (deterministic NONE for reconcile).
   *   - If the PAC returns >1 match (shouldn't happen), returns the first 'valid' one, else the first result.
   */
  findByExternalId(externalId: string): Promise<ProviderInvoiceSummary | null>
  /**
   * Searches the PAC's invoices (read-only). Used by the reconcile job to find an orphaned
   * stamp when we hold no providerInvoiceId for a stuck row. Returns lightweight summaries
   * plus a `truncated` flag so the caller can avoid resetting a row when results were paginated.
   */
  searchInvoices(params: SearchInvoicesParams): Promise<InvoiceSearchResult>
  downloadXml(providerInvoiceId: string): Promise<Buffer>
  downloadPdf(providerInvoiceId: string): Promise<Buffer>
  cancelInvoice(params: CancelInvoiceParams): Promise<CancelInvoiceResult>
  /**
   * Consulta (sin volver a pedirla) cómo va una cancelación que el SAT dejó «en trámite». Opcional por
   * proveedor: sin él, la cancelación pendiente sólo se resuelve a mano.
   */
  getCancellationStatus?(providerInvoiceId: string): Promise<CancelInvoiceResult>
  /** Timbra un recibo de NÓMINA (CFDI 4.0 tipo "N" + complemento Nómina 1.2). Opcional por proveedor. */
  createPayrollReceipt?(params: PayrollReceiptParams): Promise<StampedInvoice>
  /** Timbra un CFDI 4.0 tipo "P" (Recibo Electrónico de Pago / complemento de pago). Opcional por proveedor. */
  createPaymentComplement?(params: PaymentComplementParams): Promise<StampedInvoice>
  /** Timbra un CFDI 4.0 tipo "E" (EGRESO / nota de crédito) relacionado a un CFDI de ingreso. Opcional por proveedor. */
  createCreditNote?(params: CreditNoteParams): Promise<StampedInvoice>
  /** Envía el CFDI (PDF+XML) por correo al receptor. Si `email` es null, usa el del cliente registrado. Opcional. */
  sendInvoiceByEmail?(providerInvoiceId: string, email?: string): Promise<void>
}

/** Una percepción del recibo de nómina (c_TipoPercepcion). Importes en centavos. */
export interface PayrollPercepcion {
  clave: string // c_TipoPercepcion, p.ej. '001' (sueldos)
  concepto: string
  gravadoCents: number
  exentoCents: number
}

/** Una deducción del recibo de nómina (c_TipoDeduccion). Importe en centavos. */
export interface PayrollDeduccion {
  clave: string // c_TipoDeduccion, p.ej. '002' (ISR), '001' (IMSS), '004' (otros)
  concepto: string
  importeCents: number
}

/** Un "otro pago" del recibo (c_TipoOtroPago). El subsidio para el empleo va aquí (clave '002'). */
export interface PayrollOtroPago {
  clave: string // c_TipoOtroPago, p.ej. '002' (subsidio para el empleo)
  concepto: string
  importeCents: number
  /** Si es subsidio (clave 002): el subsidio CAUSADO (SAT lo exige en el nodo SubsidioAlEmpleo). */
  subsidioCausadoCents?: number
}

export interface PayrollReceiptReceptor {
  rfc: string
  nombre: string
  curp?: string | null
  numSeguridadSocial?: string | null
  fechaInicioRelLaboral?: string | null // YYYY-MM-DD
  tipoContrato: string // c_TipoContrato
  tipoRegimen: string // c_TipoRegimenContratacion
  numEmpleado: string
  periodicidadPago: string // c_PeriodicidadPago (02 semanal, 03 quincenal, 04 mensual)
  claveEntFed: string // c_Estado
  salarioBaseCotAporCents?: number | null
  salarioDiarioIntegradoCents?: number | null
  puesto?: string | null
  codigoPostal: string // CP del receptor (lo exige el PAC para el customer)
}

export interface PayrollReceiptParams {
  receptor: PayrollReceiptReceptor
  registroPatronal?: string | null
  tipoNomina: 'O' | 'E' // ordinaria / extraordinaria
  fechaPago: string // YYYY-MM-DD
  fechaInicialPago: string
  fechaFinalPago: string
  numDiasPagados: number
  percepciones: PayrollPercepcion[]
  deducciones: PayrollDeduccion[]
  otrosPagos: PayrollOtroPago[]
  idempotencyKey: string
}
