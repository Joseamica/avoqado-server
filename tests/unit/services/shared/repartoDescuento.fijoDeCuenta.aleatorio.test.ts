/**
 * hz:39c8d06e:D5 — cuentas de Mesas generadas al azar (2 a 7 pasos; 80 % con un combo de dos partes con IVA 16 % y 0 %): fijo de toda
 * la cuenta escrito como el motor y el cupón (sin promociones, sin base, `guardaLoQueCabe`), % de toda la cuenta, % de producto con
 * ámbito, quitar un descuento, una ronda nueva y anular un renglón (`recorteDeFila`). En cada paso exige:
 *  - cada fila reparte EXACTAMENTE lo que guarda y la factura sale (`descuentoDeCuentaPorRenglon`);
 *  - agregar un descuento nunca SUBE lo que se cobra;
 *  - recalcular otra vez no cambia ningún importe (sin derivas).
 * La primera vez (revisión independiente de D5, 10-dic) develop dio 28,596 fallas en 12,000 cuentas; el arreglo, 0. Con un fijo a mano
 * del POS (con promociones) en la misma cuenta, el fijo de cuenta se queda como en develop (límite anotado): ahí sólo se exige que no
 * suba la cuenta y que no derive.
 */
import { descuentoDeCuentaPorRenglon } from '@/services/fiscal/descuentoPorRenglon'
import {
  aCentavos,
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  recorteDeFila,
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
  iva: string
}
const t = (n: number) => new Date(Date.UTC(2026, 11, 10, 10, 0, n))
const rng = (seed: number) => {
  let s = seed >>> 0
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32
}
const sumaR = (r: unknown) => Object.values((r as { renglones?: Record<string, number> })?.renglones ?? {}).reduce((s, c) => s + c, 0)

function sync(renglones: R[], filas: FilaParaReparto[]) {
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const conM = filas.map(f => (montosRederivados.has(f.id) ? { ...f, amount: montosRederivados.get(f.id)! } : f))
  const reps = repartosDeLaOrden(renglones, conM, { rederivadas: new Set(montosRederivados.keys()) })
  return { filas: conM.map(f => ({ ...f, reparto: reps.get(f.id) ?? f.reparto })), descuento, reps }
}

function noCuadra(renglones: R[], st: ReturnType<typeof sync>): boolean {
  if (st.filas.some(f => sumaR(st.reps.get(f.id)) !== aCentavos(f.amount))) return true
  const fac = descuentoDeCuentaPorRenglon({
    cabeceraCents: aCentavos(st.descuento),
    renglones: renglones.map(x => ({
      llave: x.id,
      propioEnCabeceraCents: 0,
      vivo: { grupoIva: x.iva, disponibleCents: aCentavos(x.total) },
    })),
    filas: st.filas.map(f => ({ amount: f.amount, reparto: f.reparto })),
  })
  return fac.motivos.length > 0
}

function recorrer(cuentas: number, conFijoAMano: boolean) {
  const r = { fallas: [] as string[], subidas: [] as string[], derivas: [] as string[], aplicados: 0 }
  for (let seed = 1; seed <= cuentas; seed++) {
    const azar = rng(seed)
    const pick = <T>(xs: T[]) => xs[Math.floor(azar() * xs.length)]
    let n = 0
    const nuevoProd = (): R => ({
      id: `P${++n}`,
      total: pick([30, 50, 80, 100, 120]),
      discountAmount: 0,
      orderPromotionId: null,
      productId: `prod${pick([1, 2, 3])}`,
      product: { categoryId: pick(['X', 'Y']) },
      iva: '16',
    })
    let renglones: R[] = [nuevoProd(), nuevoProd()]
    if (azar() < 0.8) {
      const k = ++n
      const parte = (sufijo: string, iva: string): R => ({
        id: `K${k}${sufijo}`,
        total: 50,
        discountAmount: 0,
        orderPromotionId: `combo${k}`,
        productId: `k${sufijo}`,
        product: { categoryId: 'Z' },
        iva,
      })
      renglones.push(parte('a', '16'), parte('b', '0'))
    }
    let filas: FilaParaReparto[] = []
    let reloj = 0
    let st = sync(renglones, filas)
    const historia: string[] = []
    const acciones = ['fijo', 'fijo', 'pctCuenta', 'pctProd', 'quitar', 'ronda', 'anular', ...(conFijoAMano ? ['fijoPOS'] : [])]
    for (let paso = 0; paso < 7; paso++) {
      const subtotal = renglones.reduce((s, x) => s + x.total, 0)
      const cobraAntes = aCentavos(subtotal - st.descuento)
      const libre = Math.max(0, Math.round((subtotal - st.descuento) * 100) / 100)
      const accion = pick(acciones)
      let agrega = false
      if (['fijo', 'pctCuenta', 'pctProd', 'fijoPOS'].includes(accion)) {
        if (libre <= 0) continue
        const id = `d${++reloj}`
        const sinPromo = renglones.filter(x => !x.orderPromotionId)
        let fila: FilaParaReparto
        if (accion === 'fijo') {
          // Como el motor (`cuentaConLaFilaNueva`) y el cupón: topado a la base sin promociones y a lo que queda de la cuenta.
          const valor = pick([20, 50, 90, 150, 170, 250])
          const pedido = Math.min(
            valor,
            sinPromo.reduce((s, x) => s + x.total, 0),
            libre,
          )
          fila = {
            id,
            type: 'FIXED_AMOUNT',
            value: valor,
            amount: pedido,
            appliedToItemIds: [],
            reparto: nuevoRepartoDeCuenta({ conPromociones: false, guardaLoQueCabe: true }),
            createdAt: t(reloj),
          }
        } else if (accion === 'fijoPOS') {
          // El fijo a mano del POS (`order.mobile.service`): con promociones, sin marca.
          const valor = pick([20, 50, 90, 150])
          fila = {
            id,
            type: 'FIXED_AMOUNT',
            value: valor,
            amount: Math.min(valor, libre),
            appliedToItemIds: [],
            reparto: nuevoRepartoDeCuenta({ conPromociones: true }),
            createdAt: t(reloj),
          }
        } else if (accion === 'pctCuenta') {
          fila = {
            id,
            type: 'PERCENTAGE',
            value: pick([10, 20, 50, 80]),
            amount: Math.min(libre, 1),
            appliedToItemIds: [],
            reparto: nuevoRepartoDeCuenta({ conPromociones: false }),
            createdAt: t(reloj),
          }
        } else {
          const x = pick(sinPromo)
          if (!x) continue
          const pesos = Object.fromEntries(sinPromo.filter(y => y.productId === x.productId).map(y => [y.id, y.total]))
          fila = {
            id,
            type: 'PERCENTAGE',
            value: pick([50, 80, 100]),
            amount: Math.min(libre, 1),
            appliedToItemIds: [],
            reparto: nuevoRepartoDirigido(Math.min(libre, 1), pesos, {
              espejo: false,
              ambito: { productos: [x.productId], categorias: [] },
            }),
            createdAt: t(reloj),
          }
        }
        // D18: a mano, un descuento que no rebaja nada se rechaza sin fila.
        if (accion !== 'fijoPOS' && sumaR(sync(renglones, [...filas, fila]).reps.get(id)) <= 0) continue
        filas = [...filas, fila]
        agrega = true
        r.aplicados++
        historia.push(`${accion}:${id}:${fila.value}`)
      } else if (accion === 'quitar') {
        if (!filas.length) continue
        const f = pick(filas)
        filas = filas.filter(y => y !== f)
        historia.push(`quitar:${f.id}`)
      } else if (accion === 'ronda') {
        renglones = [...renglones, nuevoProd()]
        historia.push('ronda')
      } else {
        const vivos = renglones.filter(x => !x.orderPromotionId)
        if (vivos.length <= 1) continue
        const x = pick(vivos)
        const contexto = { vivos: renglones, cuentaLlena: false }
        renglones = renglones.filter(y => y !== x)
        filas = filas.flatMap(f => {
          const rc = recorteDeFila(f as never, [{ id: x.id, discountAmount: 0 }], contexto)
          if (rc.accion === 'RETIRAR') return []
          if (rc.accion === 'RECORTAR')
            return [{ ...f, amount: rc.amountCents / 100, appliedToItemIds: rc.appliedToItemIds, reparto: rc.reparto ?? f.reparto }]
          return [f]
        })
        historia.push(`anular:${x.id}`)
      }
      st = sync(renglones, filas)
      filas = st.filas
      const caso = `seed ${seed} [${historia.join(' ')}]`
      if (noCuadra(renglones, st)) r.fallas.push(caso)
      const otra = sync(renglones, filas)
      if (otra.filas.some((f, i) => aCentavos(f.amount) !== aCentavos(filas[i].amount))) r.derivas.push(caso)
      const cobraDespues = aCentavos(renglones.reduce((s, x) => s + x.total, 0) - st.descuento)
      if (agrega && cobraDespues > cobraAntes) r.subidas.push(`${caso}: ${cobraAntes / 100} → ${cobraDespues / 100}`)
    }
  }
  return r
}

describe('🔴 hz:39c8d06e:D5 — fijo de toda la cuenta con combo: cuentas al azar', () => {
  it('2,000 cuentas: cada fila reparte lo que guarda, la factura sale, agregar no sube la cuenta y recalcular no la mueve', () => {
    const r = recorrer(2000, false)
    expect(r.aplicados).toBeGreaterThan(5000)
    expect(r.fallas.slice(0, 5)).toEqual([])
    expect(r.subidas.slice(0, 5)).toEqual([])
    expect(r.derivas.slice(0, 5)).toEqual([])
  })

  it('con un fijo a mano del POS en la misma cuenta (límite anotado): agregar no sube la cuenta y recalcular no la mueve', () => {
    const r = recorrer(1000, true)
    expect(r.subidas.slice(0, 5)).toEqual([])
    expect(r.derivas.slice(0, 5)).toEqual([])
  })
})
