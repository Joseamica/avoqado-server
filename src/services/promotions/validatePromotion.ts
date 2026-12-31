export interface PromotionDraftOption {
  productId: string
  /** Cómo se llama en el menú, para el motivo del rechazo. Sin él (no existe o es de otra sucursal) se dice su clave. */
  productName?: string
  /** venueId del producto — se compara contra el de la promoción. */
  productVenueId: string
  productActive: boolean
  quantity: number
  chargedQuantity: number
  priceDeltaCents: number
}

export interface PromotionDraftGroup {
  name: string
  minSelect: number
  maxSelect: number
  options: PromotionDraftOption[]
}

export interface PromotionDraft {
  venueId: string
  type: 'BUNDLE' | 'COMBO' | 'DISCOUNT'
  pricingMode: 'FIXED_TOTAL' | 'PER_UNIT'
  priceCents: number
  groups: PromotionDraftGroup[]
}

export type ValidationResult = { ok: true } | { ok: false; errors: string[] }

/**
 * ¿Esta promoción se puede publicar?
 *
 * Se reportan TODOS los errores juntos: quien la está armando en el dashboard
 * merece verlos de una vez, no uno por intento.
 *
 * 🔴 El check de tenant no es cosmético: una opción con el producto de otro
 * negocio cobraría mercancía ajena, y ni el dueño ni el otro local se
 * enterarían.
 */
export function validatePromotionForPublish(draft: PromotionDraft): ValidationResult {
  const errors: string[] = []

  if (draft.priceCents < 0) {
    errors.push('El precio de la promoción no puede ser negativo.')
  }

  if (draft.type === 'DISCOUNT') {
    if (draft.groups.length > 0) errors.push('Una promoción de descuento no lleva grupos de productos.')
    return errors.length > 0 ? { ok: false, errors } : { ok: true }
  }

  // Sin grupos no hay promoción: publicarla crearía una promo de cero líneas
  // y cero total que "se vende" sin entregar nada (audit 2026-08-13). Los
  // checks de forma bundle/combo sólo aplican cuando SÍ hay grupos — contra
  // cero grupos serían ruido derivado del mismo error de raíz.
  if (draft.groups.length === 0) {
    errors.push('La promoción necesita al menos un grupo de productos.')
  } else {
    const gruposConVarias = draft.groups.filter(g => g.options.length > 1).length
    if (draft.type === 'BUNDLE' && gruposConVarias > 0) {
      errors.push('Un bundle no puede tener grupos con varias opciones. Márcala como combo.')
    }
    if (draft.type === 'COMBO' && gruposConVarias === 0) {
      errors.push('Un combo necesita al menos un grupo con más de una opción. Márcala como bundle.')
    }
  }

  // Un 2x1 con 1 y 1 se publicaba, salía en la caja y cobraba el precio completo (hz:15ec4b14:D17).
  const opciones = draft.groups.flatMap(g => g.options)
  if (draft.pricingMode === 'PER_UNIT' && opciones.length > 0 && opciones.every(o => o.chargedQuantity === o.quantity)) {
    errors.push(
      'Esta promoción no regala nada: se cobran las mismas unidades que entran. Para un 2x1, pon 2 en «Entran» y 1 en «Se cobran».',
    )
  }

  for (const group of draft.groups) {
    if (group.options.length === 0) {
      errors.push(`El grupo "${group.name}" no tiene opciones.`)
    }
    // v1: exactamente una opción por grupo. Los campos existen para no migrar
    // después, pero el POS no ofrece multi-selección y la prorrata de "elige 2
    // de estas 5" es otro problema.
    if (group.minSelect !== 1 || group.maxSelect !== 1) {
      errors.push('Por ahora cada grupo permite elegir exactamente una opción.')
    }

    for (const option of group.options) {
      const producto = option.productName ? `«${option.productName}»` : option.productId
      if (option.productVenueId !== draft.venueId) {
        errors.push(`El producto ${producto} no pertenece a esta sucursal.`)
      }
      if (!option.productActive) {
        errors.push(`El producto ${producto} está desactivado.`)
      }
      if (option.chargedQuantity < 0) {
        // 🔴 Un negativo produce un target net negativo → descuento MAYOR que el
        // bruto → línea negativa en la cuenta (audit 2026-08-13).
        errors.push(`El producto ${producto} no puede cobrar una cantidad negativa.`)
      }
      if (option.quantity < 1) {
        errors.push(`El producto ${producto} debe entregar al menos una unidad.`)
      } else if (option.chargedQuantity > option.quantity) {
        // Sólo se evalúa con un quantity válido: contra 0 todo "cobra de más"
        // y el error derivado taparía al de raíz.
        errors.push(`El producto ${producto} cobra más unidades de las que entrega.`)
      }
      if (option.priceDeltaCents < 0) {
        errors.push(`El sobreprecio del producto ${producto} no puede ser negativo.`)
      }
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true }
}

/** Lo que le falta (o le sobra) a un renglón de combo para poder venderse, en español; `null` si está bien o si no es un combo. */
export function faltaDeLaPromocion(item: {
  promotionRef?: { promotionId?: unknown; promotionInstanceId?: unknown; selections?: unknown } | null
  productId?: unknown
  name?: unknown
  unitPrice?: unknown
  quantity?: unknown
}): string | null {
  const ref = item.promotionRef
  if (!ref) return null
  const formaValida =
    typeof ref.promotionId === 'string' &&
    ref.promotionId.length > 0 &&
    typeof ref.promotionInstanceId === 'string' &&
    ref.promotionInstanceId.length > 0 &&
    Array.isArray(ref.selections)
  if (!formaValida) return 'promotionRef requiere promotionId, promotionInstanceId y selections'
  // 🔴 Una línea es promoción O producto, nunca las dos. El servicio manda al motor todo lo que traiga promotionRef, así que un item mixto
  // perdería su producto EN SILENCIO: se cobraría el combo y no la hamburguesa que el cajero también capturó. Es subcobro, así que se
  // rechaza en vez de adivinar cuál de los dos quiso decir.
  const traeLineaNormal =
    (typeof item.productId === 'string' && item.productId.length > 0) ||
    (typeof item.name === 'string' && item.name.length > 0) ||
    typeof item.unitPrice === 'number'
  if (traeLineaNormal) return 'Un renglón no puede ser producto y promoción a la vez: manda la promoción en su propio renglón'
  // 🔴 El motor cobra UNA instancia por `promotionRef` y la cantidad se ignora: 3 combos entraban al ticket como 1 — subcobro de 2/3 del
  // valor. El contrato es una instancia por combo. Se tolera `quantity: 1` porque es lo que emite un carrito normal (su modelo de línea
  // trae quantity=1 por default) y no cambia un centavo.
  if (item.quantity != null && item.quantity !== 1)
    return 'Una promoción no lleva cantidad: manda una línea por combo, cada una con su propio promotionInstanceId'
  return null
}
