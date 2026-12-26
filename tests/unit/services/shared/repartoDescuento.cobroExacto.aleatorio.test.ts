/**
 * Descuentos que no fallan (hz:427d8cf9:D1): cuentas al azar, con centavos sueltos y renglones que se anulan o se agregan después del
 * descuento. En cada paso exige lo único que ve el cliente: lo que se le cobra es lo que de verdad se le rebajó a sus productos.
 *
 * Aquí van las formas que los negocios usan (un % o un importe a mano de toda la cuenta) y 2 a 4 mezclados con uno de producto. Queda
 * FUERA el descuento fijo automático que no toca los combos: ahí sí difiere al anular (hz:2a215c44:D5; nadie lo tenía el 25-dic).
 * Si truena, el caso trae su semilla: se repite igual.
 */
import {
  aCentavos,
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  repartosDeLaOrden,
  type FilaParaReparto,
} from '@/services/shared/repartoDescuento'

type R = {
  id: string
  total: number
  discountAmount: number
  orderPromotionId: string | null
  productId: string
  product: { categoryId: string }
}
type Forma = 'porcentaje' | 'importe' | 'producto'

const rng = (seed: number) => {
  let s = seed >>> 0
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32
}
const suma = (rep: unknown) => Object.values((rep as { renglones?: Record<string, number> })?.renglones ?? {}).reduce((s, c) => s + c, 0)
const bruto = (renglones: R[]) => renglones.reduce((s, x) => s + aCentavos(x.total), 0)

/** Una pasada como la del SERVIDOR (`syncOrderFromItems`): importes, luego reparto, y se guardan los dos. */
function pasada(renglones: R[], filas: FilaParaReparto[]) {
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const conMonto = filas.map(f => (montosRederivados.has(f.id) ? { ...f, amount: montosRederivados.get(f.id)! } : f))
  const reps = repartosDeLaOrden(renglones, conMonto, { rederivadas: new Set(montosRederivados.keys()) })
  return {
    filas: conMonto.map(f => ({ ...f, reparto: reps.get(f.id) ?? f.reparto })),
    descuentoCents: aCentavos(descuento),
    repartidoCents: conMonto.reduce((s, f) => s + suma(reps.get(f.id)), 0),
  }
}

function recorrer(cuentas: number, formas: Forma[], cuantos: [number, number]) {
  const r = { conDescuento: 0, cobraDistinto: [] as string[], baila: [] as string[] }
  for (let seed = 1; seed <= cuentas; seed++) {
    const azar = rng(seed)
    const ent = (a: number, b: number) => a + Math.floor(azar() * (b - a + 1))
    let n = 0
    const linea = (): R => ({
      id: `L${++n}`,
      total: ent(500, 40000) / 100,
      discountAmount: 0,
      orderPromotionId: azar() < 0.2 ? 'combo' : null,
      productId: `p${n}`,
      product: { categoryId: `c${ent(1, 2)}` },
    })
    let renglones = Array.from({ length: ent(2, 5) }, linea)
    let st: ReturnType<typeof pasada> = { filas: [], descuentoCents: 0, repartidoCents: 0 }
    const historia: string[] = []

    for (let j = ent(...cuantos); j > 0; j--) {
      const forma = formas[ent(0, formas.length - 1)]
      const base = { id: `d${j}`, createdAt: new Date(Date.UTC(2026, 11, 25, 10, 0, 10 - j)), appliedToItemIds: [] }
      let fila: FilaParaReparto
      if (forma === 'porcentaje') {
        fila = { ...base, type: 'PERCENTAGE', value: ent(1, 100), amount: 0, reparto: nuevoRepartoDeCuenta({ conPromociones: false }) }
      } else if (forma === 'importe') {
        const amount = Math.min(ent(100, 30000), Math.max(0, bruto(renglones) - st.descuentoCents)) / 100
        fila = { ...base, type: 'FIXED_AMOUNT', value: amount, amount, reparto: nuevoRepartoDeCuenta({ conPromociones: true }) }
      } else {
        const x = renglones[ent(0, renglones.length - 1)]
        const yaRebajado = st.filas.reduce((s, f) => s + ((f.reparto as { renglones?: Record<string, number> })?.renglones?.[x.id] ?? 0), 0)
        const amount = Math.min(ent(100, 20000), Math.max(0, aCentavos(x.total) - yaRebajado)) / 100
        const reparto = nuevoRepartoDirigido(amount, { [x.id]: amount }, { espejo: false, guardaLoQueCabe: true })
        fila = { ...base, type: 'FIXED_AMOUNT', value: amount, amount, reparto }
      }
      if (forma !== 'porcentaje' && aCentavos(fila.amount) <= 0) continue
      st = pasada(renglones, [...st.filas, fila])
      historia.push(`${forma}:${fila.value}`)
    }
    if (!st.filas.length) continue
    r.conDescuento++

    for (let paso = 0; paso < 4; paso++) {
      if (paso && azar() < 0.6 && renglones.length > 1) {
        const x = renglones[ent(0, renglones.length - 1)]
        renglones = renglones.filter(y => y !== x)
        st = pasada(renglones, st.filas)
        historia.push(`anular:${x.id}`)
      } else if (paso) {
        renglones = [...renglones, linea()]
        st = pasada(renglones, st.filas)
        historia.push('agregar')
      }
      const cobra = Math.max(0, bruto(renglones) - st.descuentoCents)
      const debe = bruto(renglones) - st.repartidoCents
      const caso = `seed ${seed} [${historia.join(' ')}]`
      if (cobra !== debe) r.cobraDistinto.push(`${caso}: cobra ${cobra / 100}, sus productos suman ${debe / 100}`)
      const otra = pasada(renglones, st.filas).descuentoCents
      if (otra !== st.descuentoCents) r.baila.push(`${caso}: ${st.descuentoCents / 100} → ${otra / 100}`)
    }
  }
  return r
}

describe('Descuentos que no fallan: miles de cuentas al azar', () => {
  it.each<[string, number, Forma[], [number, number]]>([
    ['un % de toda la cuenta', 3000, ['porcentaje'], [1, 1]],
    ['un importe a mano de toda la cuenta', 3000, ['importe'], [1, 1]],
    ['2 a 4 mezclados, con uno de producto', 2000, ['porcentaje', 'importe', 'producto'], [2, 4]],
  ])('%s: se cobra lo que de verdad se rebajó, y recalcular no mueve ni un centavo', (_, cuentas, formas, cuantos) => {
    const r = recorrer(cuentas, formas, cuantos)
    expect(r.conDescuento).toBeGreaterThan(cuentas * 0.95)
    expect(r.cobraDistinto.slice(0, 5)).toEqual([])
    expect(r.baila.slice(0, 5)).toEqual([])
  })
})
