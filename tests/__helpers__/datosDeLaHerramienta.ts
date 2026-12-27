/**
 * hz:39ee10e9:D9 · Cómo se llama cada dato que se le puede pedir a una herramienta. Una sola regla para los dos que la usan: la guardia (todos
 * los que acepta su esquema) y el comprobador (los que trae un pedido), para que un caso bien escrito valga igual en los dos.
 *
 * `x` · `x=opción` (lista de opciones, sí/no o valor fijo) · `x.dato` (objeto) · `x[]` (lista) · `x{}` (mapa) · `x.*` (acepta lo que sea) ·
 * `x=null` (quitarlo, cuando no es un dato suelto).
 */
import { z } from 'zod'
import { merchantRoutingConditionsSchema } from '../../src/schemas/dashboard/merchantRouting.schema'
import { serviceCourseCatalogSchema } from '../../src/services/service-courses/serviceCourseContract'
import { layoutBlocksSchema } from '../../src/services/shared/receiptLayout/schema'
import type { CatalogPublicationFieldDecisionInput, CatalogPublicationPreviewTargetInput } from '../../src/types/master-catalog'

type TodosLosDe<T> = Record<T extends unknown ? keyof T : never, z.ZodTypeAny>
/**
 * Lo que una herramienta anuncia abierto (`z.unknown()`), con la forma que revisa su servicio: así un dato nuevo de adentro sí se ve, igual en
 * la guardia que en el caso. Sin forma queda uno: la foto que `review_pending_courtesy` regresa tal cual la recibió.
 */
const FORMA_REAL: Record<string, z.ZodRawShape> = {
  configure_receipt_layout: { blocks: layoutBlocksSchema },
  configure_service_courses: { courses: serviceCourseCatalogSchema.nullable() },
  // Su servicio la revisa a mano: `TodosLosDe` no compila si a esos tipos les nace un dato y aquí falta.
  preview_catalog_publication: {
    targets: z.array(
      z.object({
        catalogItemId: z.string(),
        venueId: z.string(),
        productId: z.string(),
        sourceLineId: z.string().optional(),
        decisions: z
          .array(
            z.object({
              field: z.string(),
              decision: z.enum(['PUBLISH_CORPORATE', 'APPROVE_LOCAL_OVERRIDE', 'UNDECIDED']),
              overrideId: z.string().optional(),
            } satisfies TodosLosDe<CatalogPublicationFieldDecisionInput>),
          )
          .optional(),
      } satisfies TodosLosDe<CatalogPublicationPreviewTargetInput>),
    ),
  },
  set_merchant_routing_rule: { conditions: merchantRoutingConditionsSchema },
}
export const conFormaReal = (herramienta: string, esquema: z.ZodRawShape): z.ZodRawShape => ({ ...esquema, ...FORMA_REAL[herramienta] })

/** Con qué se confirma: no es algo que se guarde ni que se enseñe. */
export const CONFIRMAR = ['confirm', 'confirmationToken', 'previewToken', 'previewDigest']
const SUELTOS = [z.ZodString, z.ZodNumber, z.ZodBigInt, z.ZodDate, z.ZodNull, z.ZodUndefined, z.ZodVoid, z.ZodNever, z.ZodNaN]

const opcion = (camino: string, opciones: unknown[], pedido?: { valor: unknown }) =>
  (pedido ? [pedido.valor] : opciones).map(o => `${camino}=${o}`)

/** Con `pedido`, sólo los datos que trae; sin él, todos los que se pueden pedir. */
function nombrar(t: z.ZodTypeAny, camino: string, pedido?: { valor: unknown }): string[] {
  if (pedido?.valor === undefined && pedido) return []
  const d = t._def
  if (t instanceof z.ZodNullable && (!pedido || pedido.valor === null)) {
    const lleno = nombrar(d.innerType, camino)
    const vacio = lleno.includes(camino) ? camino : `${camino}=null`
    return pedido ? [vacio] : [...new Set([...lleno, vacio])]
  }
  const envuelto = d.innerType ?? d.schema ?? (t instanceof z.ZodPipeline ? d.in : t instanceof z.ZodBranded ? d.type : undefined)
  if (envuelto) return nombrar(envuelto, camino, pedido)
  if (t instanceof z.ZodBoolean) return opcion(camino, [true, false], pedido)
  if (t instanceof z.ZodEnum) return opcion(camino, t.options, pedido)
  if (t instanceof z.ZodNativeEnum) return opcion(camino, Object.values(t.enum), pedido)
  if (t instanceof z.ZodLiteral) return opcion(camino, [t.value], pedido)
  if (pedido?.valor === null || SUELTOS.some(S => t instanceof S)) return [camino]
  const adentro = (tipo: z.ZodTypeAny, marca: string, valores?: unknown[]) => {
    const nombres = valores ? valores.flatMap(valor => nombrar(tipo, `${camino}${marca}`, { valor })) : nombrar(tipo, `${camino}${marca}`)
    // De valores sueltos (una lista de ids, un mapa id → número) es UN dato.
    return nombres.map(n => (n === `${camino}${marca}` ? camino : n))
  }
  if (t instanceof z.ZodArray) return adentro(t.element, '[]', pedido && (pedido.valor as unknown[]))
  if (t instanceof z.ZodRecord) return adentro(d.valueType, '{}', pedido && Object.values(pedido.valor as object))
  if (t instanceof z.ZodObject) {
    const abierto = d.unknownKeys === 'passthrough' || !(d.catchall instanceof z.ZodNever)
    const deMas = pedido ? Object.keys(pedido.valor as object).filter(k => !(k in t.shape)) : ['*']
    return [
      ...Object.entries(t.shape as z.ZodRawShape).flatMap(([k, tipo]) =>
        nombrar(tipo, `${camino}.${k}`, pedido && { valor: (pedido.valor as any)[k] }),
      ),
      ...(abierto ? deMas.map(k => `${camino}.${k}`) : []),
    ]
  }
  if (t instanceof z.ZodUnion || t instanceof z.ZodDiscriminatedUnion) {
    const ramas = [...t.options.values()] as z.ZodTypeAny[]
    return (pedido ? ramas.filter(r => r.safeParse(pedido.valor).success).slice(0, 1) : ramas).flatMap(r => nombrar(r, camino, pedido))
  }
  if (t instanceof z.ZodIntersection) return [d.left, d.right].flatMap(lado => nombrar(lado, camino, pedido))
  if (t instanceof z.ZodUnknown || t instanceof z.ZodAny) return [`${camino}.*`]
  // Mejor detenerse que dejar pasar callado un dato que nadie probó.
  throw new Error(`«${camino}»: no sé leer ${d.typeName}; enséñale a datosDeLaHerramienta.ts cómo se llama lo de adentro.`)
}

const deTodos = (esquema: z.ZodRawShape, pedir?: Record<string, unknown>) => [
  ...new Set(
    Object.entries(esquema)
      .filter(([dato]) => !CONFIRMAR.includes(dato))
      .flatMap(([dato, t]) => nombrar(t, dato, pedir && { valor: pedir[dato] })),
  ),
]
export const datosDelEsquema = (esquema: z.ZodRawShape) => deTodos(esquema)
export const datosDelPedido = (esquema: z.ZodRawShape, pedir: Record<string, unknown>) => deTodos(esquema, pedir)
