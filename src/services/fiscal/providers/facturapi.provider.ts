import Facturapi from 'facturapi'
import { fromZonedTime } from 'date-fns-tz'
import logger from '../../../config/logger'
import { escapeHtml } from '../../../controllers/public/publicHtml'
import {
  CancelInvoiceParams,
  CancelInvoiceResult,
  CfdiItemInput,
  CreateInvoiceParams,
  CreateOrgParams,
  CreateOrgResult,
  CreditNoteParams,
  CustomerDataRejectedError,
  FiscalProvider,
  GlobalInvoiceParams,
  InvoiceSearchResult,
  OrgStatusResult,
  PaymentComplementParams,
  PayrollReceiptParams,
  ProviderInvoiceSummary,
  SatValidationField,
  SatValidationResult,
  SearchInvoicesParams,
  StampedInvoice,
  UpdateOrgLegalParams,
  UploadCsdParams,
  UploadCsdResult,
  UpsertCustomerParams,
} from './fiscal-provider.interface'

const toPesos = (cents: number): number => Math.round(cents) / 100
const toCents = (pesos: number): number => Math.round(pesos * 100)

/** Sandbox probe 2026-09-26: duplicate POST returns 409, not the existing document. */
export const FACTURAPI_DEDUPLICA = false
export const RECHAZOS_CONFIRMADOS = ['invalid_request', 'product_key_not_found', 'invoice_stamping_validation_error'] as const

/**
 * C2 (ronda 1, I2): tiempos límite de las llamadas de CANCELACIÓN a Facturapi. El umbral de «envío terminado» de la cancelación
 * (`ENVIO_TERMINADO_MS`, cfdi.service.ts) se DERIVA de estos dos: el dueño hace una consulta previa y luego el POST.
 */
export const TIEMPO_LIMITE_CONSULTA_MS = 30_000
export const TIEMPO_LIMITE_ENVIO_MS = 30_000

export class ProviderHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'ProviderHttpError'
  }
}

export function esRechazoConfirmado(error: unknown, primerEnvio: boolean): boolean {
  return (
    primerEnvio &&
    error instanceof ProviderHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    RECHAZOS_CONFIRMADOS.some(code => code === error.code)
  )
}

/** facturapi adapter. Instantiate per-emisor with that org's secret key (or the test key in sandbox). */
/**
 * H22 (auditoría 2026-09-30): Facturapi manda `stamp.date` en hora de México SIN zona. `new Date(...)` la leía en el huso del
 * servidor y en producción (UTC) quedaba 6 h antes. Con zona (`Z` o desfase), tal cual.
 */
export function parseStampDate(raw: string): Date {
  return /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? new Date(raw) : fromZonedTime(raw, 'America/Mexico_City')
}

export class FacturapiProvider implements FiscalProvider {
  readonly name = 'facturapi'
  private client: Facturapi

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new Error('FacturapiProvider requires an API key')
    this.client = new Facturapi(apiKey)
  }

  async createOrganization(params: CreateOrgParams): Promise<CreateOrgResult> {
    // organizations.create() returns Organization (no api keys in the response).
    // Retrieve the keys via separate calls after creation.
    const org = await this.client.organizations.create({ name: params.legalName })
    const [liveKey, testKey] = await Promise.all([
      this.client.organizations.renewLiveApiKey(org.id),
      this.client.organizations.getTestApiKey(org.id),
    ])
    return { providerOrgId: org.id, liveKey, testKey }
  }

  /**
   * Updates the org's legal information in facturapi.
   * SDK method confirmed: organizations.updateLegal(id, data) — see node_modules/facturapi/dist/resources/organizations.d.ts
   */
  async updateOrgLegal(params: UpdateOrgLegalParams): Promise<void> {
    // OrganizationLegalInput requires FOUR fields: name (nombre comercial),
    // legal_name, tax_system, address — omitting name rejects the whole call
    // with 'El campo "name" es requerido.' We don't track a separate commercial
    // name, so the razón social doubles as it.
    await this.client.organizations.updateLegal(params.providerOrgId, {
      name: params.legalName,
      legal_name: params.legalName,
      tax_system: params.taxSystem,
      address: { zip: params.zip },
    })
  }

  async getOrganizationStatus(providerOrgId: string): Promise<OrgStatusResult> {
    const org: any = await this.client.organizations.retrieve(providerOrgId)
    return {
      isProductionReady: !!org.is_production_ready,
      pendingSteps: Array.isArray(org.pending_steps) ? org.pending_steps.map((s: any) => String(s.type)) : [],
    }
  }

  /**
   * PUT /v2/organizations/{id}/certificate, multipart `cer` · `key` · `password` (los mismos campos que manda el SDK).
   * Va por `fetch` y no por el SDK (hz:b0c28cec:D1): el SDK tira un `Error(message)` sin status ni `code`, y sin el `code`
   * no se puede decirle al dueño si se equivocó de contraseña, de pareja o subió su e.firma. Ni los archivos ni la
   * contraseña se escriben en ningún log.
   */
  async uploadCsd(params: UploadCsdParams): Promise<UploadCsdResult> {
    const form = new FormData()
    form.append('cer', new Blob([Buffer.from(params.cerBase64, 'base64')], { type: 'application/octet-stream' }), 'cer.cer')
    form.append('key', new Blob([Buffer.from(params.keyBase64, 'base64')], { type: 'application/octet-stream' }), 'key.key')
    form.append('password', params.csdPassword)
    const response = await fetch(`https://www.facturapi.io/v2/organizations/${encodeURIComponent(params.providerOrgId)}/certificate`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(TIEMPO_LIMITE_ENVIO_MS),
    })
    const body: any = await response.json().catch(() => null)
    if (!response.ok)
      throw new ProviderHttpError(
        response.status,
        typeof body?.code === 'string' ? body.code : null,
        typeof body?.message === 'string' && body.message ? body.message : `Facturapi HTTP ${response.status}`,
      )
    const expiresAt = body?.certificate?.expires_at ?? null
    return { csdExpiresAt: expiresAt ? new Date(expiresAt) : null }
  }

  /** organizations.uploadLogo(id, file) — BinaryInput acepta Buffer (Uint8Array) directo, igual que el CSD. */
  async uploadLogo(providerOrgId: string, image: Buffer): Promise<void> {
    await this.client.organizations.uploadLogo(providerOrgId, image)
  }

  /**
   * Normaliza el nombre del receptor justo antes de mandarlo al PAC — la última red antes
   * del SAT. El padrón del SAT guarda las razones sociales en MAYÚSCULAS; un nombre bien
   * escrito pero en minúsculas o con espacios de más puede rechazarse con "El campo Nombre
   * del receptor debe pertenecer al nombre asociado al RFC" aunque el texto sea correcto.
   *
   * Sólo trim + colapso de espacios + MAYÚSCULAS. 🔴 NO quita el régimen de capital
   * ("SA DE CV", "S DE RL") — el SAT lo prefiere fuera, pero hay contribuyentes registrados
   * CON él en el padrón, así que quitarlo automáticamente rompería a esos.
   */
  static normalizeReceptorName(nombre: string): string {
    return nombre.trim().replace(/\s+/g, ' ').toUpperCase()
  }

  /**
   * Mapea el `path` que devuelve Facturapi al campo del formulario. Los paths siguen la
   * forma del payload de Customer (`legal_name`, `tax_id`, `tax_system`, `address.zip`),
   * no los nombres del CFDI.
   */
  private static mapValidationPath(path: string): SatValidationField {
    if (path.startsWith('legal_name')) return 'razonSocial'
    if (path.startsWith('tax_id')) return 'rfc'
    if (path.startsWith('tax_system')) return 'regimenFiscal'
    if (path.startsWith('address')) return 'codigoPostal'
    if (path.startsWith('email')) return 'email'
    return 'otro'
  }

  async upsertCustomer(params: UpsertCustomerParams): Promise<string> {
    const payload = {
      // Normalizado: este mismo Customer es el que luego valida `validateCustomerTaxInfo()` contra
      // el padrón del SAT, y ese padrón guarda las razones sociales en MAYÚSCULAS — sin esto la
      // validación podía rechazar un nombre correcto solo por venir en minúsculas/espacios de más,
      // mientras el timbrado (que sí normaliza) hubiera pasado igual con el mismo dato.
      legal_name: FacturapiProvider.normalizeReceptorName(params.razonSocial),
      tax_id: params.rfc,
      tax_system: params.regimenFiscal,
      address: { zip: params.codigoPostal },
      ...(params.email ? { email: params.email } : {}),
    }

    if (params.existingCustomerId) {
      try {
        return await this.sendCustomer('PUT', `/customers/${encodeURIComponent(params.existingCustomerId)}`, payload)
      } catch (err) {
        // El Customer guardado pudo borrarse en Facturapi (o venir de otra organización): se crea uno nuevo; el id se re-persiste.
        if (!(err instanceof ProviderHttpError && err.status === 404)) throw err
      }
    }

    return this.sendCustomer('POST', '/customers', payload)
  }

  /**
   * El SDK descarta status, código y campo, y sin ellos un RFC que no existe se confunde con una caída. Medido en modo de prueba el
   * 3-nov-2026: un dato malo contesta 400 con su `path` (`tax_id_not_found`, `tax_system_not_allowed_for_tax_id`, `invalid_request`).
   * Su documentación dice que varios datos malos vienen en `errors[]`. Un 400 que no señala un dato del receptor no es un veredicto.
   */
  private async sendCustomer(method: 'POST' | 'PUT', ruta: string, payload: unknown): Promise<string> {
    const response = await fetch(`https://www.facturapi.io/v2${ruta}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    })
    const body = await response.json()
    if (response.status === 400) {
      const esDelReceptor = (d: { path?: unknown }) => typeof d?.path === 'string' && FacturapiProvider.mapValidationPath(d.path) !== 'otro'
      const detalles: { path: string; message?: string }[] = Array.isArray(body?.errors) ? body.errors.filter(esDelReceptor) : []
      const conCampo = detalles.length > 0 ? detalles : esDelReceptor(body) ? [body] : []
      if (conCampo.length > 0) {
        throw new CustomerDataRejectedError({
          valid: false,
          errors: conCampo.map(d => ({
            field: FacturapiProvider.mapValidationPath(d.path),
            message: d.message ?? body.message ?? 'El SAT no reconoce este dato',
          })),
        })
      }
    }
    if (!response.ok) {
      throw new ProviderHttpError(
        response.status,
        typeof body?.code === 'string' ? body.code : null,
        body?.message ?? `Facturapi HTTP ${response.status}`,
      )
    }
    if (typeof body?.id !== 'string') throw new Error('Respuesta ilegible de Facturapi')
    return body.id
  }

  async validateCustomerTaxInfo(customerId: string): Promise<SatValidationResult> {
    const res = await this.client.customers.validateTaxInfo(customerId)
    return {
      valid: Boolean(res.is_valid),
      errors: (res.errors ?? []).map(e => ({
        field: FacturapiProvider.mapValidationPath(e.path ?? ''),
        message: e.message,
      })),
    }
  }

  /** El SDK descarta status/code; conservarlos permite distinguir rechazo de incertidumbre. */
  private async postInvoice(payload: unknown): Promise<any> {
    const response = await fetch('https://www.facturapi.io/v2/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    })
    // The SDK discards HTTP status and PAC code; neither may be guessed from message text.
    const inv = await response.json()
    if (!response.ok)
      throw new ProviderHttpError(
        response.status,
        typeof inv.code === 'string' ? inv.code : null,
        inv.message ?? `Facturapi HTTP ${response.status}`,
      )
    if (!inv || typeof inv.id !== 'string' || !['valid', 'pending', 'canceled'].includes(inv.status))
      throw new Error('Respuesta ilegible de Facturapi')
    return inv
  }

  /**
   * El concepto como lo recibe Facturapi. UNO solo para factura, nota y global (antes eran tres copias del mismo mapeo).
   *
   * 🔴 Sin `sku` ni `base` el JSON sale idéntico, llave por llave y en el mismo orden, al de antes de la Tarea 4 de C1:
   * `sku` y `base` sólo se agregan cuando el concepto los trae (probado byte a byte en las tres pruebas del proveedor).
   */
  private itemFacturapi(it: CfdiItemInput) {
    return {
      quantity: it.quantity,
      discount: it.discountDecimal != null ? Number(it.discountDecimal) : toPesos(it.discountCents),
      product: {
        description: it.description,
        product_key: it.satProductKey,
        unit_key: it.satUnitKey,
        // IVA-included (gross) when taxIncluded → facturapi back-computes the base so the stamped Total equals what the
        // customer paid; NET (+IVA on top) otherwise. Con hasta 6 decimales sólo cuando el precio no cae en centavos (B3a/C1).
        price: it.unitPriceDecimal != null ? Number(it.unitPriceDecimal) : toPesos(it.unitPriceCents),
        tax_included: it.taxIncluded === true,
        // ObjetoImp del concepto: sin él facturapi asume 02 (sí objeto) y un exento/no objeto se timbraría mal.
        ...(it.objetoImp ? { taxability: it.objetoImp } : {}),
        // NoIdentificacion (H3: el folio del ticket en la global).
        ...(it.sku ? { sku: it.sku } : {}),
        taxes: it.taxes.map(t => ({
          type: t.type,
          rate: t.rate,
          factor: t.factor,
          withholding: t.withholding,
          // Base en pesos que manda Avoqado (D4); sin ella el PAC la calcula del precio.
          ...(t.base !== undefined ? { base: Number(t.base) } : {}),
        })),
      },
    }
  }

  async createInvoice(params: CreateInvoiceParams): Promise<StampedInvoice> {
    const payload = {
      customer: {
        legal_name: FacturapiProvider.normalizeReceptorName(params.receptor.razonSocial),
        tax_id: params.receptor.rfc,
        tax_system: params.receptor.regimenFiscal,
        address: { zip: params.receptor.codigoPostal },
        email: params.receptor.email,
      },
      use: params.receptor.usoCfdi,
      payment_form: params.formaPago,
      payment_method: params.metodoPago,
      series: params.serie,
      idempotency_key: params.idempotencyKey,
      ...(params.externalId ? { external_id: params.externalId } : {}),
      // `pdf_custom_section` se pinta en el PDF y no entra al XML que se timbra.
      ...(params.ticket ? { pdf_custom_section: `<p><strong>Ticket #${escapeHtml(params.ticket)}</strong></p>` } : {}),
      // CFDI relacionado — mismo campo que usa la nota de crédito (`related_documents`), con
      // relationship '04' (sustitución). Se omite cuando no hay relación: mandarlo vacío lo rechaza.
      ...(params.relation
        ? { related_documents: [{ relationship: params.relation.tipoRelacion, documents: params.relation.relatedUuids }] }
        : {}),
      items: params.items.map(it => this.itemFacturapi(it)),
    }
    try {
      const inv = await this.postInvoice(payload)
      return this.toStamped(inv)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] createInvoice failed: ${message}`)
      throw err
    }
  }

  /**
   * Timbra un recibo de NÓMINA (CFDI 4.0 tipo "N" + complemento Nómina 1.2). El receptor (trabajador)
   * tributa en régimen 605 (Sueldos y salarios). Importes del builder vienen en centavos → pesos.
   */
  async createPayrollReceipt(params: PayrollReceiptParams): Promise<StampedInvoice> {
    const r = params.receptor
    // Antigüedad en semanas (formato ISO 8601 de duración, p.ej. 'P52W').
    let antiguedad = 'P1W'
    if (r.fechaInicioRelLaboral) {
      const weeks = Math.max(
        1,
        Math.floor(
          (new Date(`${params.fechaFinalPago}T00:00:00Z`).getTime() - new Date(`${r.fechaInicioRelLaboral}T00:00:00Z`).getTime()) /
            (7 * 86400000),
        ),
      )
      antiguedad = `P${weeks}W`
    }
    const payload: any = {
      type: 'N', // InvoiceType.NOMINA
      customer: {
        legal_name: r.nombre,
        tax_id: r.rfc,
        tax_system: '605', // receptor de nómina = Sueldos y salarios
        address: { zip: r.codigoPostal },
      },
      complements: [
        {
          type: 'nomina',
          data: {
            tipo_nomina: params.tipoNomina,
            fecha_pago: params.fechaPago,
            fecha_inicial_pago: params.fechaInicialPago,
            fecha_final_pago: params.fechaFinalPago,
            num_dias_pagados: params.numDiasPagados,
            ...(params.registroPatronal ? { emisor: { registro_patronal: params.registroPatronal } } : {}),
            receptor: {
              ...(r.curp ? { curp: r.curp } : {}),
              ...(r.numSeguridadSocial ? { num_seguridad_social: r.numSeguridadSocial } : {}),
              ...(r.fechaInicioRelLaboral ? { fecha_inicio_rel_laboral: r.fechaInicioRelLaboral } : {}),
              antiguedad,
              tipo_contrato: r.tipoContrato,
              tipo_regimen: r.tipoRegimen,
              num_empleado: r.numEmpleado,
              periodicidad_pago: r.periodicidadPago,
              clave_ent_fed: r.claveEntFed,
              ...(r.salarioBaseCotAporCents ? { salario_base_cot_apor: toPesos(r.salarioBaseCotAporCents) } : {}),
              ...(r.salarioDiarioIntegradoCents ? { salario_diario_integrado: toPesos(r.salarioDiarioIntegradoCents) } : {}),
              ...(r.puesto ? { puesto: r.puesto } : {}),
            },
            percepciones: params.percepciones.map(p => ({
              clave: p.clave,
              concepto: p.concepto,
              gravado: toPesos(p.gravadoCents),
              exento: toPesos(p.exentoCents),
            })),
            deducciones: params.deducciones.map(d => ({ clave: d.clave, concepto: d.concepto, importe: toPesos(d.importeCents) })),
            ...(params.otrosPagos.length > 0
              ? {
                  otros_pagos: params.otrosPagos.map(o => ({
                    clave: o.clave,
                    concepto: o.concepto,
                    importe: toPesos(o.importeCents),
                    ...(o.subsidioCausadoCents != null
                      ? { subsidio_al_empleo: { subsidio_causado: toPesos(o.subsidioCausadoCents) } }
                      : {}),
                  })),
                }
              : {}),
          },
        },
      ],
      // `external_id` sirve para buscarlo, pero Facturapi no valida que sea único; la que impide un segundo recibo es `idempotency_key`.
      ...(params.idempotencyKey ? { external_id: params.idempotencyKey, idempotency_key: params.idempotencyKey } : {}),
    }
    try {
      const inv = await this.postInvoice(payload) // conserva el `code` del rechazo; el SDK lo tira
      return this.toStamped(inv)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] createPayrollReceipt failed: ${message}`)
      throw err
    }
  }

  /**
   * Timbra un CFDI 4.0 tipo "P" (Recibo Electrónico de Pago). El comprobante de pago
   * lleva Total 0; el importe pagado vive en el complemento `pago` → related_documents.
   * Importes del builder vienen en centavos → pesos en el boundary del PAC.
   */
  async createPaymentComplement(params: PaymentComplementParams): Promise<StampedInvoice> {
    const payload: any = {
      type: 'P', // CFDI tipo Pago (receptor uso CP01 — facturapi lo fija para type P)
      customer: {
        legal_name: FacturapiProvider.normalizeReceptorName(params.receptor.razonSocial),
        tax_id: params.receptor.rfc,
        tax_system: params.receptor.regimenFiscal,
        address: { zip: params.receptor.codigoPostal },
        email: params.receptor.email,
      },
      series: params.serie,
      complements: [
        {
          type: 'pago',
          data: [
            {
              payment_form: params.paymentForm,
              date: params.paymentDate,
              related_documents: params.relatedDocuments.map(d => ({
                uuid: d.uuid,
                amount: toPesos(d.amountCents),
                installment: d.installment,
                last_balance: toPesos(d.lastBalanceCents),
                taxes: d.taxes.map(t => ({
                  base: toPesos(t.baseCents),
                  rate: t.rate,
                  type: t.type,
                  factor: t.factor,
                  withholding: t.withholding,
                })),
              })),
            },
          ],
        },
      ],
      ...(params.externalId ? { external_id: params.externalId } : {}),
    }
    try {
      const inv = await this.client.invoices.create(payload)
      return this.toStamped(inv)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] createPaymentComplement failed: ${message}`)
      throw err
    }
  }

  /**
   * Timbra un CFDI 4.0 tipo "E" (EGRESO / nota de crédito) relacionado a un CFDI de ingreso.
   *
   * Contrato verificado en la documentación de Facturapi (docs.facturapi.io → Guías → Facturas →
   * Egreso / Relacionados, consultada 2026-08-18):
   *   - `type: "E"`                                   (InvoiceType.EGRESO en enums.d.ts)
   *   - `related_documents: [{ relationship, documents: [uuid, ...] }]`
   *     🔴 `documents` es un ARREGLO de UUIDs, no un string suelto.
   *   - `relationship: "01"`                          (InvoiceRelation.NOTA_DE_CREDITO)
   *   - `use: "G02"`                                  (InvoiceUse.DEVOLUCIONES_DESCUENTOS_BONIFICACIONES)
   *
   * El mapeo de conceptos es idéntico al de `createInvoice` (mismo `tax_included` para que el
   * total del egreso sea exactamente lo que se le devolvió al cliente).
   */
  async createCreditNote(params: CreditNoteParams): Promise<StampedInvoice> {
    const payload: any = {
      type: 'E',
      ...(params.protocoloIva === 1 ? { idempotency_key: params.idempotencyKey } : {}),
      customer: {
        legal_name: FacturapiProvider.normalizeReceptorName(params.receptor.razonSocial),
        tax_id: params.receptor.rfc,
        tax_system: params.receptor.regimenFiscal,
        address: { zip: params.receptor.codigoPostal },
        email: params.receptor.email,
      },
      use: params.receptor.usoCfdi,
      payment_form: params.formaPago,
      payment_method: params.metodoPago,
      ...(params.serie ? { series: params.serie } : {}),
      ...(params.externalId ? { external_id: params.externalId } : {}),
      related_documents: [{ relationship: params.relationship, documents: params.relatedUuids }],
      items: params.items.map(it => this.itemFacturapi(it)),
    }
    try {
      const inv = await this.postInvoice(payload)
      return this.toStamped(inv)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] createCreditNote failed: ${message}`)
      throw err
    }
  }

  /** Envía el CFDI por correo (Facturapi adjunta PDF + XML). Sin email → usa el del cliente registrado. */
  async sendInvoiceByEmail(providerInvoiceId: string, email?: string): Promise<void> {
    try {
      await this.client.invoices.sendByEmail(providerInvoiceId, email ? { email } : undefined)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] sendByEmail failed: ${message}`)
      throw err
    }
  }

  /**
   * Issues a factura global to "Público en General" (RFC XAXX010101000).
   *
   * Verified against facturapi SDK types (invoice.d.ts GlobalInfo, enums.d.ts InvoicingPeriod):
   *   - global.periodicity: InvoicingPeriod = 'day'|'week'|'fortnight'|'month'|'two_months'
   *   - global.months: string — SAT c_Meses code (e.g. '05' = May, '13' = Jan+Feb bimestral)
   *   - global.year: number
   *
   * Protocol 1 forwards its explicit versioned idempotency key. Historical callers
   * omit that optional field and retain their unversioned external identity.
   */
  async createGlobalInvoice(params: GlobalInvoiceParams): Promise<StampedInvoice> {
    const payload = {
      type: 'I',
      customer: {
        legal_name: params.receptor.legal_name,
        tax_id: params.receptor.tax_id,
        tax_system: params.receptor.tax_system,
        address: { zip: params.receptor.address.zip },
      },
      use: params.use,
      payment_form: params.payment_form,
      payment_method: 'PUE', // global invoices are always single-payment (PUE)
      ...(params.serie ? { series: params.serie } : {}),
      ...(params.externalId ? { external_id: params.externalId } : {}),
      ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
      global: {
        periodicity: params.global.periodicity,
        months: params.global.months,
        year: params.global.year,
      },
      items: params.items.map(it => this.itemFacturapi(it)),
    }
    try {
      const inv = await this.postInvoice(payload)
      return this.toStamped(inv)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[facturapi] createGlobalInvoice failed: ${message}`)
      throw err
    }
  }

  async getInvoice(providerInvoiceId: string): Promise<StampedInvoice> {
    const inv = await this.client.invoices.retrieve(providerInvoiceId)
    return this.toStamped(inv)
  }

  /**
   * Looks up a PAC invoice by `external_id` (which we set equal to our `idempotencyKey`).
   *
   * facturapi's GET /v2/invoices accepts `external_id` as a query-param filter and returns
   * matching invoices. The SDK's `list()` forwards all params as query params, so passing
   * `{ external_id: value }` reaches the API as `?external_id=<value>`.
   *
   * Contract:
   *   - Returns the first 'valid' match if any exist.
   *   - Returns the first match (whatever status) when no 'valid' exists but results were returned.
   *   - Returns null when the list is empty (no match observed).
   *   - Does NOT suppress errors: PAC network errors bubble to the caller (→ INCONCLUSIVE, not RESET).
   */
  async findByExternalId(externalId: string): Promise<ProviderInvoiceSummary | null> {
    const res = await this.client.invoices.list({ external_id: externalId, limit: 10 })
    // 🔴 `null` autoriza a quien llama a timbrar otra vez: sólo una lista vacía de verdad dice «no existe». El SDK no valida la respuesta.
    if (!Array.isArray(res?.data)) throw new Error(`Respuesta ilegible de Facturapi al buscar por external_id ${externalId}`)
    const data = res.data
    if (data.length === 0) return null
    // Prefer the first valid document; fall back to the first result (e.g. canceled)
    const valid = data.find((inv: any) => inv.status === 'valid' && inv.uuid)
    return this.toSummary(valid ?? data[0])
  }

  /**
   * Searches invoices at the PAC (read-only) for the reconcile job's orphan-detection path.
   *
   * facturapi's GET /v2/invoices supports a `date` range filter and a `q` free-text search.
   * We narrow server-side by date window (the stuck row's createdAt ± a margin) and `q` (the
   * receptor RFC) so a global search (XAXX010101000) doesn't return every global ever issued.
   * `truncated` lets the caller refuse to treat "no match" as definitive when paginated.
   */
  async searchInvoices(params: SearchInvoicesParams): Promise<InvoiceSearchResult> {
    const query: Record<string, any> = {
      limit: 50,
      'date[gte]': params.since.toISOString(),
      'date[lte]': params.until.toISOString(),
    }
    if (params.q) query.q = params.q

    const res = await this.client.invoices.list(query)
    const data = res?.data ?? []
    const invoices = data.map(inv => this.toSummary(inv))
    const totalResults = res?.total_results ?? invoices.length
    const totalPages = res?.total_pages ?? 1
    const truncated = totalPages > 1 || totalResults > invoices.length
    return { invoices, truncated }
  }

  /**
   * C2 T7, ronda 1 (M1): el XML se baja por `fetch` con tiempo límite y conserva el status HTTP en `ProviderHttpError` (el SDK lo descarta:
   * tiraba un `Error` sin status y no se distinguía «el PAC ya no lo entrega» —404/401/403, permanente— de un PAC caído).
   */
  async downloadXml(providerInvoiceId: string): Promise<Buffer> {
    const response = await fetch(`https://www.facturapi.io/v2/invoices/${encodeURIComponent(providerInvoiceId)}/xml`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      signal: AbortSignal.timeout(TIEMPO_LIMITE_CONSULTA_MS),
    })
    if (!response.ok) {
      const body: any = await response.json().catch(() => null)
      throw new ProviderHttpError(
        response.status,
        typeof body?.code === 'string' ? body.code : null,
        typeof body?.message === 'string' && body.message ? body.message : `Facturapi HTTP ${response.status}`,
      )
    }
    return Buffer.from(await response.arrayBuffer())
  }

  async downloadPdf(providerInvoiceId: string): Promise<Buffer> {
    const stream = await this.client.invoices.downloadPdf(providerInvoiceId)
    return this.binaryDownloadToBuffer(stream)
  }

  /**
   * C2 · Tarea 2: la cancelación y su consulta van por `fetch` con tiempo límite (antes, el SDK sin tiempo límite: un PAC colgado dejaba
   * la petición abierta para siempre). Como `postInvoice`, conserva el status HTTP y el `code` del PAC en `ProviderHttpError`: sin ellos
   * no se distingue «trámite existente» (409 `invoice_cancellation_in_progress`) de un rechazo concluyente ni de «no se sabe».
   * Un cuerpo ilegible (p. ej. un 502 de la puerta de enlace) sale como `ProviderHttpError` sin código: quien llama lo trata EN DUDA.
   */
  private async facturapiJson(method: 'GET' | 'DELETE', path: string): Promise<any> {
    const response = await fetch(`https://www.facturapi.io/v2${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}` },
      // C2 ronda 1 (I2): los MISMOS tiempos límite de los que se deriva ENVIO_TERMINADO_MS.
      signal: AbortSignal.timeout(method === 'GET' ? TIEMPO_LIMITE_CONSULTA_MS : TIEMPO_LIMITE_ENVIO_MS),
    })
    const body: any = await response.json().catch(() => null)
    if (!response.ok)
      throw new ProviderHttpError(
        response.status,
        typeof body?.code === 'string' ? body.code : null,
        typeof body?.message === 'string' && body.message ? body.message : `Facturapi HTTP ${response.status}`,
      )
    if (!body || typeof body.status !== 'string') throw new Error('Respuesta ilegible de Facturapi')
    return body
  }

  async cancelInvoice(params: CancelInvoiceParams): Promise<CancelInvoiceResult> {
    // DELETE /v2/invoices/{id}?motive=..&substitution=.. (docs.facturapi.io «Cancelaciones»). Devuelve la factura completa;
    // cancellation_status es el estado de la SOLICITUD.
    const query = new URLSearchParams({ motive: params.motivo })
    if (params.substituteUuid) query.set('substitution', params.substituteUuid)
    const inv = await this.facturapiJson('DELETE', `/invoices/${encodeURIComponent(params.providerInvoiceId)}?${query.toString()}`)
    // 🔴 Hay que mirar LAS DOS cosas: el estado de la FACTURA y el de la SOLICITUD. Una cancelación
    // inmediata deja `status: 'canceled'` aunque `cancellation_status` siga en `none`; y un `none` con
    // la factura viva significa que NO se canceló nada. Tratar `none` (o un valor desconocido) como
    // cancelado era decir que una factura viva estaba cancelada.
    const status = this.mapCancellationStatus(inv.status as string, inv.cancellation_status as string)
    return {
      status,
      cancelledAt: status === 'canceled' || status === 'accepted' ? new Date() : null,
    }
  }

  /**
   * CONSULTA el estado de una cancelación ya pedida, sin volver a pedirla (GET, idempotente). Cuando el SAT contesta «en
   * trámite» al cancelar, ésta es la única forma de enterarse después de que sí quedó (Testarudo, A-14:
   * cancelada en el SAT y «Timbrada» en Avoqado durante tres días). La fecha sale de lo que registró el
   * PAC; si no la trae, se devuelve `null` en vez de inventar una.
   */
  async getCancellationStatus(providerInvoiceId: string): Promise<CancelInvoiceResult> {
    const inv: any = await this.facturapiJson('GET', `/invoices/${encodeURIComponent(providerInvoiceId)}`)
    const status = this.mapCancellationStatus(inv.status as string, inv.cancellation_status as string)
    const registrada = inv.cancellation?.last_checked ? new Date(inv.cancellation.last_checked) : null
    return {
      status,
      cancelledAt: (status === 'canceled' || status === 'accepted') && registrada && !isNaN(registrada.getTime()) ? registrada : null,
    }
  }

  private mapCancellationStatus(invoiceStatus: string, raw: string): CancelInvoiceResult['status'] {
    if (invoiceStatus === 'canceled') return 'canceled' // la factura YA no está vigente: manda esto
    switch (raw) {
      case 'accepted':
        return 'accepted' // el receptor aceptó ⇒ cancelada
      case 'rejected':
        return 'rejected'
      case 'pending':
      case 'verifying':
        return 'pending' // el SAT espera al receptor; la factura sigue vigente mientras tanto
      case 'expired':
        return 'expired' // la solicitud caducó sin respuesta: hay que volver a pedirla
      case 'none':
      default:
        return 'none' // el PAC no registró cancelación alguna
    }
  }

  private toStamped(inv: Awaited<ReturnType<typeof this.client.invoices.retrieve>>): StampedInvoice {
    return {
      providerInvoiceId: inv.id,
      uuid: inv.uuid ?? null,
      serie: inv.series ?? null,
      folio: inv.folio_number != null ? String(inv.folio_number) : null,
      totalCents: toCents(Number(inv.total ?? 0)),
      stampedAt: inv.stamp?.date ? parseStampDate(inv.stamp.date) : new Date(),
      status: inv.status === 'valid' ? 'valid' : inv.status === 'canceled' ? 'canceled' : 'pending',
    }
  }

  private toSummary(inv: Awaited<ReturnType<typeof this.client.invoices.retrieve>>): ProviderInvoiceSummary {
    return {
      providerInvoiceId: inv.id,
      uuid: inv.uuid ?? null,
      serie: inv.series ?? null,
      folio: inv.folio_number != null ? String(inv.folio_number) : null,
      totalCents: toCents(Number(inv.total ?? 0)),
      status: inv.status === 'valid' ? 'valid' : inv.status === 'canceled' ? 'canceled' : 'pending',
      customerTaxId: inv.customer?.tax_id ?? null,
      isGlobal: inv.global != null,
      stampedAt: inv.stamp?.date ? parseStampDate(inv.stamp.date) : null,
    }
  }

  private async binaryDownloadToBuffer(download: Awaited<ReturnType<typeof this.client.invoices.downloadXml>>): Promise<Buffer> {
    // BinaryDownload = Blob | NodeLikeReadableStream
    if (Buffer.isBuffer(download)) return download
    // Handle Blob (browser or Node 18+)
    if (typeof (download as Blob).arrayBuffer === 'function') {
      const ab = await (download as Blob).arrayBuffer()
      return Buffer.from(ab)
    }
    // Handle Node.js readable stream
    const chunks: Buffer[] = []
    const stream = download as NodeJS.ReadableStream
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    return Buffer.concat(chunks)
  }
}
