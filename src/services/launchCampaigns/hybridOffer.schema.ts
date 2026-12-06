import { z } from 'zod'
import { Decimal } from '@prisma/client/runtime/library'
import { ID_DE_PLAN } from '@/services/billing/planOfferV2'
import { featureCatalogQuery } from './featureCatalog.service'

const errorMap: z.ZodErrorMap = () => ({ message: 'Valor requerido o formato no válido' })
const featureCode = z
  .string({ errorMap })
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Código de función no válido')
const codes = z.array(featureCode, { errorMap }).max(100, 'Se permiten hasta 100 funciones')
/** The price floor of an offer: a «% de descuento» that lands below it blocks the group, never rounds up to it. */
export const MINIMUM_PRICE = 10
// These new preview contracts use pesos, including MCP. No implicit rounding of an authored price.
const price = z
  .number({ errorMap })
  .finite('El precio debe ser finito')
  .min(MINIMUM_PRICE, 'El precio mínimo es $10.00 MXN')
  .max(100_000, 'El precio máximo es $100,000.00 MXN')
  .refine(value => new Decimal(value).decimalPlaces() <= 2, 'El precio admite hasta dos decimales')

const terms = z
  .object(
    {
      currency: z.literal('MXN', { errorMap }),
      // Planes libres (A5): YEARLY sólo para un plan (la regla vive en `hybridOfferDefinition`); lo de hoy sigue siendo MONTHLY.
      interval: z.enum(['MONTHLY', 'YEARLY'], { errorMap }),
      price,
      taxIncluded: z.literal(true, { errorMap }),
      promotionCycles: z
        .number({ errorMap })
        .int('Los ciclos deben ser enteros')
        .min(1, 'Se requiere al menos un ciclo')
        .max(24, 'Máximo 24 ciclos')
        .nullable(),
      renewal: z.discriminatedUnion(
        'kind',
        [
          z.object({ kind: z.literal('SAME_PRICE', { errorMap }) }, { errorMap }).strict('Campo de renovación no admitido'),
          z.object({ kind: z.literal('REPRICE', { errorMap }), price }, { errorMap }).strict('Campo de renovación no admitido'),
          z.object({ kind: z.literal('END', { errorMap }) }, { errorMap }).strict('Campo de renovación no admitido'),
        ],
        { errorMap },
      ),
    },
    { errorMap },
  )
  .strict('Condición comercial no admitida')

const common = { schemaVersion: z.literal(1, { errorMap }), terms }
const offerUnion = z.discriminatedUnion(
  'kind',
  [
    z
      .object(
        {
          ...common,
          kind: z.literal('PLAN', { errorMap }),
          // Clásico (hoy): el plan por su tier. Planes libres (A5): o el plan por su id (`planId`), con su tope de `usuarios`.
          // Opcionales, sin default y DESPUÉS de `planTier`: una definición de hoy sale igual, byte a byte, y conserva su hash.
          planTier: z.enum(['PRO', 'PREMIUM'], { errorMap }).optional(),
          planId: z
            .string({ errorMap })
            .regex(ID_DE_PLAN, 'El id del plan no es válido')
            .refine(id => id !== 'BASICO', 'El id BASICO está reservado')
            .refine(id => id !== 'NONE', 'El id NONE está reservado')
            .optional(),
          usuarios: z
            .number({ errorMap })
            .int('El tope de usuarios debe ser entero')
            .min(1, 'El tope de usuarios mínimo es 1')
            .nullable()
            .optional(),
        },
        { errorMap },
      )
      .strict('Campo de oferta no admitido'),
    z
      .object(
        {
          ...common,
          kind: z.literal('FEATURES', { errorMap }),
          featureCodes: codes.min(1, 'Selecciona al menos una función'),
          // Plan Básico marker; optional with no default so today's definitions keep their hash.
          basicPlan: z.literal(true, { errorMap }).optional(),
          seatCap: z
            .number({ errorMap })
            .int('El tope de usuarios debe ser entero')
            .min(1, 'El tope de usuarios mínimo es 1')
            .max(500, 'El tope de usuarios máximo es 500')
            .nullable()
            .optional(),
        },
        { errorMap },
      )
      .strict('Campo de oferta no admitido'),
    z
      .object(
        {
          ...common,
          kind: z.literal('CHOICE_BUNDLE', { errorMap }),
          eligibleFeatureCodes: codes.min(1, 'Selecciona al menos una función elegible'),
          choiceCount: z
            .number({ errorMap })
            .int('La cantidad debe ser entera')
            .min(1, 'La cantidad mínima es 1')
            .max(100, 'La cantidad máxima es 100'),
        },
        { errorMap },
      )
      .strict('Campo de oferta no admitido'),
  ],
  { errorMap },
)

export const hybridOfferDefinition = offerUnion.superRefine((offer, ctx) => {
  if (offer.kind === 'FEATURES' && offer.seatCap !== undefined && offer.basicPlan !== true)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['seatCap'], message: 'El tope de usuarios sólo aplica al Plan Básico' })
  if (offer.kind === 'PLAN') {
    if ((offer.planTier === undefined) === (offer.planId === undefined))
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planId'], message: 'Un plan se nombra por su tier o por su id, uno de los dos' })
    if (offer.usuarios !== undefined && offer.planId === undefined)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['usuarios'], message: 'El tope de usuarios sólo aplica a un plan por su id' })
  }
  // Por año sólo se vende un plan por su id (lo publica la oferta v2). Lo de hoy (paquetes, elecciones y el plan por su tier, que
  // también arma el editor de campañas) se cobra por mes: sus promociones, créditos y renovaciones sólo conocen el mes.
  if (offer.terms.interval !== 'MONTHLY' && !(offer.kind === 'PLAN' && offer.planId !== undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['terms', 'interval'], message: 'Sólo un plan por su id se vende por año' })
  // Planes libres (A6): las fases de un horario (`hybridSchedule.ts`) son por mes; un plan por año se vende siempre al mismo precio.
  if (offer.terms.interval === 'YEARLY' && (offer.terms.promotionCycles !== null || offer.terms.renewal.kind !== 'SAME_PRICE'))
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['terms'],
      message: 'Un plan por año se vende al mismo precio, sin ciclos de promoción',
    })
})

/** Superadmin simulation only. A customer's entitlements must never be accepted from this body at purchase time. */
export const hybridOfferPreviewBody = z
  .object(
    {
      offer: hybridOfferDefinition,
      selectedFeatureCodes: codes.default([]),
      scenario: z
        .object(
          {
            planTier: z.enum(['FREE', 'PRO', 'PREMIUM'], { errorMap }).default('FREE'),
            grantedFeatureCodes: codes.default([]),
          },
          { errorMap },
        )
        .strict('Campo de escenario no admitido')
        .default({}),
      catalog: featureCatalogQuery.default({}),
      expectedDefinitionHash: z
        .string({ errorMap })
        .regex(/^[a-f0-9]{64}$/, 'Versión de definición no válida')
        .optional(),
    },
    { errorMap },
  )
  .strict('Campo de vista previa no admitido')

export type HybridOfferDefinition = z.infer<typeof hybridOfferDefinition>
