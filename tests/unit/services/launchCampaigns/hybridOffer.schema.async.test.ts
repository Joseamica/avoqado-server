/**
 * Codex r5 (Planes libres, bloque A): el SDK del MCP (`preview_hybrid_offer`) y `validateRequest` validan en ASÍNCRONO. Una oferta
 * con otro campo mal da los mismos errores, y en el mismo orden, que el esquema que le toca puesto directo en el campo, como estaba
 * en la base (`hybridOffer.schema.compat.test.ts` prueba que la clásica es la de la base). En asíncrono zod deja los errores de un
 * `refine` después de los otros campos también en la base: por eso se compara contra el esquema directo y no contra el síncrono. Y
 * el JSON Schema que anuncia el MCP para la vista previa no cambia (fijado de f8c1bd895).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import { hybridOfferDefinition, hybridOfferPreviewBody } from '@/services/launchCampaigns/hybridOffer.schema'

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

const OFERTAS: Array<[string, unknown]> = [
  ['PLAN sin planTier', sinTier],
  ['PLAN sin planTier y precio nulo', { ...sinTier, terms: condiciones({ price: null }) }],
  ['YEARLY en FEATURES', { ...funciones, terms: condiciones({ interval: 'YEARLY' }) }],
  ['FEATURES con seatCap sin basicPlan', { ...funciones, seatCap: 3 }],
  ['un plan por su id reservado (Planes libres)', { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO', terms: condiciones() }],
  ['null', null],
  ['PLAN Pro válido', plan],
]
const OTRO_CAMPO_MAL: Array<Record<string, unknown>> = [{ selectedFeatureCodes: 'CFDI' }, { scenario: { planTier: 'GOLD' } }]

const resultado = (schema: z.ZodTypeAny, input: unknown) => {
  const r = schema.safeParse(input)
  return r.success ? { ok: true, data: r.data } : { ok: false, issues: r.error.issues }
}
const resultadoAsync = async (schema: z.ZodTypeAny, input: unknown) => {
  const r = await schema.safeParseAsync(input)
  return r.success ? { ok: true, data: r.data } : { ok: false, issues: r.error.issues }
}
/** Los campos de la vista previa, como los arma `preview_hybrid_offer` (`...hybridOfferPreviewBody.shape`). */
const deLaHerramienta = z.object(hybridOfferPreviewBody.shape)
/** El esquema que `segunLaEntrada` elige para esa oferta (la clásica o la de Planes libres). */
const elegido = (offer: unknown) => (hybridOfferDefinition._def as unknown as { elegir: (v: unknown) => z.ZodTypeAny }).elegir(offer)

describe('Codex r5 · la oferta híbrida da los errores del esquema que le toca, en el mismo orden, también en asíncrono', () => {
  it.each(OFERTAS)('%s, con otro campo mal', async (_caso, offer) => {
    const directo = z.object({ ...hybridOfferPreviewBody.shape, offer: elegido(offer) })
    const cuerpoDirecto = hybridOfferPreviewBody.extend({ offer: elegido(offer) })
    for (const otro of OTRO_CAMPO_MAL) {
      const cuerpo = { offer, ...otro }
      expect(JSON.stringify(await resultadoAsync(deLaHerramienta, cuerpo))).toBe(JSON.stringify(await resultadoAsync(directo, cuerpo)))
      expect(JSON.stringify(resultado(deLaHerramienta, cuerpo))).toBe(JSON.stringify(resultado(directo, cuerpo)))
      const conLlaveDeMas = { ...cuerpo, extra: 1 }
      expect(JSON.stringify(await resultadoAsync(hybridOfferPreviewBody, conLlaveDeMas))).toBe(
        JSON.stringify(await resultadoAsync(cuerpoDirecto, conLlaveDeMas)),
      )
    }
  })

  it('elige la clásica salvo un PLAN con planId o usuarios', () => {
    expect(elegido(sinTier)).toBe(elegido(funciones))
    expect(elegido(null)).toBe(elegido(sinTier))
    expect(elegido({ schemaVersion: 1, kind: 'PLAN', planId: 'X', terms: condiciones() })).not.toBe(elegido(sinTier))
    expect(elegido({ schemaVersion: 1, kind: 'PLAN', usuarios: 3, terms: condiciones() })).not.toBe(elegido(sinTier))
  })

  it('el JSON Schema de la vista previa que anuncia el MCP es el de f8c1bd895, byte a byte', () => {
    const json = toJsonSchemaCompat(deLaHerramienta, { strictUnions: true, pipeStrategy: 'input' })
    const fijado = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/mcp/hybridOfferPreviewBody.shape.jsonSchema.json'), 'utf8'))
    expect(JSON.stringify(json)).toBe(JSON.stringify(fijado))
  })
})
