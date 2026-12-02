import type { Prisma } from '@prisma/client'
import type { ReglaDelGrupo } from './minimoDelGrupo'

/**
 * hz:5fad4f26:D13: al CREAR una venta, el SERVIDOR revisa los límites de cada grupo de extras del producto (como Toast, cuyo Orders API
 * rechaza la orden que no cumple `minSelections`/`maxSelections`). Caso: la CAJERA arma «Verde ×2», el DUEÑO baja el máximo de
 * «Salsas» a 1 y la venta llega con las dos.
 *
 * 🔴 Sólo se rechaza lo que NINGUNA caja de hoy deja armar con el catálogo vigente: la más permisiva manda, para no tumbar ventas que
 * la caja sí permite (medido el 2-dic contra `ProductDetailSheet.kt` de la TPV y `SeleccionDeExtras.kt`/`ProductDetailPanel.kt` de
 * ANDROID):
 * - Máximo del grupo: lo respetan las dos. Cada vez que se repite una opción cuenta como una selección más.
 * - Mínimo: sólo si el grupo es obligatorio (ANDROID no pide el mínimo de un opcional). Un obligatorio con mínimo 0 (datos viejos) no
 *   se exige: la TPV usa `minSelections` tal cual y el panel de ANDROID también.
 * - Tope propio de una opción (`maxQuantity`): sólo con «repetir»; ANDROID lo respeta y la TPV nunca repite.
 * - NO se exige «una sola opción» (`allowMultiple`): la TPV trata todo grupo como de varias (el servidor no le manda el tipo).
 * - NO se rechaza una opción repetida sin «repetir»: sólo cuenta para el máximo (no se sabe si alguna versión vieja la mandaba).
 * - Un grupo apagado no se revisa; un extra de un grupo que el producto no tiene no cuenta para ningún grupo suyo.
 *
 * Lo que la caja ya cobró (la cola sin red) NUNCA se rechaza por esto: quien llama lo registra y avisa (ver los llamadores).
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
    if (g.maxSelections != null && cuenta > g.maxSelections) {
      faltas.push(`«${g.name}» permite elegir máximo ${veces(g.maxSelections)} y la venta trae ${cuenta}`)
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

/** Tope de la lectura de ligas producto ↔ grupo: una venta trae decenas de productos con pocos grupos cada uno. */
const TOPE_DE_LIGAS = 5000

/**
 * Lee los grupos de los productos de la venta (una sola consulta, acotada) y devuelve las faltas de todos los renglones, cada una con
 * el nombre del producto. `extras` son las filas de `Modifier` que quien llama ya leyó y validó (id, groupId, maxQuantity).
 */
export async function faltasDeLosExtrasDeLaVenta(
  db: Prisma.TransactionClient,
  renglones: readonly RenglonParaRevisar[],
  extras: ReadonlyArray<{ id: string; groupId: string; maxQuantity: number | null }>,
): Promise<string[]> {
  const conProducto = renglones.filter(r => r.productId)
  if (conProducto.length === 0) return []
  const productIds = [...new Set(conProducto.map(r => r.productId))]
  const ligas = await db.productModifierGroup.findMany({
    where: { productId: { in: productIds } },
    select: {
      productId: true,
      group: {
        select: {
          id: true,
          name: true,
          active: true,
          required: true,
          allowMultiple: true,
          allowRepeat: true,
          minSelections: true,
          maxSelections: true,
        },
      },
    },
    take: TOPE_DE_LIGAS,
  })
  const gruposPorProducto = new Map<string, GrupoDelProducto[]>()
  for (const l of ligas) {
    const lista = gruposPorProducto.get(l.productId) ?? []
    lista.push(l.group)
    gruposPorProducto.set(l.productId, lista)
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

/** El texto del 400 para la caja: qué falla y qué hacer. */
export function mensajeDeExtrasFueraDeRegla(faltas: readonly string[]): string {
  const lista = faltas.slice(0, 3).join('; ') + (faltas.length > 3 ? ` (y ${faltas.length - 3} más)` : '')
  return `Los extras de la venta no cumplen las reglas del menú: ${lista}. Corrige el producto y vuelve a cobrar; si la caja no muestra la regla nueva, actualiza el menú.`
}
