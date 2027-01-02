import type { Prisma } from '@prisma/client'
import type { ReglaDelGrupo } from './minimoDelGrupo'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'

/**
 * hz:5fad4f26:D13: al CREAR una venta, el SERVIDOR revisa los límites de cada grupo de extras del producto (como Toast, cuyo Orders API
 * rechaza la orden que no cumple `minSelections`/`maxSelections`). Caso: la CAJERA arma «Verde ×2», el DUEÑO baja el máximo de
 * «Salsas» a 1 y la venta llega con las dos.
 *
 * 🔴 Sólo cuenta como falta lo que la caja no deja armar con el catálogo vigente, para no tumbar ventas que la caja sí permite (medido
 * el 2-dic contra `ProductDetailSheet.kt` de la TPV y `SeleccionDeExtras.kt`/`ProductDetailPanel.kt`/`ModifierGroupSection.kt` de
 * ANDROID):
 * - Máximo del grupo: lo respeta la TPV. ANDROID sólo en el contador de «repetir» (Codex r1 #2) y, desde hz:nube0000:na4a64f4, también
 *   en sus casillas. Cada vez que se repite una opción cuenta como una selección más.
 * - Mínimo: sólo si el grupo es obligatorio (ANDROID no pide el mínimo de un opcional). Un obligatorio con mínimo 0 (datos viejos) no
 *   se exige: la TPV usa `minSelections` tal cual y el panel de ANDROID también.
 * - Tope propio de una opción (`maxQuantity`): sólo con «repetir»; ANDROID lo respeta y la TPV nunca repite.
 * - «Una sola opción» (`allowMultiple` apagado) es máximo 1: la TPV que rechaza (2.23.0+) y el POS la pintan como radio (hz:a66e7173:D18).
 * - NO se rechaza una opción repetida sin «repetir»: sólo cuenta para el máximo (no se sabe si alguna versión vieja la mandaba).
 * - Un grupo apagado no se revisa; un extra de un grupo que el producto no tiene no cuenta para ningún grupo suyo.
 *
 * Sólo RECHAZA la TPV (`/tpv/.../orders/with-items`), que crea la orden ANTES de cobrar y respeta en su pantalla el máximo y el mínimo.
 * La venta de mostrador de `/mobile` (ANDROID, la cola sin red, la máquina de efectivo) nunca se rechaza por esto: ANDROID recibe el
 * efectivo antes de crear la orden y sus versiones viejas no respetan el máximo en las casillas; ahí la venta se registra y se marca en la bitácora
 * (`VENTA_EXTRAS_FUERA_DE_REGLA`).
 */

export interface GrupoDelProducto extends ReglaDelGrupo {
  id: string
  name: string
  active: boolean
}

export interface ExtraElegido {
  id: string
  groupId: string
  maxQuantity: number | null
}

const veces = (n: number) => (n === 1 ? '1' : String(n))

/** Las faltas de UN renglón (un producto con sus extras, repetidos tal como vienen), en español. Vacío = cumple. PURA. */
export function faltasDeLosExtras(grupos: readonly GrupoDelProducto[], elegidos: readonly ExtraElegido[]): string[] {
  const faltas: string[] = []
  for (const g of grupos) {
    if (!g.active) continue
    const delGrupo = elegidos.filter(e => e.groupId === g.id)
    const cuenta = delGrupo.length
    // «Elige una» es una, diga lo que diga el máximo guardado: 0 (menú importado) o el 3 de cuando era «varias».
    const maximo = g.allowMultiple ? g.maxSelections : 1
    if (maximo != null && cuenta > maximo) {
      faltas.push(`«${g.name}» permite elegir máximo ${veces(maximo)} y la venta trae ${cuenta}`)
    }
    if (g.required && g.minSelections > 0 && cuenta < g.minSelections) {
      faltas.push(
        cuenta === 0
          ? `«${g.name}» es obligatorio y la venta no trae ninguna opción (pide mínimo ${g.minSelections})`
          : `«${g.name}» pide elegir mínimo ${g.minSelections} y la venta trae ${cuenta}`,
      )
    }
    if (g.allowMultiple && g.allowRepeat) {
      const porOpcion = new Map<string, { n: number; tope: number | null }>()
      for (const e of delGrupo) {
        const actual = porOpcion.get(e.id)
        porOpcion.set(e.id, { n: (actual?.n ?? 0) + 1, tope: e.maxQuantity })
      }
      for (const { n, tope } of porOpcion.values()) {
        if (tope != null && n > tope)
          faltas.push(`una opción de «${g.name}» se puede repetir máximo ${veces(tope)} veces y la venta trae ${n}`)
      }
    }
  }
  return faltas
}

export interface RenglonParaRevisar {
  productId: string
  productName: string
  modifierIds: readonly string[]
}

/**
 * Lee las ligas producto ↔ grupo de los productos de la venta JUNTO con la regla de cada grupo, en UNA sola consulta (una sola foto de
 * la base): ligas y reglas salen de la misma versión del menú aunque el dueño importe uno a la mitad (Codex r2 #3 y r3 #2). La acota la
 * propia venta (sólo sus productos, sin recortar nada) y el negocio. Devuelve las faltas de todos los renglones, cada una con el nombre
 * del producto. `extras` son las filas de `Modifier` que quien llama ya leyó y validó (id, groupId, maxQuantity).
 */
export async function faltasDeLosExtrasDeLaVenta(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  renglones: readonly RenglonParaRevisar[],
  extras: ReadonlyArray<{ id: string; groupId: string; maxQuantity: number | null }>,
): Promise<string[]> {
  const conProducto = renglones.filter(r => r.productId)
  if (conProducto.length === 0) return []
  const productIds = [...new Set(conProducto.map(r => r.productId))]
  const filas = await db.$queryRaw<Array<GrupoDelProducto & { productId: string }>>`
    SELECT pmg."productId", g.id, g.name, g.active, g.required, g."allowMultiple", g."allowRepeat", g."minSelections", g."maxSelections"
    FROM "ProductModifierGroup" pmg
    JOIN "ModifierGroup" g ON g.id = pmg."groupId"
    WHERE pmg."productId" = ANY(${productIds}::text[]) AND g."venueId" = ${venueId}
    ORDER BY pmg."productId", pmg."displayOrder", g.id`
  const gruposPorProducto = new Map<string, GrupoDelProducto[]>()
  for (const { productId, ...grupo } of Array.isArray(filas) ? filas : []) {
    const lista = gruposPorProducto.get(productId) ?? []
    lista.push({
      ...grupo,
      minSelections: Number(grupo.minSelections),
      maxSelections: grupo.maxSelections == null ? null : Number(grupo.maxSelections),
    })
    gruposPorProducto.set(productId, lista)
  }
  const extraPorId = new Map(extras.map(e => [e.id, e]))
  const faltas: string[] = []
  for (const r of conProducto) {
    const grupos = gruposPorProducto.get(r.productId) ?? []
    if (grupos.length === 0) continue
    const elegidos = r.modifierIds.map(id => extraPorId.get(id)).filter((e): e is ExtraElegido => e != null)
    for (const f of faltasDeLosExtras(grupos, elegidos)) faltas.push(`«${r.productName}»: ${f}`)
  }
  return faltas
}

export const CODIGO_EXTRAS_FUERA_DE_REGLA = 'EXTRAS_FUERA_DE_REGLA'

/**
 * `versionCode` de la primera TPV que ENTIENDE `EXTRAS_FUERA_DE_REGLA` y le dice a la CAJERA qué extra quitar. Desde ella la TPV
 * recibe el 400; las anteriores no se rechazan: su venta se crea y queda marcada en la bitácora, como la del POS.
 *
 * Es la 2.23.0 (hz:a66e7173:D18; su hoja de extras pide las mismas reglas que se revisan aquí). Las 2.14.0 a 2.22.6 (123 a 139) enseñaban
 * el genérico «No se pudo crear la orden. Verifica descuentos, cortesías o totales»: por eso no se les rechaza (founder, 2-dic, «A»).
 * Lo decide la versión de CADA petición: no hace falta que toda la flota se actualice.
 */
export const TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS = 140

/**
 * Deja la venta MARCADA en la bitácora (`VENTA_EXTRAS_FUERA_DE_REGLA`), dentro de la transacción que la crea: no se puede perder ni
 * tumbar la venta. Sin `staffId` a propósito (Codex r2 #2: una llave a una persona borrada revertiría la venta); quién va en `data`.
 */
export async function marcarExtrasFueraDeReglaEnTx(
  tx: Pick<Prisma.TransactionClient, 'activityLog'>,
  venueId: string,
  orderId: string,
  faltas: readonly string[],
  datos: Record<string, unknown>,
): Promise<void> {
  await writeLegacyActivityAuditTx(tx, {
    staffId: null,
    venueId,
    action: 'VENTA_EXTRAS_FUERA_DE_REGLA',
    entity: 'Order',
    entityId: orderId,
    data: { faltas: [...faltas], ...datos },
  })
}

/** El texto del 400 para la caja: qué falla y qué hacer. */
export function mensajeDeExtrasFueraDeRegla(faltas: readonly string[]): string {
  const lista = faltas.slice(0, 3).join('; ') + (faltas.length > 3 ? ` (y ${faltas.length - 3} más)` : '')
  return `Los extras de la venta no cumplen las reglas del menú: ${lista}. Corrige el producto y vuelve a cobrar; si la caja no muestra la regla nueva, actualiza el menú.`
}
