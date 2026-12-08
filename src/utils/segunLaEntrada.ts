import { z } from 'zod'

type DefSegunLaEntrada<T extends z.ZodTypeAny> = z.ZodEffectsDef<T> & { elegir: (entrada: unknown) => z.ZodTypeAny }

class SegunLaEntrada<T extends z.ZodTypeAny> extends z.ZodEffects<T> {
  _parse(input: z.ParseInput): z.ParseReturnType<this['_output']> {
    return (this._def as DefSegunLaEntrada<T>).elegir(input.data)._parse(input)
  }
}

/**
 * Un campo con dos formas que valida cada entrada sólo con la que le toca. Anuncia `anunciado` (el MCP lo convierte a JSON Schema
 * como a cualquier `ZodEffects`: su esquema interno) y valida con el esquema que le da `elegir`, sin envolverlo: el dato y los
 * errores (código, ruta, mensaje y orden) son los de ese esquema, también con `safeParseAsync`, que usan el SDK del MCP y
 * `validateRequest`. Un `.catch().transform()` daba los mismos errores en síncrono, pero en asíncrono los ponía después de los de los
 * otros campos (Codex r5). Lo usan `publish_plan_offer` (`src/mcp/tools/planOffer.ts`) y `hybridOfferDefinition`.
 */
export function segunLaEntrada<T extends z.ZodTypeAny>(anunciado: T, elegir: (entrada: unknown) => z.ZodTypeAny): z.ZodEffects<T> {
  const def: DefSegunLaEntrada<T> = {
    schema: anunciado,
    typeName: z.ZodFirstPartyTypeKind.ZodEffects,
    // Nunca corre (`_parse` va directo al esquema elegido): sólo completa la forma de un ZodEffects.
    effect: { type: 'refinement', refinement: () => undefined },
    elegir,
  }
  return new SegunLaEntrada(def)
}
