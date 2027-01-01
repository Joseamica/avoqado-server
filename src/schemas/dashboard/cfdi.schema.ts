/**
 * CFDI Dashboard Schemas
 *
 * Request validation schemas for facturación CFDI 4.0 endpoints.
 * Shape-only — SAT-registry validity is checked at stamp time by the service layer.
 *
 * @see src/services/fiscal/cfdi.service.ts
 * @see docs/plans/2026-06-03-facturacion-phase1-flowB-route.md
 */

import { z } from 'zod'
import { LONGITUD_HUELLA_CONTRATO } from '@/services/fiscal/confirmarContratoDePrecio.service'

// ==========================================
// BODY SCHEMAS (raw, for type inference)
// ==========================================

const issueCfdiBodyShape = z.object({
  rfc: z
    .string({ required_error: 'El RFC es requerido' })
    .trim()
    .regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i, 'El RFC no tiene un formato válido'),
  razonSocial: z.string({ required_error: 'La razón social es requerida' }).trim().min(1, 'La razón social es requerida'),
  regimenFiscal: z.string({ required_error: 'El régimen fiscal es requerido' }).regex(/^\d{3}$/, 'El régimen fiscal no es válido'),
  codigoPostal: z.string({ required_error: 'El código postal es requerido' }).regex(/^\d{5}$/, 'El código postal debe tener 5 dígitos'),
  usoCfdi: z.string({ required_error: 'El uso de CFDI es requerido' }).trim().min(1, 'El uso de CFDI es requerido'),
  email: z.string().email('El correo no es válido').optional(),
})

// ==========================================
// WRAPPED SCHEMAS (for validateRequest middleware)
// validateRequest reads schema.shape.body / .query / .params
// ==========================================

/** Schema passed to validateRequest() for POST /venues/:venueId/orders/:orderId/cfdi */
export const issueCfdiSchema = z.object({
  body: issueCfdiBodyShape,
})

/**
 * Schema passed to validateRequest() for POST /venues/:venueId/orders/:orderId/price-contract/confirm (B3b).
 * La versión y la huella son las que trajo la vista previa del 422 de «Facturar»; el servicio las compara.
 */
export const confirmPriceContractSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El negocio es requerido'),
    orderId: z.string().min(1, 'La venta es requerida'),
  }),
  body: z.object({
    version: z
      .number({ required_error: 'La versión es requerida', invalid_type_error: 'La versión debe ser un número' })
      .int('La versión debe ser un entero')
      .nonnegative('La versión no puede ser negativa'),
    huella: z
      .string({
        required_error: 'La huella de la vista previa es requerida',
        invalid_type_error: 'La huella de la vista previa no es válida',
      })
      .min(1, 'La huella de la vista previa es requerida')
      // La huella es un SHA-256 en hex (`huellaContrato`): ninguna huella del servidor pasa de ese largo.
      // Codex B3b r1 P2 #4: con el folio en texto plano, un folio largo daba una huella que este tope rechazaba.
      .max(LONGITUD_HUELLA_CONTRATO, 'La huella de la vista previa no es válida'),
  }),
})

const CLAVE_COMPROBABLE = z.enum(['04', '28', '31'], {
  errorMap: () => ({ message: 'La forma de pago debe ser 04 (crédito), 28 (débito) o 31 (intermediario de pagos)' }),
})

/** hz:9509ef76:D2: POST /venues/:venueId/orders/:orderId/forma-de-pago-comprobada */
export const formaDePagoComprobadaSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El negocio es requerido'),
    orderId: z.string().min(1, 'La venta es requerida'),
  }),
  body: z.object({
    clave: CLAVE_COMPROBABLE,
    anterior: z.string({ required_error: 'Falta la forma de pago que viste' }).regex(/^\d{2}$/, 'La forma de pago que viste no es válida'),
    nota: z
      .string({ required_error: 'Escribe cómo lo comprobaste' })
      .trim()
      .min(5, 'Escribe cómo lo comprobaste (por ejemplo: «recibo de Rappi del cliente, tarjeta de débito»)')
      .max(300, 'La nota no puede pasar de 300 caracteres'),
  }),
})

// ==========================================
// CANCEL CFDI SCHEMA
// ==========================================

/** Schema passed to validateRequest() for POST /venues/:venueId/cfdi/:cfdiId/cancel */
export const cancelCfdiSchema = z.object({
  body: z
    .object({
      motivo: z
        .enum(['01', '02', '03', '04'], {
          required_error: 'El motivo de cancelación es requerido',
          invalid_type_error: 'El motivo de cancelación no es válido',
        })
        .optional(),
      // Optional — the "motivo 01 requires substituteUuid" cross-field rule lives in the SERVICE (shape-only in Zod per rules)
      substituteUuid: z.string().uuid('El UUID de sustitución no es válido').optional(),
      // C2 · T10 ronda 1 (I-1): «Consultar estado». Nuevo y opcional: con él no se pide nada al SAT, sólo se consulta (sin motivo).
      soloConsultar: z.literal(true, { errorMap: () => ({ message: 'La consulta no es válida' }) }).optional(),
    })
    // Cancelar de verdad (sin `soloConsultar`) sigue exigiendo el motivo, con el mismo texto de siempre.
    .superRefine((b, ctx) => {
      if (!b.soloConsultar && b.motivo === undefined)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['motivo'], message: 'El motivo de cancelación es requerido' })
    }),
})

/** Schema passed to validateRequest() for POST /venues/:venueId/cfdi/:cfdiId/email. Sin correo, va al registrado del receptor. */
export const sendCfdiEmailSchema = z.object({
  body: z.object({
    email: z.string().trim().email('El correo no es válido').optional(),
  }),
})

/**
 * Schema passed to validateRequest() for POST /venues/:venueId/refunds/:refundId/credit-note.
 * C2 (Tarea 9, P10): sin body, la nota sale con su modalidad de siempre. `{ modalidad: 'POR_IMPORTE', huella }` = «acreditar por importe»
 * confirmado por una persona viendo el reparto; la regla «sin huella no» y «sólo sin evidencia» viven en el SERVICIO (shape-only aquí).
 * T10 ronda 1 (M9): `{ huella }` sin modalidad = la emisión de siempre, atada a la vista previa que se vio (`preview.huella`).
 */
export const emitRefundCreditNoteSchema = z.object({
  body: z
    .object({
      modalidad: z.literal('POR_IMPORTE', { errorMap: () => ({ message: 'La modalidad de la nota no es válida' }) }).optional(),
      huella: z.string().min(1, 'La huella del reparto no es válida').optional(),
    })
    .optional(),
})

// ==========================================
// FISCAL CONFIG SCHEMAS
// ==========================================

// ── Emisor upsert ──────────────────────────────────────────────────────────────

const upsertEmisorBodyShape = z.object({
  rfc: z
    .string({ required_error: 'El RFC es requerido' })
    .trim()
    .regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i, 'El RFC no tiene un formato válido'),
  legalName: z.string({ required_error: 'La razón social es requerida' }).trim().min(1, 'La razón social es requerida'),
  regimenFiscal: z
    .string({ required_error: 'El régimen fiscal es requerido' })
    .regex(/^\d{3}$/, 'El régimen fiscal debe ser un código de 3 dígitos'),
  lugarExpedicion: z
    .string({ required_error: 'El lugar de expedición es requerido' })
    .regex(/^\d{5}$/, 'El lugar de expedición debe tener 5 dígitos'),
  serie: z.string().trim().optional(),
  defaultUsoCfdi: z.string().trim().optional(),
  globalPeriodicity: z
    .enum(['DIARIO', 'SEMANAL', 'QUINCENAL', 'MENSUAL', 'BIMESTRAL'], {
      invalid_type_error: 'La periodicidad global no es válida',
    })
    .optional(),
  // Opt-in: permitir facturar ventas en efectivo (QR + global). Default false en el servicio.
  invoiceCashSales: z.boolean().optional(),
  // Opt-in (ajuste del founder, 7-oct): incluir en la factura global las ventas cobradas fuera de la terminal. Default false.
  includeOffTerminalSalesInGlobal: z.boolean({ invalid_type_error: 'Incluir las ventas fuera de la terminal debe ser sí o no' }).optional(),
  // hz:9d7aece9:D3: el interruptor del negocio para la factura global: también lo cobrado con comercios que nadie ha agregado. Default false.
  globalDelNegocio: z.boolean({ invalid_type_error: 'Incluir los comercios que no has agregado debe ser sí o no' }).optional(),
  // hz:eebc2dd4:D2: una factura global por cada forma de pago, en vez de una sola. Default false.
  globalPorFormaDePago: z.boolean({ invalid_type_error: 'Una factura por forma de pago debe ser sí o no' }).optional(),
  // hz:9d7aece9:D2: el interruptor del negocio para el QR del ticket. `autofacturaSinComercio` = su nombre en los paneles anteriores.
  autofacturaDelNegocio: z.boolean({ invalid_type_error: 'Que el cliente se facture solo debe ser sí o no' }).optional(),
  autofacturaSinComercio: z.boolean({ invalid_type_error: 'Que el cliente se facture solo debe ser sí o no' }).optional(),
  // Opt-in: que el efectivo cuente en los libros fiscales (IVA/ISR/pólizas). Default false.
  includeCashInAccounting: z.boolean().optional(),
  // Tasa de ISN (impuesto sobre nómina, estatal), fracción 0-0.10 (0.03 = 3%). Default 0.
  isnRate: z.number().min(0).max(0.1).optional(),
})

/**
 * Schema passed to validateRequest() for:
 *   POST /venues/:venueId/fiscal/emisores
 *   PUT  /venues/:venueId/fiscal/emisores/:emisorId
 */
export const upsertEmisorSchema = z.object({
  body: upsertEmisorBodyShape,
})

// ── Merchant fiscal config upsert ──────────────────────────────────────────────
// XOR (exactly one merchant FK required) is enforced in the SERVICE layer.
// Zod is shape-only per critical-warnings rule.

const upsertMerchantConfigBodyShape = z.object({
  // hz:9d7aece9:D2: la fila que se edita; sin él, es un alta o un panel anterior.
  configId: z.string().min(1, 'La configuración del comercio no es válida').optional(),
  merchantAccountId: z.string().min(1, 'El ID de la cuenta de comercio no puede estar vacío').optional(),
  ecommerceMerchantId: z.string().min(1, 'El ID del comercio e-commerce no puede estar vacío').optional(),
  fiscalEmisorId: z.string({ required_error: 'El emisor fiscal es requerido' }).min(1, 'El emisor fiscal es requerido'),
  facturacionEnabled: z.boolean({ required_error: 'El campo facturacionEnabled es requerido' }),
  // hz:0e700fcf:D1: opcional. Sin él es un ALTA: nace como la tenían las ventas de ese comercio, y si ya estaba agregado no lo pisa.
  autofacturaEnabled: z.boolean().optional(),
  // hz:9d7aece9:D3: opcional. Sin él, un alta nace con lo del negocio.
  includeInGlobal: z.boolean({ invalid_type_error: 'Incluir en global debe ser sí o no' }).optional(),
  // hz:9d7aece9:D3: la casilla del aviso: prende o apaga el del negocio en el mismo guardado.
  globalDelNegocio: z.boolean({ invalid_type_error: 'Incluir los comercios que no has agregado debe ser sí o no' }).optional(),
  // Opt-out: excluir este merchant de los libros fiscales. Default true en el servicio.
  includeInAccounting: z.boolean().optional(),
})

/**
 * Schema passed to validateRequest() for:
 *   PUT /venues/:venueId/fiscal/merchant-config
 */
export const upsertMerchantConfigSchema = z.object({
  body: upsertMerchantConfigBodyShape,
})

// ── Emisor onboarding: CSD upload ─────────────────────────────────────────────

/**
 * Schema passed to validateRequest() for:
 *   POST /venues/:venueId/fiscal/emisores/:emisorId/csd
 *
 * cer/key are base64-encoded files; password is the CSD private-key passphrase.
 * Shape-only — the files are forwarded to facturapi and never persisted by us.
 */
export const uploadCsdSchema = z.object({
  body: z.object({
    cerBase64: z.string({ required_error: 'El archivo .cer en base64 es requerido' }).min(1, 'El archivo .cer no puede estar vacío'),
    keyBase64: z.string({ required_error: 'El archivo .key en base64 es requerido' }).min(1, 'El archivo .key no puede estar vacío'),
    password: z.string({ required_error: 'La contraseña del CSD es requerida' }).min(1, 'La contraseña del CSD no puede estar vacía'),
  }),
})

// ── Flow C: disparo manual de la factura global ───────────────────────────────

/**
 * Schema passed to validateRequest() for:
 *   POST /venues/:venueId/fiscal/emisores/:emisorId/global
 *
 * C1 (Tarea 8, C1-P16 = B): `desde` opcional = el inicio (ISO) de uno de los periodos cerrados RECIENTES que revisa el job; sin él, el
 * último periodo cerrado (como siempre). Un periodo más viejo lo rechaza el servicio («pídelo a soporte»). Sin cuerpo sigue valiendo.
 */
export const triggerGlobalCfdiSchema = z.object({
  body: z
    .object({
      desde: z
        .string({ invalid_type_error: '`desde` debe ser el inicio del periodo en formato ISO (2026-10-09T06:00:00.000Z)' })
        .datetime({ message: '`desde` debe ser el inicio del periodo en formato ISO (2026-10-09T06:00:00.000Z)' })
        .optional(),
    })
    .strict('Sólo se acepta `desde` (el inicio de un periodo reciente).')
    .default({}),
})

export type TriggerGlobalCfdiBody = z.infer<typeof triggerGlobalCfdiSchema.shape.body>

/**
 * C1 (Tarea 11): `POST /venues/:venueId/fiscal/emisores/:emisorId/global/:principalId/complementaria` — la complementaria de una global
 * principal se pide por el id de la principal (ruta); sin cuerpo.
 */
export const emitGlobalComplementariaSchema = z.object({
  params: z
    .object({
      venueId: z.string().min(1),
      emisorId: z.string().min(1),
      principalId: z.string().min(1, 'Falta el id de la factura global principal.'),
    })
    .passthrough(),
  body: z
    .object({})
    .strict('La complementaria se pide por el id de su factura global principal; no lleva datos (su periodo es el de la principal).')
    .default({}),
})

/** hz:eebc2dd4:D1: una página del archivo del mes para el contador. */
export const paraElContadorSchema = z.object({
  query: z.object({
    mes: z
      .string({ required_error: 'Falta el mes', invalid_type_error: 'El mes no es válido' })
      .regex(/^20[2-9]\d-(0[1-9]|1[0-2])$/, 'El mes debe ir como 2026-12'),
    /** El `corte` y el `siguiente` de la página anterior: todas las páginas de una descarga ven lo cobrado hasta el mismo momento. */
    corte: z.string({ invalid_type_error: 'El corte no es válido' }).datetime({ message: 'El corte no es válido' }).optional(),
    cursor: z.string({ invalid_type_error: 'El cursor no es válido' }).min(1, 'El cursor no es válido.').optional(),
  }),
})

/**
 * C1 (Tarea 12): `GET /venues/:venueId/fiscal/emisores/:emisorId/global/excluidas?principalId=&desde=&cursor=&limite=` — las ventas de un
 * periodo que no entraron a la global.
 */
export const listGlobalExcluidasSchema = z.object({
  query: z.object({
    /** Una global que ya existe: su periodo GUARDADO (C1-32), en cualquier estado (C1-41). Si viene, manda sobre `desde`. */
    principalId: z
      .string({ invalid_type_error: 'El id de la factura global no es válido' })
      .min(1, 'Falta el id de la factura global.')
      .optional(),
    /** El inicio (ISO) de un periodo reciente; uno viejo lo rechaza el servicio («pídelo a soporte»). */
    desde: z
      .string({ invalid_type_error: '`desde` debe ser el inicio del periodo en formato ISO (2026-10-09T06:00:00.000Z)' })
      .datetime({ message: '`desde` debe ser el inicio del periodo en formato ISO (2026-10-09T06:00:00.000Z)' })
      .optional(),
    /** El `siguiente` de la página anterior. */
    cursor: z.string({ invalid_type_error: 'El cursor no es válido' }).min(1, 'El cursor no es válido.').optional(),
    limite: z.coerce
      .number({ invalid_type_error: '`limite` debe ser un número entre 1 y 50' })
      .int('`limite` debe ser un número entero entre 1 y 50')
      .min(1, '`limite` debe ser un número entre 1 y 50')
      .max(50, '`limite` debe ser un número entre 1 y 50')
      .optional(),
  }),
})

// ==========================================
// LIST CFDIS SCHEMA (paginated query)
// ==========================================

/**
 * Schema passed to validateRequest() for:
 *   GET /venues/:venueId/cfdi
 *
 * All query params are optional. validateRequest() supports `schema.shape.query`
 * and assigns the parsed (coerced) values back to req.query.
 * Coercions: page/pageSize → number, isGlobal → boolean.
 */
/**
 * Uno o varios valores: `?status=STAMPED`, `?status=STAMPED&status=CANCELLED`, `?status[]=…` (axios) o
 * `?status=STAMPED,CANCELLED`. Siempre sale como arreglo; el servicio convierte uno solo en filtro exacto.
 */
const unoOVariosQuery = <T extends [string, ...string[]]>(valores: T, mensaje: string) =>
  z.preprocess(
    v => (v === undefined || v === '' ? undefined : (Array.isArray(v) ? v : [v]).flatMap(x => String(x).split(',')).filter(Boolean)),
    // Sólo `errorMap`: Zod revienta AL CARGAR el módulo si se combina con `invalid_type_error`.
    z.array(z.enum(valores, { errorMap: () => ({ message: mensaje }) })).optional(),
  )

/**
 * Un día del calendario `AAAA-MM-DD` que exista (2026-02-30 no). Antes era cualquier texto y una fecha
 * inválida tumbaba la lista con 500 (/full-testing, 24-sep-2026). Forma, no regla de negocio.
 */
const diaCalendario = z
  .string()
  .trim()
  .refine(v => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
    const d = new Date(`${v}T12:00:00Z`)
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
  }, 'La fecha debe ser un día real con formato AAAA-MM-DD')

export const listCfdisSchema = z.object({
  query: z.object({
    status: unoOVariosQuery(
      // G7 (C2-pulido, nuevo y opcional): `STAMP_IN_DOUBT` = el timbre EN DUDA; `STAMP_FAILED` ya no lo incluye (es «Con error»).
      [
        'DRAFT',
        'VALIDATING',
        'VALIDATION_FAILED',
        'STAMPING',
        'STAMPED',
        'STAMP_FAILED',
        'STAMP_IN_DOUBT',
        'CANCEL_REQUESTED',
        'CANCELLED',
      ],
      'El estado del CFDI no es válido',
    ),
    flow: unoOVariosQuery(['STAFF_B', 'AUTOFACTURA_A', 'GLOBAL_C'], 'El flujo del CFDI no es válido'),
    isGlobal: z
      .string()
      .transform(v => v === 'true')
      .pipe(z.boolean())
      .optional(),
    receptorRfc: z.string().trim().optional(),
    search: z.string().trim().max(100, 'La búsqueda admite hasta 100 letras').optional(),
    from: diaCalendario.optional(),
    to: diaCalendario.optional(),
    page: z.coerce
      .number({ invalid_type_error: 'La página debe ser un número' })
      .int('La página debe ser un entero')
      .min(1, 'La página mínima es 1')
      .default(1),
    pageSize: z.coerce
      .number({ invalid_type_error: 'El tamaño de página debe ser un número' })
      .int('El tamaño de página debe ser un entero')
      .min(1, 'El tamaño de página mínimo es 1')
      .max(100, 'El tamaño de página máximo es 100')
      .default(20),
  }),
})

export type ListCfdisQuery = z.infer<typeof listCfdisSchema.shape.query>

// ==========================================
// PUBLIC AUTOFACTURA SCHEMA
// ==========================================

/**
 * Schema for POST /api/v1/public/receipt/:accessKey/cfdi
 *
 * Customer self-service autofactura (Flow A). Mirrors issueCfdiBodyShape
 * field names so the same receptor object passes to issueCfdiForOrder.
 * `email` is REQUIRED here — the customer must receive the CFDI.
 */
const autofacturaBodyShape = z.object({
  rfc: z
    .string({ required_error: 'El RFC es requerido' })
    .trim()
    .min(12, 'El RFC debe tener al menos 12 caracteres')
    .max(13, 'El RFC no puede tener más de 13 caracteres')
    .toUpperCase(),
  razonSocial: z.string({ required_error: 'La razón social es requerida' }).trim().min(1, 'La razón social es requerida'),
  regimenFiscal: z
    .string({ required_error: 'El régimen fiscal es requerido' })
    .regex(/^\d{3}$/, 'El régimen fiscal debe ser un código de 3 dígitos'),
  codigoPostal: z.string({ required_error: 'El código postal es requerido' }).regex(/^\d{5}$/, 'El código postal debe tener 5 dígitos'),
  usoCfdi: z.string({ required_error: 'El uso de CFDI es requerido' }).trim().min(1, 'El uso de CFDI es requerido'),
  email: z.string({ required_error: 'El correo es requerido' }).email('Correo inválido'),
})

/** Schema passed to validateRequest() for POST /public/receipt/:accessKey/cfdi */
export const autofacturaSchema = z.object({
  body: autofacturaBodyShape,
})

// ==========================================
// TYPE EXPORTS
// ==========================================

export type IssueCfdiBody = z.infer<typeof issueCfdiSchema.shape.body>
export type CancelCfdiBody = z.infer<typeof cancelCfdiSchema.shape.body>
export type UpsertEmisorBody = z.infer<typeof upsertEmisorSchema.shape.body>
export type UpsertMerchantConfigBody = z.infer<typeof upsertMerchantConfigSchema.shape.body>
export type UploadCsdBody = z.infer<typeof uploadCsdSchema.shape.body>
export type AutofacturaBody = z.infer<typeof autofacturaSchema.shape.body>

// ==========================================
// SAT CATALOG LOOKUP SCHEMA
// ==========================================

/**
 * Schema passed to validateRequest() for:
 *   GET /venues/:venueId/fiscal/sat-catalog?type=product|unit&q=<texto>
 *
 * Uses `query` envelope — validateRequest() writes the parsed values back to req.query.
 * Spanish error messages per critical-warnings rule.
 *
 * `q` is optional: the dashboard picker omits it when the search box is empty
 * (dropdown just opened) and the catalog returns its first page as defaults.
 */
export const satCatalogSchema = z.object({
  query: z.object({
    type: z.enum(['product', 'unit'], {
      errorMap: () => ({ message: 'Tipo inválido (product|unit)' }),
    }),
    q: z.string().trim().min(1, 'La búsqueda no puede estar vacía').optional(),
  }),
})

export type SatCatalogQuery = z.infer<typeof satCatalogSchema.shape.query>
