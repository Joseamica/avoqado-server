/**
 * 🔴 hz:6bbbf4a8:D1 (Codex r1 #1 y #2) — la cortesía de toda la cuenta queda en los renglones que regaló y nunca guarda más de lo que
 * reparte. Nace con su lista (`base`: los renglones de ese momento, combo incluido) y con «guarda lo que le cabe» (la marca del fijo de
 * D6): una ronda posterior no la mueve a los platillos nuevos y, si después se regala por artículo uno de sus renglones, baja a lo que
 * todavía reparte en vez de comerse la siguiente ronda.
 */
import { importesDeLasFilas, nuevoRepartoDeCuenta, repartosDeLaOrden, type FilaParaReparto } from '@/services/shared/repartoDescuento'

const renglon = (id: string, total: number, extra: Record<string, unknown> = {}) => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null as string | null,
  ...extra,
})
const cortesia = (amount: number, base: string[]): FilaParaReparto => ({
  id: 'cortesia',
  type: 'COMP',
  value: 100,
  amount,
  appliedToItemIds: [],
  createdAt: new Date(1),
  reparto: nuevoRepartoDeCuenta({ conPromociones: true, base, guardaLoQueCabe: true }),
})
function guardaYReparte(renglones: any[], filas: FilaParaReparto[]) {
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const conMontos = filas.map(f => (montosRederivados.has(f.id) ? { ...f, amount: montosRederivados.get(f.id)! } : f))
  const reparto = repartosDeLaOrden(renglones, conMontos, { rederivadas: new Set(montosRederivados.keys()) }).get('cortesia')!
  const guarda = Number(montosRederivados.get('cortesia') ?? filas.find(f => f.id === 'cortesia')!.amount)
  return { guarda, reparte: Object.values(reparto.renglones).reduce((s, c) => s + c, 0) / 100, renglones: reparto.renglones, descuento }
}

describe('🔴 hz:6bbbf4a8:D1 — la cortesía de toda la cuenta, después de aplicarse', () => {
  it('Codex r1 #2: una ronda nueva no la mueve: sigue en el platillo y el combo que regaló (antes se iba también al platillo nuevo)', () => {
    // GERENTE regala la cuenta (platillo $90 + combo $90) → MESERO manda otro platillo de $90 → CAJERA cobra $90.
    const renglones = [renglon('p1', 90), renglon('combo', 90, { orderPromotionId: 'op' }), renglon('p2', 90)]
    expect(guardaYReparte(renglones, [cortesia(180, ['p1', 'combo'])])).toMatchObject({
      guarda: 180,
      reparte: 180,
      renglones: { p1: 9000, combo: 9000 },
      descuento: 180,
    })
  })

  it('Codex r1 #1: si después se regala el combo por artículo, la cortesía con tope baja a lo que reparte (antes guardaba $120 con $100 repartidos)', () => {
    // Cortesía con tope de $120 sobre platillo $100 + combo $100 ($60 y $60) → GERENTE regala el combo por artículo.
    const renglones = [renglon('p', 100), renglon('combo', 100, { orderPromotionId: 'op', isCortesia: true, discountAmount: 100 })]
    expect(guardaYReparte(renglones, [cortesia(120, ['p', 'combo'])])).toMatchObject({ guarda: 100, reparte: 100, renglones: { p: 10000 } })
  })

  it('control — sin nada que la estorbe, guarda y reparte lo mismo, y nunca sube', () => {
    const renglones = [renglon('p', 100), renglon('combo', 100, { orderPromotionId: 'op' })]
    expect(guardaYReparte(renglones, [cortesia(120, ['p', 'combo'])])).toMatchObject({
      guarda: 120,
      reparte: 120,
      renglones: { p: 6000, combo: 6000 },
    })
  })
})
