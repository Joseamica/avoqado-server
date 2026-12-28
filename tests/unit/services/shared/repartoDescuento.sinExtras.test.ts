/**
 * hz:a9657299:D2: el tope por extra no mueve ni un centavo de los demás descuentos (cuenta, producto, categoría, 2×1, premio). La huella
 * de estas 4,000 cuentas se sacó del código de ANTES del cambio (bc375bd29); si cambia a propósito una de esas reglas, se saca otra vez.
 */
import { createHash } from 'crypto'
import { cotizarLaLista } from '@/services/dashboard/discountEngine.service'
import {
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  repartosDeLaOrden,
  type FilaParaReparto,
} from '@/services/shared/repartoDescuento'

const HUELLA = '669ba49784051990f51d4f6005274ddebacad7bf0eea822fd1666bc315b2943c'

/** Azar determinista (mulberry32). */
function azar(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pesos = (r: () => number, hasta: number) => Math.round(r() * hasta * 100) / 100
const uno = <T>(r: () => number, de: readonly T[]): T => de[Math.floor(r() * de.length)]

function cuentaAlAzar(r: () => number) {
  const items = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => {
    const quantity = 1 + Math.floor(r() * 3)
    const unitPrice = 1 + pesos(r, 60)
    const leche = r() < 0.5 ? pesos(r, 20) : 0
    return {
      id: `i${i}`,
      productId: `p${i % 3}`,
      product: { id: `p${i % 3}`, categoryId: `c${i % 2}` },
      quantity,
      unitPrice,
      total: Math.round((unitPrice + leche) * quantity * 100) / 100,
      discountAmount: 0,
      orderPromotionId: r() < 0.2 ? 'op' : null,
      taxAmount: 0,
      isCortesia: false,
      modifiers: leche ? [{ price: leche, quantity: 1, modifier: { id: 'avena', groupId: 'leches' } }] : [],
    }
  })
  const filas = Array.from({ length: Math.floor(r() * 4) }, (_, k): FilaParaReparto => {
    const type = uno(r, ['PERCENTAGE', 'FIXED_AMOUNT', 'COMP'])
    const amount = pesos(r, 40)
    const destinos = Object.fromEntries(items.filter(() => r() < 0.6).map(i => [i.id, i.total] as const))
    const tope = r() < 0.3 ? pesos(r, 30) : null
    const reparto =
      r() < 0.5
        ? nuevoRepartoDeCuenta({ conPromociones: r() < 0.5, tope })
        : nuevoRepartoDirigido(amount, destinos, {
            espejo: false,
            ambito: type === 'PERCENTAGE' && r() < 0.7 ? { productos: ['p0'], categorias: ['c1'] } : null,
            tope,
            regalo: r() < 0.2,
            guardaLoQueCabe: r() < 0.4,
          })
    const createdAt = new Date(Date.UTC(2026, 11, 1, 10, Math.floor(r() * 9)))
    return { id: `f${k}`, type, value: uno(r, [1, 10, 33, 80]), amount, appliedToItemIds: [], reparto, createdAt }
  })
  const subtotal = Math.round(items.reduce((s, i) => s + i.total, 0) * 100) / 100
  const discountAmount = Math.min(subtotal, Math.round(filas.reduce((s, f) => s + Number(f.amount), 0) * 100) / 100)
  return {
    id: 'o',
    venueId: 'v',
    customerId: null,
    contratoDePrecio: 'IVA_INCLUIDO',
    taxAmount: 0,
    subtotal,
    discountAmount,
    items,
    orderDiscounts: filas,
  }
}

function descuentoAlAzar(r: () => number, id: string) {
  const scope = uno(r, ['ORDER', 'ITEM', 'CATEGORY', 'QUANTITY'])
  return {
    id,
    name: id,
    type: uno(r, ['PERCENTAGE', 'FIXED_AMOUNT', 'COMP']),
    value: uno(r, [5, 10, 33, 50, 80]),
    scope,
    targetItemIds: ['p0', 'p1'],
    targetCategoryIds: ['c0'],
    targetModifierIds: [],
    targetModifierGroupIds: [],
    isAutomatic: r() < 0.3,
    isStackable: true,
    priority: 0,
    minPurchaseAmount: null,
    maxDiscountAmount: r() < 0.3 ? pesos(r, 30) : null,
    ...(scope === 'QUANTITY' ? { buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100 } : {}),
    buyItemIds: [],
    getItemIds: [],
  }
}

it('sin una fila de extras, 4,000 cuentas al azar reparten, recalculan y cotizan igual que antes', () => {
  const huella = createHash('sha256')
  for (let semilla = 1; semilla <= 4000; semilla++) {
    const r = azar(semilla)
    const cuenta = cuentaAlAzar(r)
    const { montosRederivados, descuento } = importesDeLasFilas(cuenta.items, cuenta.orderDiscounts)
    const filas = cuenta.orderDiscounts.map(f => ({ ...f, amount: montosRederivados.get(f.id) ?? f.amount }))
    const repartos = repartosDeLaOrden(cuenta.items, filas, { rederivadas: new Set(montosRederivados.keys()) })
    const lista = [descuentoAlAzar(r, 'd1'), descuentoAlAzar(r, 'd2')]
    const ahorro = cotizarLaLista(cuenta as any, lista as any, [])
    huella.update(JSON.stringify([descuento, filas.map(f => f.amount), [...repartos], ahorro('d1'), ahorro('d2')]))
  }
  expect(huella.digest('hex')).toBe(HUELLA)
})
