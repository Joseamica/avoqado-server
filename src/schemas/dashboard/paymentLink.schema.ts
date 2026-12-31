import { z } from 'zod'
import { existingId } from '../common/existingId.schema'

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOM FIELD & TIPPING SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

const customFieldSchema = z.object({
  id: z.string().min(1, 'ID del campo es requerido'),
  type: z.enum(['TEXT', 'SELECT'], { invalid_type_error: 'El tipo de campo debe ser TEXT o SELECT' }),
  label: z.string().min(1, 'La etiqueta del campo es requerida').max(100, 'La etiqueta no puede exceder 100 caracteres'),
  required: z.boolean().default(false),
  options: z.array(z.string().min(1, 'Cada opción debe tener al menos un carácter')).optional(),
})

const customFieldsSchema = z.array(customFieldSchema).max(5, 'Máximo 5 campos personalizados').optional().nullable()

const tippingConfigSchema = z
  .object({
    presets: z
      // 0 is intentionally allowed — it lets merchants offer a "No tip"
      // preset alongside 15/20/25 (Square pattern). Negative still rejected.
      .array(
        z
          .number()
          .int('Debe ser un número entero')
          .min(0, 'El porcentaje no puede ser negativo')
          .max(100, 'El porcentaje no puede exceder 100'),
      )
      .min(1, 'Se requiere al menos un porcentaje')
      .max(4, 'Máximo 4 opciones de porcentaje'),
    allowCustom: z.boolean().default(true),
  })
  .optional()
  .nullable()

/** Descuento de una liga: manual (el valor se escribe en la liga) o tomado del catálogo de descuentos del negocio. */
export const paymentLinkDiscountInput = z
  .discriminatedUnion('mode', [
    z.object({
      mode: z.literal('MANUAL'),
      type: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']),
      value: z.number().positive('El descuento debe ser mayor a 0'),
      name: z
        .string()
        .trim()
        .min(1, 'El nombre no puede estar vacío')
        .max(60, 'El nombre no puede exceder 60 caracteres')
        .default('Descuento'),
    }),
    z.object({
      mode: z.literal('CATALOG'),
      discountId: z.string().cuid('ID de descuento inválido'),
    }),
  ])
  .superRefine((d, ctx) => {
    if (d.mode !== 'MANUAL') return
    if (d.type === 'PERCENTAGE' && d.value >= 100) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'El porcentaje debe ser mayor a 0 y menor a 100' })
    }
    if (d.type === 'FIXED_AMOUNT' && Math.round(d.value * 100) / 100 !== d.value) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'El monto admite máximo 2 decimales' })
    }
    // OrderDiscount.value es Decimal(10,4): un fijo mayor desborda al escribir la orden, ya cobrada (Codex r1 P1).
    if (d.type === 'FIXED_AMOUNT' && d.value > 999_999.99) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'El descuento no puede pasar de $999,999.99' })
    }
  })
  .nullable()
  .optional()

// ═══════════════════════════════════════════════════════════════════════════
// VENUE-WIDE SETTINGS — backs PaymentLinkSettings.tsx in the dashboard
// ═══════════════════════════════════════════════════════════════════════════

export const updateVenuePaymentLinkSettingsSchema = z.object({
  notifyOnPaid: z.boolean().optional(),
  customerNotesEnabled: z.boolean().optional(),
  defaultTippingConfig: tippingConfigSchema,
  defaultCustomFields: customFieldsSchema,
  merchantPolicies: z.string().max(10_000, 'Las políticas no pueden exceder 10,000 caracteres').optional().nullable(),
})

export type UpdateVenuePaymentLinkSettingsDto = z.infer<typeof updateVenuePaymentLinkSettingsSchema>

// ═══════════════════════════════════════════════════════════════════════════
// BODY SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * hz:37752219:D8: Mercado Pago y Blumon cobran en pesos aunque la liga diga dólares; con Stripe sí se cobran dólares, pero la venta no guarda
 * moneda y 100 dólares quedarían como $100 en los reportes y la factura. La usan el panel, la API y el asistente.
 */
export const monedaDeLiga = z.enum(['MXN'], {
  errorMap: () => ({ message: 'Por ahora las ligas de pago sólo se cobran en pesos mexicanos (MXN)' }),
})

export const createPaymentLinkBodySchema = z
  .object({
    customerId: z.string().cuid('ID de cliente inválido').nullable().optional(),
    title: z.string().min(1, 'El título es requerido').max(100, 'El título no puede exceder 100 caracteres'),
    description: z.string().max(400, 'La descripción no puede exceder 400 caracteres').optional(),
    imageUrl: z.string().url('URL de imagen inválida').optional(),
    amountType: z.enum(['FIXED', 'OPEN'], {
      required_error: 'El tipo de monto es requerido',
      invalid_type_error: 'El tipo de monto debe ser FIXED u OPEN',
    }),
    amount: z.number().positive('El monto debe ser mayor a 0').optional(),
    currency: monedaDeLiga.default('MXN'),
    isReusable: z.boolean().default(false),
    expiresAt: z.string().datetime('Fecha de expiración inválida').optional(),
    redirectUrl: z.string().url('URL de redirección inválida').optional(),
    purpose: z.enum(['PAYMENT', 'ITEM', 'DONATION']).default('PAYMENT'),
    /** Bundle line items — required for ITEM purpose, ignored otherwise.
     *  Each item may include pre-selected modifiers (size, toppings, etc.).
     *  Service-layer validation enforces required/min/max selection rules. */
    items: z
      .array(
        z.object({
          productId: z.string().min(1, 'ID de producto inválido'),
          quantity: z.number().int().min(1, 'La cantidad debe ser al menos 1').max(999, 'Cantidad demasiado grande'),
          modifiers: z
            .array(
              z.object({
                modifierId: z.string().min(1, 'ID de modificador inválido'),
                quantity: z.number().int().min(1).max(99).optional(),
              }),
            )
            .max(20, 'Máximo 20 modificadores por producto')
            .optional(),
        }),
      )
      .max(20, 'Máximo 20 productos por liga de pago')
      .optional(),
    // Optional channel pinning — when omitted the service auto-picks (Blumon
    // first, then any active merchant). Required to disambiguate when the
    // venue has multiple active ecommerce merchants (e.g. Stripe + Blumon).
    ecommerceMerchantId: z.string().min(1).optional(),
    // Optional commission attribution — array of staff IDs who earn
    // commission for sales via this link. Empty/omitted → no commission.
    // With N IDs → commission split equally across all N staff. See
    // finalizePaymentLinkCheckout + createSplitCommissionForPayment.
    attributedStaffIds: z.array(z.string().min(1)).max(10, 'Máximo 10 personas atribuidas').optional(),
    customFields: customFieldsSchema,
    tippingConfig: tippingConfigSchema,
    discount: paymentLinkDiscountInput,
    /** Liga por prenda: familia de productos (el cliente elige talla al pagar). Las reglas de negocio viven en el servicio. */
    productGroupId: existingId('ID de familia inválido').nullable().optional(),
  })
  .refine(
    data => {
      if (data.productGroupId) return true // por prenda: sin importe fijo
      if (data.amountType === 'FIXED' && (data.amount === undefined || data.amount === null)) {
        return false
      }
      return true
    },
    {
      message: 'El monto es requerido para ligas de pago con monto fijo',
      path: ['amount'],
    },
  )
  .refine(
    data => {
      if (data.productGroupId) return true // por prenda: la familia reemplaza a los productos
      if (data.purpose === 'ITEM' && (!data.items || data.items.length === 0)) {
        return false
      }
      return true
    },
    {
      message: 'Se requiere al menos un producto para ligas de pago de producto',
      path: ['items'],
    },
  )

export const updatePaymentLinkBodySchema = z.object({
  // Sólo AGREGAR a una liga sin cliente (founder, 23-oct); quitarlo no existe.
  customerId: z.string({ invalid_type_error: 'El cliente de una liga no se puede quitar' }).cuid('ID de cliente inválido').optional(),
  title: z.string().min(1, 'El título es requerido').max(100, 'El título no puede exceder 100 caracteres').optional(),
  description: z.string().max(400, 'La descripción no puede exceder 400 caracteres').optional().nullable(),
  imageUrl: z.string().url('URL de imagen inválida').optional().nullable(),
  amountType: z.enum(['FIXED', 'OPEN']).optional(),
  amount: z.number().positive('El monto debe ser mayor a 0').optional().nullable(),
  currency: monedaDeLiga.optional(),
  isReusable: z.boolean().optional(),
  expiresAt: z.string().datetime('Fecha de expiración inválida').optional().nullable(),
  redirectUrl: z.string().url('URL de redirección inválida').optional().nullable(),
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1, 'ID de producto inválido'),
        quantity: z.number().int().min(1, 'La cantidad debe ser al menos 1').max(999, 'Cantidad demasiado grande'),
        modifiers: z
          .array(
            z.object({
              modifierId: z.string().min(1, 'ID de modificador inválido'),
              quantity: z.number().int().min(1).max(99).optional(),
            }),
          )
          .max(20, 'Máximo 20 modificadores por producto')
          .optional(),
      }),
    )
    .max(20, 'Máximo 20 productos por liga de pago')
    .optional()
    .nullable(),
  customFields: customFieldsSchema,
  tippingConfig: tippingConfigSchema,
  discount: paymentLinkDiscountInput,
  /** Sólo para confirmar la familia de una liga por prenda; el servicio rechaza cualquier cambio de clase. */
  productGroupId: existingId('ID de familia inválido').nullable().optional(),
})

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC CHECKOUT SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

export const checkoutBodySchema = z.object({
  pan: z.string().min(13, 'Número de tarjeta inválido').max(19, 'Número de tarjeta inválido'),
  cvv: z.string().min(3, 'CVV inválido').max(4, 'CVV inválido'),
  expMonth: z.string().length(2, 'Mes de expiración inválido'),
  expYear: z.string().length(4, 'Año de expiración inválido'),
  holderName: z.string().min(1, 'El nombre del titular es requerido'),
  customerEmail: z.string().email('Email inválido').optional(),
  customerPhone: z.string().optional(),
  amount: z.number().positive('El monto debe ser mayor a 0').optional(), // Required for OPEN amount links
  quantity: z.number().int().min(1).default(1), // For ITEM payment links
  tipAmount: z.number().min(0, 'La propina no puede ser negativa').optional(),
  customFieldResponses: z.record(z.string(), z.string()).optional(), // { fieldId: value }
  expectedTotal: z.number().positive().optional(), // total que mostró la página; distinto → 409
})

export const chargeBodySchema = z.object({
  sessionId: z.string().min(1, 'El ID de sesión es requerido'),
  threeDSTransactionId: z.string().optional(),
})

// ═══════════════════════════════════════════════════════════════════════════
// BRANDING SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Per-venue branding for the public payment-link checkout. All fields
 * optional — the service merges with sane defaults. `buttonColor` must be
 * a 7-char hex (#RRGGBB) so it can flow safely into inline `style` props
 * on pay.avoqado.io without XSS risk.
 */
/**
 * Whitelist of CSS font-family names admin can pick for payment-link
 * branding. Mirrors the catalog in
 * `avoqado-web-dashboard/.../payment-link-fonts.ts` and the bundled
 * @fontsource packages in avoqado-checkout. Keep all three in sync — the
 * customer checkout app will only have the matching .woff2 files for these
 * exact strings.
 *
 * Validating server-side prevents XSS via `style="font-family: <attacker>"`
 * since the value is interpolated into inline `style` props on the
 * customer-facing page.
 */
export const PAYMENT_LINK_FONT_IDS = [
  // Sans-serif
  'Inter',
  'DM Sans',
  'Poppins',
  'Manrope',
  'Plus Jakarta Sans',
  'Roboto',
  'Open Sans',
  'Lato',
  'Montserrat',
  'Work Sans',
  'Nunito',
  'Outfit',
  'Karla',
  'Mulish',
  'Figtree',
  // Serif
  'Playfair Display',
  'Lora',
  'Merriweather',
  'EB Garamond',
  'Crimson Pro',
  'Source Serif 4',
  'Libre Baskerville',
  'Cormorant Garamond',
  // Display
  'Bebas Neue',
  'Oswald',
  'Anton',
  'Archivo Black',
  'Abril Fatface',
  'Righteous',
  'Staatliches',
  'Alfa Slab One',
  'Fjalla One',
  'Russo One',
  // Handwriting
  'Caveat',
  'Pacifico',
  'Dancing Script',
  'Sacramento',
  // Mono
  'Fira Code',
  'JetBrains Mono',
  'Roboto Mono',
] as const

export const paymentLinkBrandingBodySchema = z.object({
  showLogo: z.boolean().optional(),
  buttonColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'El color debe ser un código HEX de 6 dígitos (ej. #006aff)')
    .optional(),
  buttonShape: z.enum(['rounded', 'square', 'pill']).optional(),
  fontFamily: z.enum(PAYMENT_LINK_FONT_IDS as unknown as [string, ...string[]]).optional(),
  showImage: z.boolean().optional(),
  showTitle: z.boolean().optional(),
  showPrice: z.boolean().optional(),
})

export const updatePaymentLinkBrandingSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El ID de la sucursal es requerido'),
  }),
  body: paymentLinkBrandingBodySchema,
})

export const updatePaymentLinkSettingsSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El ID de la sucursal es requerido'),
  }),
  body: updateVenuePaymentLinkSettingsSchema,
})

// ═══════════════════════════════════════════════════════════════════════════
// COMBINED SCHEMAS (for validateRequest middleware)
// ═══════════════════════════════════════════════════════════════════════════

export const createPaymentLinkSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El ID de la sucursal es requerido'),
  }),
  body: createPaymentLinkBodySchema,
})

export const updatePaymentLinkSchema = z.object({
  params: z.object({
    venueId: z.string().min(1),
    linkId: z.string().min(1),
  }),
  body: updatePaymentLinkBodySchema,
})

export const getPaymentLinkSchema = z.object({
  params: z.object({
    venueId: z.string().min(1),
    linkId: z.string().min(1),
  }),
})

/**
 * Body schema for sharing a payment link with a customer via WhatsApp using
 * the approved `payment_link_share` template. Phone arrives as E.164 with
 * the leading `+` from the dashboard's CountryCodePicker; the WhatsApp
 * service normalizes it further before hitting the Meta Cloud API.
 */
export const sharePaymentLinkWhatsappSchema = z.object({
  params: z.object({
    venueId: z.string().min(1),
    linkId: z.string().min(1),
  }),
  body: z.object({
    phone: z
      .string()
      .min(10, 'Teléfono inválido')
      .max(20, 'Teléfono inválido')
      .regex(/^[+\d\s\-()]+$/, 'Teléfono inválido'),
  }),
})

const PAYMENT_LINK_STATUSES = ['ACTIVE', 'PAUSED', 'EXPIRED', 'ARCHIVED'] as const

export const listPaymentLinksSchema = z.object({
  params: z.object({
    venueId: z.string().min(1),
  }),
  query: z.object({
    status: z.enum(PAYMENT_LINK_STATUSES).optional(),
    /** Varios estados separados por coma (filtro «Estado» del dashboard), p. ej. `ACTIVE,PAUSED`. */
    statuses: z
      .string()
      .transform(s => s.split(',').filter(Boolean))
      .pipe(z.array(z.enum(PAYMENT_LINK_STATUSES)).max(PAYMENT_LINK_STATUSES.length))
      .optional(),
    /** Pestaña del dashboard; «used» = de un solo uso ya cobrada. */
    view: z.enum(['all', 'active', 'used', 'paused', 'expired']).optional(),
    search: z.string().optional(),
    limit: z.string().transform(Number).optional(),
    offset: z.string().transform(Number).optional(),
  }),
})

/** Token aleatorio de la pestaña (liga por prenda): con él la página ve como suya la talla que se le apartó. */
const browserTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'Token de navegador inválido')

export const publicShortCodeSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1, 'Código de liga inválido'),
  }),
  query: z.object({ t: browserTokenSchema.optional() }),
})

export const publicCheckoutSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: checkoutBodySchema,
})

export const publicChargeSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: chargeBodySchema,
})

export const publicSessionSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
    sessionId: z.string().min(1),
  }),
})

/**
 * Body schema for `POST /payment-links/:shortCode/send-receipt-whatsapp`.
 * Used by the customer-facing checkout to send their Stripe-hosted receipt
 * to a phone number via the venue's pre-approved WhatsApp template.
 */
export const publicSendReceiptWhatsappSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: z.object({
    sessionId: z.string().min(1, 'Sesión requerida'),
    phone: z
      .string()
      .min(10, 'Teléfono inválido')
      .max(20, 'Teléfono inválido')
      .regex(/^[+\d\s\-()]+$/, 'Teléfono inválido'),
  }),
})

/**
 * Body schema for `POST /payment-links/:shortCode/send-receipt-email`.
 * Used by the customer-facing checkout to email the Stripe-hosted receipt
 * to a customer-supplied address.
 */
export const publicSendReceiptEmailSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: z.object({
    sessionId: z.string().min(1, 'Sesión requerida'),
    email: z.string().email('Correo inválido'),
  }),
})

/**
 * Body schema for `POST /payment-links/:shortCode/stripe-checkout`.
 *
 * All fields optional — Stripe collects card data itself. Customer email +
 * custom fields are forwarded into Stripe metadata for the receipt + our
 * webhook handler.
 */
export const publicStripeCheckoutSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: z.object({
    amount: z.number().positive().optional(),
    quantity: z.number().int().positive().optional(),
    tipAmount: z.number().nonnegative().optional(),
    customerEmail: z.string().email('Email inválido').optional(),
    customFieldResponses: z.record(z.string()).optional(),
    expectedTotal: z.number().positive().optional(),
  }),
})

/**
 * Body schema for `POST /payment-links/:shortCode/payment-intent` (Stripe
 * Elements / inline flow). Same body as the checkout variant — the Elements
 * flow stays on our domain, no redirect needed.
 */
export const publicStripePaymentIntentSchema = z.object({
  params: z.object({
    shortCode: z.string().min(1),
  }),
  body: z.object({
    amount: z.number().positive().optional(),
    quantity: z.number().int().positive().optional(),
    tipAmount: z.number().nonnegative().optional(),
    customerEmail: z.string().email('Email inválido').optional(),
    customFieldResponses: z.record(z.string()).optional(),
    expectedTotal: z.number().positive().optional(),
    /** Liga por prenda: la talla elegida y el token de la pestaña que la aparta. */
    productId: existingId('Talla inválida').optional(),
    browserToken: browserTokenSchema.optional(),
  }),
})
