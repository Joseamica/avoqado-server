import { EntityType, VenueOperationalRole, VenueType } from '@prisma/client' // Importa enums directamente de Prisma
import { z } from 'zod'
import { zTimezone } from '@/utils/sanitizeTimezone'
import { cancellationFields } from '@/services/shared/cancellationReason'

// Schema de Zod para la creación de Venues
export const createVenueSchema = z.object({
  // Este es el schema que usará tu middleware
  body: z.object({
    name: z
      .string({ required_error: 'El nombre de la sucursal es requerido.' })
      .min(2, { message: 'El nombre debe tener al menos 2 caracteres.' })
      .max(100, { message: 'El nombre no puede exceder los 100 caracteres.' }),

    slug: z
      .string()
      .min(2, { message: 'El slug debe tener al menos 2 caracteres.' })
      .max(100, { message: 'El slug no puede exceder los 100 caracteres.' })
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
        message: 'El slug solo puede contener letras minúsculas, números y guiones, y no puede empezar ni terminar con guion.',
      })
      .optional(),

    type: z.nativeEnum(VenueType, { errorMap: () => ({ message: 'Tipo de sucursal inválido.' }) }).default(VenueType.RESTAURANT),

    operationalRole: z
      .nativeEnum(VenueOperationalRole, { errorMap: () => ({ message: 'Rol operativo de sucursal inválido.' }) })
      .optional()
      .default(VenueOperationalRole.STORE),
    salesEnabled: z.boolean({ invalid_type_error: 'salesEnabled debe ser booleano.' }).optional().default(true),

    timezone: zTimezone,
    currency: z.string().min(3).max(3).optional().default('MXN'),

    address: z
      .string()
      .min(5, { message: 'La dirección debe tener al menos 5 caracteres.' })
      .max(200, { message: 'La dirección no puede pasar de 200 caracteres.' })
      .optional()
      .nullable(),

    city: z
      .string()
      .min(2, { message: 'La ciudad debe tener al menos 2 caracteres.' })
      .max(100, { message: 'La ciudad no puede pasar de 100 caracteres.' })
      .optional()
      .nullable(),

    state: z
      .string()
      .min(2, { message: 'El estado/provincia debe tener al menos 2 caracteres.' })
      .max(100, { message: 'El estado no puede pasar de 100 caracteres.' })
      .optional()
      .nullable(),

    country: z.string().min(2).max(2).optional().default('MX'),

    zipCode: z
      .string()
      .min(4, { message: 'El código postal debe tener al menos 4 caracteres.' })
      .max(10, { message: 'El código postal no puede pasar de 10 caracteres.' })
      .optional()
      .nullable(),

    latitude: z.number({ invalid_type_error: 'La latitud debe ser un número.' }).min(-90).max(90).optional().nullable(),

    longitude: z.number({ invalid_type_error: 'La longitud debe ser un número.' }).min(-180).max(180).optional().nullable(),

    phone: z
      .string()
      .min(7, { message: 'El teléfono debe tener al menos 7 dígitos.' })
      .regex(/^[+]?[0-9\s-()]*$/, { message: 'Formato de teléfono inválido.' })
      .optional()
      .nullable(),

    email: z.string().email({ message: 'Formato de email inválido.' }).optional().nullable(),

    website: z.string().url({ message: 'Formato de URL de sitio web inválido.' }).optional().nullable(),
    logo: z.string().url({ message: 'URL de logo inválida.' }).optional().nullable(),
    logoFull: z.string().url({ message: 'URL de logo completo inválida.' }).optional().nullable(),
    heroImageUrl: z.string().url({ message: 'URL de portada inválida.' }).optional().nullable(),
    primaryColor: z
      .string()
      .regex(/^#(?:[0-9a-fA-F]{3}){1,2}$/, { message: 'Color primario debe ser un código hexadecimal válido.' })
      .optional()
      .nullable(),
    secondaryColor: z
      .string()
      .regex(/^#(?:[0-9a-fA-F]{3}){1,2}$/, { message: 'Color secundario debe ser un código hexadecimal válido.' })
      .optional()
      .nullable(),
    operationalSince: z.coerce.date({ invalid_type_error: 'Fecha de inicio de operaciones inválida.' }).optional().nullable(),
  }),
  // Puedes añadir .strict() al final de z.object si quieres que falle si hay campos extra no definidos en el schema
  // ej. body: z.object({ ... }).strict()
})

// Ahora puedes inferir tu tipo DTO desde el schema de Zod para asegurar consistencia
export type CreateVenueDto = z.infer<typeof createVenueSchema.shape.body>

// Otros Schemas
export const updateVenueSchema = createVenueSchema.deepPartial()
export type UpdateVenueDto = z.infer<typeof updateVenueSchema.shape.body>

export const venueIdParamSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal debe ser un CUID válido.' }),
  }),
})

// Schema para ListVenuesQueryDto si quieres validarlo con Zod también
export const listVenuesQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional().default(1),
    limit: z.coerce.number().int().positive().optional().default(10),
    sortBy: z.string().optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    search: z.string().optional(),
  }),
})
export type ListVenuesQueryDto = z.infer<typeof listVenuesQuerySchema.shape.query>

// Schema for converting demo venue to real venue
// Follows Blumonpay requirements for KYC documentation
export const convertDemoVenueSchema = z.object({
  body: z
    .object({
      // Entity type (required) - determines required documents
      entityType: z.nativeEnum(EntityType, {
        errorMap: () => ({ message: 'Tipo de persona es requerido o inválido' }),
      }),

      // Fiscal info - Optional for PERSONA_FISICA, required for PERSONA_MORAL
      // For PERSONA_FISICA: extracted from Constancia de Situación Fiscal during verification
      rfc: z
        .string()
        .min(12, { message: 'RFC debe tener al menos 12 caracteres' })
        .max(13, { message: 'RFC debe tener máximo 13 caracteres' })
        .regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/, { message: 'Formato de RFC inválido' })
        .optional()
        .nullable(),
      legalName: z.string().min(3, { message: 'Razón social debe tener al menos 3 caracteres' }).optional().nullable(),
      fiscalRegime: z.string().min(1, { message: 'Régimen fiscal es requerido' }).optional().nullable(),

      // Documents - Required for ALL entity types (Blumonpay requirements)
      idDocumentUrl: z.string({ required_error: 'Identificación oficial es requerida' }).url({ message: 'URL de identificación inválida' }),
      rfcDocumentUrl: z
        .string({ required_error: 'Constancia de situación fiscal es requerida' })
        .url({ message: 'URL de constancia fiscal inválida' }),
      comprobanteDomicilioUrl: z
        .string({ required_error: 'Comprobante de domicilio es requerido' })
        .url({ message: 'URL de comprobante de domicilio inválida' }),
      caratulaBancariaUrl: z
        .string({ required_error: 'Carátula bancaria es requerida' })
        .url({ message: 'URL de carátula bancaria inválida' }),

      // Documents - PERSONA_MORAL only
      actaDocumentUrl: z.string().url({ message: 'URL de acta constitutiva inválida' }).optional().nullable(),
      poderLegalUrl: z.string().url({ message: 'URL de poder legal inválida' }).optional().nullable(),

      // Legacy field (keeping for backwards compatibility, maps to rfcDocumentUrl)
      taxDocumentUrl: z.string().url().optional().nullable(),

      // Stripe integration fields (optional)
      selectedFeatures: z.array(z.string()).optional(),
      paymentMethodId: z.string().optional(),

      // Planes editables (B2, Task 8): el plan elegido (`{ tier: 'FREE' }` o `{ tier, interval, quoteToken }`). Sin forma aquí a
      // propósito (b2-r3 #8): sin versión del editor no se lee (con `null` o un texto, el cuerpo pasa como hoy); con ella, lo revisa el
      // servicio (`leerPlanDeLaConversion`).
      plan: z.unknown().optional(),
      // Planes libres B5 (E3): la prueba local sin tarjeta de un plan de la oferta v2 (la regla la decide el servicio). Se declaran aquí
      // porque `validateRequest` quita lo que el esquema no conoce.
      planId: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{1,23}$/, { message: 'El plan no es válido.' })
        .optional(),
      ligaToken: z.string().min(1, { message: 'La liga no es válida.' }).max(64, { message: 'La liga no es válida.' }).optional(),
    })
    // Una sola capa de refinamiento: `venueAdministration.schema.ts` lee los campos con `.innerType().shape`.
    .superRefine((data, ctx) => {
      // Acta Constitutiva is required for PERSONA_MORAL
      if (data.entityType === EntityType.PERSONA_MORAL && !data.actaDocumentUrl)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Acta Constitutiva es requerida para Persona Moral',
          path: ['actaDocumentUrl'],
        })
      // C5 (Codex b1b r1 #5): la prueba gratis sin tarjeta y la tarjeta son dos formas de empezar; nunca las dos.
      if (data.planId !== undefined && data.paymentMethodId !== undefined)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Elige una sola forma de empezar: prueba gratis o tarjeta.',
          path: ['paymentMethodId'],
        })
    }),
  // TODO: Re-enable when CSF extraction is implemented
  // RFC, legalName, and fiscalRegime will be extracted from Constancia de Situación Fiscal
  // .refine(
  //   data => {
  //     if (data.entityType === EntityType.PERSONA_MORAL) {
  //       return !!data.rfc && !!data.legalName && !!data.fiscalRegime
  //     }
  //     return true
  //   },
  //   { message: 'RFC, Razón Social y Régimen Fiscal son requeridos para Persona Moral', path: ['rfc'] },
  // ),
})

export type ConvertDemoVenueDto = z.infer<typeof convertDemoVenueSchema.shape.body>

// Schema for adding features to venue
export const addVenueFeaturesSchema = z.object({
  body: z.object({
    featureCodes: z
      .array(z.string())
      .min(1, { message: 'Al menos un feature code es requerido' })
      .max(10, { message: 'Máximo 10 features a la vez' }),
    trialPeriodDays: z.number().int().min(0).max(365).optional().default(2), // Stripe allows up to 730 days
  }),
})

export type AddVenueFeaturesDto = z.infer<typeof addVenueFeaturesSchema.shape.body>

// Schema for updating venue payment method
export const updatePaymentMethodSchema = z.object({
  body: z.object({
    paymentMethodId: z
      .string({ required_error: 'Falta el método de pago' })
      .min(1, { message: 'El método de pago no puede estar vacío' })
      .startsWith('pm_', { message: 'El método de pago de Stripe no es válido' }),
  }),
})

export type UpdatePaymentMethodDto = z.infer<typeof updatePaymentMethodSchema.shape.body>

// Schema for creating Stripe Customer Portal session
export const createBillingPortalSessionSchema = z.object({
  body: z.object({
    returnUrl: z
      .string({ required_error: 'Falta la dirección web de regreso' })
      .url({ message: 'La dirección web de regreso no es válida' }),
    // Planes editables (B2, Task 7): `PONER_TARJETA` abre el portal en el flujo de la tarjeta, sólo con una versión del editor. Sin
    // forma aquí a propósito: sin versión del editor el campo no se lee (con `null` o un texto, el cuerpo pasa como hoy).
    flujo: z.unknown().optional(),
  }),
})

export type CreateBillingPortalSessionDto = z.infer<typeof createBillingPortalSessionSchema.shape.body>

// Schema for base-plan endpoints (GET/POST /venues/:venueId/plan*). Path-param only.
export const planParamsSchema = z.object({
  params: z.object({
    venueId: z.string({ required_error: 'El ID de la sucursal es requerido' }).min(1, { message: 'El ID de la sucursal es requerido' }),
  }),
})

export type PlanParamsDto = z.infer<typeof planParamsSchema.shape.params>

// Planes libres B2-S2 (Codex d3 plan r2 H8): GET …/plan/downgrade-preview. Sin planId, la bajada a Gratis de hoy; con planId, quién se
// queda si compra ese plan (su tope, el de la publicación que cotizaría).
export const downgradePreviewSchema = z.object({
  params: planParamsSchema.shape.params,
  query: z
    .object({
      planId: z
        .string({ invalid_type_error: 'Ese plan no existe.' })
        .trim()
        .min(1, 'Elige un plan.')
        .max(24, 'Ese plan no existe.')
        .optional(),
      intervalo: z.enum(['MONTHLY', 'YEARLY'], { errorMap: () => ({ message: 'Elige mensual o anual.' }) }).optional(),
      // Codex b2-s2 r1 #7: la liga de un plan OCULTO, como en la cotización (`?liga=`: el log de la petición ya la tapa).
      liga: z
        .string({ invalid_type_error: 'La liga del plan no es válida.' })
        .trim()
        .min(1, 'La liga del plan viene vacía.')
        .max(200, 'La liga del plan es demasiado larga.')
        .optional(),
    })
    .refine(q => (!q.intervalo && !q.liga) || q.planId, { message: 'Elige un plan.' }),
})

// Planes libres D5: POST /venues/:venueId/plan/toque-cerrado. Sólo la forma; que la función exista lo dice el servicio.
export const toqueCerradoSchema = z.object({
  params: planParamsSchema.shape.params,
  body: z.object({
    featureCode: z
      .string({ required_error: 'Falta la función.', invalid_type_error: 'La función debe ser texto.' })
      .trim()
      .min(1, 'Falta la función.')
      .max(64, 'El código de la función es demasiado largo.'),
  }),
})

// Plan Básico (Task 9, R7): `BASIC_PLAN` marca «Terminar mi Pro al acabar el periodo»; el servidor sólo lo deja en el último
// periodo con descuento. Ausente = «Cancelar plan» de siempre.
const planEndPurpose = z.enum(['BASIC_PLAN'], { errorMap: () => ({ message: 'El motivo de terminar el plan no es válido.' }) }).optional()

// Schema for POST /venues/:venueId/plan/cancel. The body is optional: dashboards that predate the reason send none.
export const cancelPlanSchema = z.object({
  params: planParamsSchema.shape.params,
  body: z.object({ ...cancellationFields, purpose: planEndPurpose }).default({}),
})

// Schema for creating a Stripe Checkout session for a base plan (Pro o Premium).
export const createPlanCheckoutSessionSchema = z.object({
  params: z.object({
    venueId: z.string({ required_error: 'El ID de la sucursal es requerido' }).min(1, { message: 'El ID de la sucursal es requerido' }),
  }),
  body: z.object({
    interval: z
      .enum(['monthly', 'annual'], { errorMap: () => ({ message: "El intervalo debe ser 'monthly' o 'annual'" }) })
      .default('monthly'),
    tier: z.enum(['PRO', 'PREMIUM'], { errorMap: () => ({ message: "El plan debe ser 'PRO' o 'PREMIUM'" }) }).default('PRO'),
    // D3: la fecha del primer cobro que Facturación mostró en «Quedarme con mi plan». Opcional: los clientes de siempre no la mandan.
    primerCobroAnunciado: z.string().datetime({ message: 'La fecha del primer cobro no es válida' }).optional(),
    // Planes editables (B2, Tasks 7 y 8): el comprobante de «Tu plan» y la aceptación de la demo. Sin forma aquí a propósito: sin
    // versión del editor no se leen (con `null`, un texto o un id que no es cuid, el cuerpo pasa como hoy); con ella, los revisa el
    // servicio.
    quoteToken: z.unknown().optional(),
    acceptanceId: z.unknown().optional(),
  }),
})

export type CreatePlanCheckoutSessionDto = z.infer<typeof createPlanCheckoutSessionSchema.shape.body>

// Schema for applying a cancellation-retention offer (POST /venues/:venueId/plan/retention-offer).
export const applyRetentionOfferSchema = z.object({
  params: z.object({
    venueId: z.string({ required_error: 'El ID de la sucursal es requerido' }).min(1, { message: 'El ID de la sucursal es requerido' }),
  }),
  body: z.object({
    // 'pause' se quitó (founder, 21-dic: ver applyRetentionOffer). Una pestaña vieja todavía lo manda: se le dice, nunca se le da otra cosa.
    offer: z
      .enum(['discount', 'pause'], { errorMap: () => ({ message: "La oferta debe ser 'discount'" }) })
      .refine(offer => offer !== 'pause', {
        message: 'Pausar el plan ya no está disponible. Recarga la página para ver tus opciones.',
        params: { code: 'PAUSE_OFFER_RETIRED' },
      })
      .default('discount'),
  }),
})

export type ApplyRetentionOfferDto = z.infer<typeof applyRetentionOfferSchema.shape.body>

// Schema for scheduling a Pro→Free downgrade with the "choose who stays" selection
// (POST /venues/:venueId/plan/downgrade). The body carries the StaffVenue ids to keep active
// on Free. Empty is allowed (skip — only needed when the venue is over the Free seat cap; the
// service does the cap / ownership / owner-must-stay validation). Messages are user-facing
// Spanish (they surface raw to the dashboard).
export const downgradeToFreeSchema = z.object({
  params: z.object({
    venueId: z.string({ required_error: 'El ID de la sucursal es requerido' }).min(1, { message: 'El ID de la sucursal es requerido' }),
  }),
  body: z.object({
    keepStaffVenueIds: z
      .array(z.string({ invalid_type_error: 'Cada ID de usuario debe ser un texto.' }).min(1, { message: 'ID de usuario inválido.' }), {
        invalid_type_error: 'La lista de usuarios a conservar debe ser un arreglo.',
      })
      .default([]),
    ...cancellationFields,
    purpose: planEndPurpose,
  }),
})

export type DowngradeToFreeDto = z.infer<typeof downgradeToFreeSchema.shape.body>
