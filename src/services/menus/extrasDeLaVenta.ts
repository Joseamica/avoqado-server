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
 * - Máximo del grupo: lo respeta la TPV. ANDROID sólo en el contador de «repetir»: sus casillas no (Codex r1 #2). Cada vez que se
 *   repite una opción cuenta como una selección más.
 * - Mínimo: sólo si el grupo es obligatorio (ANDROID no pide el mínimo de un opcional). Un obligatorio con mínimo 0 (datos viejos) no
 *   se exige: la TPV usa `minSelections` tal cual y el panel de ANDROID también.
 * - Tope propio de una opción (`maxQuantity`): sólo con «repetir»; ANDROID lo respeta y la TPV nunca repite.
 * - NO se exige «una sola opción» (`allowMultiple`): la TPV trata todo grupo como de varias (el servidor no le manda el tipo).
 * - NO se rechaza una opción repetida sin «repetir»: sólo cuenta para el máximo (no se sabe si alguna versión vieja la mandaba).
 * - Un grupo apagado no se revisa; un extra de un grupo que el producto no tiene no cuenta para ningún grupo suyo.
 *
 * Sólo RECHAZA la TPV (`/tpv/.../orders/with-items`), que crea la orden ANTES de cobrar y respeta en su pantalla el máximo y el mínimo.
 * La venta de mostrador de `/mobile` (ANDROID, la cola sin red, la máquina de efectivo) nunca se rechaza por esto: ANDROID recibe el
 * efectivo antes de crear la orden y sus casillas no respetan el máximo; ahí la venta se registra y se marca en la bitácora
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

/** Página de la lectura de ligas producto ↔ grupo (se recorren TODAS, por páginas: un recorte dejaría grupos sin revisar). */
const PAGINA_DE_LIGAS = 1000

/**
 * Lee los grupos de los productos de la venta (por páginas, en orden fijo y sin recortar) y devuelve las faltas de todos los renglones,
 * cada una con el nombre del producto. `extras` son las filas de `Modifier` que quien llama ya leyó y validó (id, groupId, maxQuantity).
 * Lo acota la propia venta: sólo los productos que trae.
 */
export async function faltasDeLosExtrasDeLaVenta(
  db: Prisma.TransactionClient,
  renglones: readonly RenglonParaRevisar[],
  extras: ReadonlyArray<{ id: string; groupId: string; maxQuantity: number | null }>,
): Promise<string[]> {
  const conProducto = renglones.filter(r => r.productId)
  if (conProducto.length === 0) return []
  const productIds = [...new Set(conProducto.map(r => r.productId))]
  // Las ligas producto ↔ grupo, por páginas y en orden fijo (sin recortar); las REGLAS de los grupos, en UNA sola consulta después: dos
  // páginas no pueden mezclar dos versiones de la regla de un grupo que el dueño cambia a la mitad (Codex r2 #3).
  const ligas: Array<{ id: string; productId: string; groupId: string }> = []
  let cursor: string | undefined
  for (;;) {
    const pagina = await db.productModifierGroup.findMany({
      where: { productId: { in: productIds }, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true, productId: true, groupId: true },
      orderBy: { id: 'asc' },
      take: PAGINA_DE_LIGAS,
    })
    ligas.push(...pagina)
    if (pagina.length < PAGINA_DE_LIGAS) break
    cursor = pagina[pagina.length - 1].id
  }
  const groupIds = [...new Set(ligas.map(l => l.groupId))]
  const grupos = groupIds.length
    ? await db.modifierGroup.findMany({
        where: { id: { in: groupIds } },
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
        take: groupIds.length,
      })
    : []
  const grupoPorId = new Map(grupos.map(g => [g.id, g]))
  const gruposPorProducto = new Map<string, GrupoDelProducto[]>()
  for (const l of ligas) {
    const grupo = grupoPorId.get(l.groupId)
    if (!grupo) continue
    const lista = gruposPorProducto.get(l.productId) ?? []
    lista.push(grupo)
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

/** `versionCode` de la TPV 2.14.0: desde ella, el atajo del mosaico también abre la hoja de extras (avoqado-tpv 73a72480). */
export const TPV_QUE_PIDE_LOS_EXTRAS_EN_EL_MOSAICO = 123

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
