/**
 * Codex r4 #2 (Planes libres, bloque A): un borrador clásico se valida como antes de Planes libres. La vista previa y la campaña
 * responden `ruta: mensaje` unidos, así que importan la ruta, el texto y el orden de cada error. Prueba diferencial: el esquema de
 * la base (copiado tal cual) contra el de hoy, sobre borradores clásicos válidos e inválidos. Sólo un PLAN con la llave `planId` o
 * `usuarios` usa las reglas nuevas.
 */
import { z } from 'zod'
import { Decimal } from '@prisma/client/runtime/library'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import { featureCatalogQuery } from '@/services/launchCampaigns/featureCatalog.service'
import { hybridOfferDefinition, hybridOfferPreviewBody } from '@/services/launchCampaigns/hybridOffer.schema'

// ---- El esquema de la base, copiado tal cual (sólo la definición y la vista previa) ----
const errorMap: z.ZodErrorMap = () => ({ message: 'Valor requerido o formato no válido' })
const featureCode = z
  .string({ errorMap })
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Código de función no válido')
const codes = z.array(featureCode, { errorMap }).max(100, 'Se permiten hasta 100 funciones')
const price = z
  .number({ errorMap })
  .finite('El precio debe ser finito')
  .min(10, 'El precio mínimo es $10.00 MXN')
  .max(100_000, 'El precio máximo es $100,000.00 MXN')
  .refine(value => new Decimal(value).decimalPlaces() <= 2, 'El precio admite hasta dos decimales')
const terms = z
  .object(
    {
      currency: z.literal('MXN', { errorMap }),
      interval: z.literal('MONTHLY', { errorMap }),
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
      .object({ ...common, kind: z.literal('PLAN', { errorMap }), planTier: z.enum(['PRO', 'PREMIUM'], { errorMap }) }, { errorMap })
      .strict('Campo de oferta no admitido'),
    z
      .object(
        {
          ...common,
          kind: z.literal('FEATURES', { errorMap }),
          featureCodes: codes.min(1, 'Selecciona al menos una función'),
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
const definicionDeLaBase = offerUnion.superRefine((offer, ctx) => {
  if (offer.kind === 'FEATURES' && offer.seatCap !== undefined && offer.basicPlan !== true)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['seatCap'], message: 'El tope de usuarios sólo aplica al Plan Básico' })
})
const vistaPreviaDeLaBase = z
  .object(
    {
      offer: definicionDeLaBase,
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
// ---- fin de la copia ----

const resultado = (schema: z.ZodTypeAny, input: unknown) => {
  const r = schema.safeParse(input)
  return r.success ? { ok: true, data: r.data } : { ok: false, issues: r.error.issues }
}
/** Lo que responde la vista previa (`hybridOffer.service.ts`): `ruta: mensaje` unidos con `. `. */
const comoLaVistaPrevia = (schema: z.ZodTypeAny, input: unknown) => {
  const r = schema.safeParse(input)
  return r.success ? 'ok' : r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('. ')
}

const condiciones = (o: Record<string, unknown> = {}) => ({
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 499,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
  ...o,
})
const plan = { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms: condiciones() }
const sinTier = { schemaVersion: 1, kind: 'PLAN', terms: condiciones() }
const funciones = { schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms: condiciones() }
const eleccion = {
  schemaVersion: 1,
  kind: 'CHOICE_BUNDLE',
  eligibleFeatureCodes: ['CFDI', 'CHATBOT'],
  choiceCount: 1,
  terms: condiciones(),
}
const anual = condiciones({ interval: 'YEARLY' })

const CLASICOS: Array<[string, unknown]> = [
  ['PLAN sin planTier', sinTier],
  ['PLAN sin planTier y precio nulo', { ...sinTier, terms: condiciones({ price: null }) }],
  ['PLAN sin planTier y por año', { ...sinTier, terms: anual }],
  ['planTier inválido', { ...plan, planTier: 'GOLD' }],
  ['planTier FREE', { ...plan, planTier: 'FREE' }],
  ['planTier inválido y precio nulo', { ...plan, planTier: 'GOLD', terms: condiciones({ price: null }) }],
  ['llave desconocida en un PLAN', { ...plan, extra: 1 }],
  ['llave desconocida en FEATURES', { ...funciones, extra: 1 }],
  ['llave desconocida en las condiciones', { ...plan, terms: condiciones({ extra: 1 }) }],
  ['YEARLY en un PLAN por tier', { ...plan, terms: anual }],
  ['YEARLY en FEATURES', { ...funciones, terms: anual }],
  ['YEARLY en CHOICE_BUNDLE', { ...eleccion, terms: anual }],
  ['YEARLY con ciclos en FEATURES', { ...funciones, terms: condiciones({ interval: 'YEARLY', promotionCycles: 2 }) }],
  ['YEARLY y precio nulo en un PLAN por tier', { ...plan, terms: condiciones({ interval: 'YEARLY', price: null }) }],
  ['interval inválido', { ...plan, terms: condiciones({ interval: 'WEEKLY' }) }],
  ['interval nulo en FEATURES', { ...funciones, terms: condiciones({ interval: null }) }],
  ['FEATURES con seatCap sin basicPlan', { ...funciones, seatCap: 3 }],
  ['FEATURES con seatCap sin basicPlan y precio nulo', { ...funciones, seatCap: 3, terms: condiciones({ price: null }) }],
  ['precio con tres decimales', { ...plan, terms: condiciones({ price: 499.999 }) }],
  ['renovación desconocida', { ...plan, terms: condiciones({ renewal: { kind: 'OTRA' } }) }],
  ['kind desconocido', { ...plan, kind: 'OTRO' }],
  ['sin kind', { schemaVersion: 1, planTier: 'PRO', terms: condiciones() }],
  ['schemaVersion 2', { ...plan, schemaVersion: 2 }],
  ['null', null],
  ['un texto', 'PLAN'],
  ['un arreglo', [plan]],
  ['undefined', undefined],
  ['PLAN Pro válido', plan],
  ['PLAN Premium válido', { ...plan, planTier: 'PREMIUM' }],
  ['PLAN con promoción y renovación', { ...plan, terms: condiciones({ promotionCycles: 3, renewal: { kind: 'REPRICE', price: 599 } }) }],
  ['FEATURES válido (con espacios en el código)', { ...funciones, featureCodes: [' CFDI '] }],
  ['Plan Básico válido', { ...funciones, basicPlan: true, seatCap: 3 }],
  ['Plan Básico sin tope', { ...funciones, basicPlan: true, seatCap: null }],
  ['CHOICE_BUNDLE válido', eleccion],
]

describe('Codex r4 #2 · un borrador clásico da el mismo resultado que en la base', () => {
  it.each(CLASICOS)('%s: mismo dato o mismos errores (ruta, mensaje y orden)', (_caso, borrador) => {
    expect(resultado(hybridOfferDefinition, borrador)).toEqual(resultado(definicionDeLaBase, borrador))
  })

  // `definitionHash` (hybridOffer.service.ts) hace JSON.stringify de la oferta validada: el orden de las llaves también cuenta.
  it.each(CLASICOS)('%s: mismo JSON, llave por llave y en el mismo orden', (_caso, borrador) => {
    expect(JSON.stringify(resultado(hybridOfferDefinition, borrador))).toBe(JSON.stringify(resultado(definicionDeLaBase, borrador)))
  })

  it.each(CLASICOS)('%s: la vista previa responde el mismo texto', (_caso, borrador) => {
    expect(comoLaVistaPrevia(hybridOfferPreviewBody, { offer: borrador })).toBe(comoLaVistaPrevia(vistaPreviaDeLaBase, { offer: borrador }))
    expect(resultado(hybridOfferPreviewBody, { offer: borrador, extra: 1 })).toEqual(
      resultado(vistaPreviaDeLaBase, { offer: borrador, extra: 1 }),
    )
  })

  it('el caso de la auditoría: PLAN sin planTier señala planTier, también con el precio nulo', () => {
    expect(comoLaVistaPrevia(hybridOfferPreviewBody, { offer: sinTier })).toBe('offer.planTier: Valor requerido o formato no válido')
    expect(comoLaVistaPrevia(hybridOfferPreviewBody, { offer: { ...sinTier, terms: condiciones({ price: null }) } })).toBe(
      'offer.terms.price: Valor requerido o formato no válido. offer.planTier: Valor requerido o formato no válido',
    )
  })
})

describe('Planes libres: un PLAN con la llave planId o usuarios sigue con sus reglas', () => {
  it('un plan por su id, mensual y anual, pasa', () => {
    expect(
      hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms: condiciones() }),
    ).toEqual({
      success: true,
      data: { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms: condiciones() },
    })
    expect(hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', planId: 'PRO', terms: anual }).success).toBe(true)
  })

  it.each([
    ['planTier y planId a la vez', { planTier: 'PRO', planId: 'PRO' }, 'planId: Un plan se nombra por su tier o por su id, uno de los dos'],
    ['usuarios con planTier', { planTier: 'PRO', usuarios: 3 }, 'usuarios: El tope de usuarios sólo aplica a un plan por su id'],
    ['el id reservado BASICO', { planId: 'BASICO' }, 'planId: El id BASICO está reservado'],
    ['el id reservado NONE', { planId: 'NONE' }, 'planId: El id NONE está reservado'],
  ])('rechaza %s con su mensaje de hoy', (_caso, campos, mensaje) => {
    expect(comoLaVistaPrevia(hybridOfferDefinition, { schemaVersion: 1, kind: 'PLAN', ...campos, terms: condiciones() })).toBe(mensaje)
  })

  it('un plan por año con ciclos de promoción se rechaza como hoy', () => {
    const r = comoLaVistaPrevia(hybridOfferDefinition, {
      schemaVersion: 1,
      kind: 'PLAN',
      planId: 'BASICO_2',
      terms: condiciones({ interval: 'YEARLY', promotionCycles: 2, renewal: { kind: 'REPRICE', price: 599 } }),
    })
    expect(r).toBe('terms: Un plan por año se vende al mismo precio, sin ciclos de promoción')
  })

  it('el MCP sigue anunciando la forma completa de la oferta (con planId y usuarios), no un campo libre', () => {
    const json = toJsonSchemaCompat(z.object(hybridOfferPreviewBody.shape), { strictUnions: true, pipeStrategy: 'input' }) as {
      properties: { offer: { anyOf: Array<{ properties: Record<string, unknown> }> } }
      required: string[]
    }
    expect(json.required).toContain('offer')
    expect(json.properties.offer.anyOf.map(o => Object.keys(o.properties))).toEqual([
      ['schemaVersion', 'terms', 'kind', 'planTier', 'planId', 'usuarios'],
      ['schemaVersion', 'terms', 'kind', 'featureCodes', 'basicPlan', 'seatCap'],
      ['schemaVersion', 'terms', 'kind', 'eligibleFeatureCodes', 'choiceCount'],
    ])
  })
})
