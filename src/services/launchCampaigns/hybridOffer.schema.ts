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

/** Las condiciones comerciales. El clásico se vende por mes (`MONTHLY`); Planes libres (A5) agrega `YEARLY` sólo para un plan por su id. */
const condiciones = <I extends z.ZodTypeAny>(interval: I) =>
  z
    .object(
      {
        currency: z.literal('MXN', { errorMap }),
        interval,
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

// Una sola instancia: el JSON Schema del MCP la sigue citando con `$ref`, como antes.
const schemaVersion = z.literal(1, { errorMap })

/** Las funciones sueltas y el paquete a elección, iguales en las dos formas salvo sus condiciones. */
const paquetes = <T extends z.ZodTypeAny>(terms: T) =>
  [
    z
      .object(
        {
          schemaVersion,
          terms,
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
          schemaVersion,
          terms,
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
  ] as const

function reglaDelTope(offer: { kind: string; seatCap?: number | null; basicPlan?: true }, ctx: z.RefinementCtx) {
  if (offer.kind === 'FEATURES' && offer.seatCap !== undefined && offer.basicPlan !== true)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['seatCap'], message: 'El tope de usuarios sólo aplica al Plan Básico' })
}

/** La oferta clásica, tal cual era antes de Planes libres: sus errores (ruta, texto y orden) no cambian (Codex r4 #2). */
const terminosClasicos = condiciones(z.literal('MONTHLY', { errorMap }))
const ofertaClasica = z
  .discriminatedUnion(
    'kind',
    [
      z
        .object(
          {
            schemaVersion,
            terms: terminosClasicos,
            kind: z.literal('PLAN', { errorMap }),
            planTier: z.enum(['PRO', 'PREMIUM'], { errorMap }),
          },
          { errorMap },
        )
        .strict('Campo de oferta no admitido'),
      ...paquetes(terminosClasicos),
    ],
    { errorMap },
  )
  .superRefine(reglaDelTope)

const terminos = condiciones(z.enum(['MONTHLY', 'YEARLY'], { errorMap }))
const ofertaConPlanesLibres = z
  .discriminatedUnion(
    'kind',
    [
      z
        .object(
          {
            schemaVersion,
            terms: terminos,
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
      ...paquetes(terminos),
    ],
    { errorMap },
  )
  .superRefine((offer, ctx) => {
    reglaDelTope(offer, ctx)
    if (offer.kind === 'PLAN') {
      if ((offer.planTier === undefined) === (offer.planId === undefined))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['planId'],
          message: 'Un plan se nombra por su tier o por su id, uno de los dos',
        })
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

/** Planes libres (A5): un PLAN que trae la llave `planId` o `usuarios`. */
const esPlanLibre = (v: unknown) =>
  typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'PLAN' && ('planId' in v || 'usuarios' in v)

/**
 * Un PLAN con `planId` o `usuarios` se valida con las reglas de Planes libres; todo lo demás, con la oferta clásica (mismo dato o
 * mismos errores que antes). El `catch` deja que el JSON Schema que anuncia el MCP siga saliendo de la forma completa; la
 * validación la decide el `transform`, que vuelve a leer la entrada.
 */
export const hybridOfferDefinition = ofertaConPlanesLibres
  .catch(({ input }) => input as z.output<typeof ofertaConPlanesLibres>)
  .transform((oferta: unknown, ctx): z.output<typeof ofertaConPlanesLibres> => {
    const r = (esPlanLibre(oferta) ? ofertaConPlanesLibres : ofertaClasica).safeParse(oferta)
    if (r.success) return r.data
    for (const issue of r.error.issues) ctx.addIssue(issue)
    return z.NEVER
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
