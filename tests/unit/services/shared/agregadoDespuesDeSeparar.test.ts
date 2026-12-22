/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * hz:cf2c4372:D4, Task 6c, 500 cuentas al azar (semilla fija). Separar una cuenta y agregarle algo a cualquiera de las dos da lo mismo que
 * la cuenta sin separar con esos productos, ± 2¢ de descuento y ± 2¢ de servicio (cada cuenta redondea lo suyo); quitar lo agregado
 * regresa al centavo y repetir el recálculo no cambia nada. Puro: las funciones que usan `recalculateOrderTotals` y separar.
 *
 * Y 300 más con un descuento de cuenta puesto DESPUÉS de separar: el servicio de cada parte sigue a lo que hoy vale cada producto.
 */
import {
  capacidadRestante,
  importesDeLasFilas,
  leerReparto,
  nuevoRepartoDeCuenta,
  repartosDeLaOrden,
  type FilaParaReparto,
  type RenglonParaReparto,
} from '@/services/shared/repartoDescuento'
import { baseDelCargo, centavosDelCargoPartido } from '@/services/shared/cargoPorRenglones'
import { partirCargo, partirDescuento, type FilaCargo, type FilaDescuento } from '@/services/mobile/separarCuenta/partirAplicacion'

type Cuenta = { renglones: RenglonParaReparto[]; filas: Array<FilaDescuento & FilaParaReparto>; cargo: FilaCargo }

const centavos = (pesos: unknown) => Math.round(Number(pesos) * 100)
const descuentoDe = (...cuentas: Cuenta[]) => cuentas.flatMap(c => c.filas).reduce((s, f) => s + centavos(f.amount), 0)
const servicioDe = (...cuentas: Cuenta[]) => cuentas.reduce((s, c) => s + centavos(c.cargo.amount), 0)
/** Lo que se guarda de la cuenta: el importe y los mapas de cada fila y del cargo. */
const guardado = (c: Cuenta) => ({
  filas: c.filas.map(f => [centavos(f.amount), f.reparto]),
  cargo: [centavos(c.cargo.amount), c.cargo.renglones],
})

/** Una pasada del recálculo. */
function recalcular({ renglones, filas, cargo }: Cuenta): Cuenta {
  const { montosRederivados } = importesDeLasFilas(renglones, filas)
  const conMontos = filas.map(f => ({ ...f, amount: montosRederivados.get(f.id) ?? f.amount }))
  const repartos = repartosDeLaOrden(renglones, conMontos, { rederivadas: new Set(montosRederivados.keys()) })
  const base = baseDelCargo(renglones, repartos.values())
  const partido = { ...cargo, renglones: (cargo.renglones ?? {}) as Record<string, unknown> }
  return {
    renglones,
    filas: conMontos.map(f => ({ ...f, reparto: repartos.get(f.id) })),
    cargo: { ...cargo, amount: centavosDelCargoPartido(partido, base) / 100 },
  }
}

/** Separa y comprueba lo que ya se exigía: entre las dos suman lo de antes al centavo, y recalcularlas no mueve nada. */
function separar(c: Cuenta, movidos: Set<string>, caso: string): [Cuenta, Cuenta] {
  const conLugar = [...capacidadRestante(c.renglones, c.filas)].filter(([, lugar]) => lugar > 0).map(([id]) => id)
  const base = baseDelCargo(
    c.renglones,
    c.filas.map(f => leerReparto(f.reparto)),
  )
  const partes = c.filas.map(f =>
    partirDescuento({ ...f, aplicacionId: f.aplicacionId ?? f.id }, movidos, {}, f.type === 'PERCENTAGE' ? conLugar : []),
  )
  const cargo = partirCargo(c.cargo, base, movidos, new Set(Object.keys(base)))
  const lado = (cual: 'queda' | 'sale'): Cuenta => ({
    renglones: c.renglones.filter(r => movidos.has(r.id) === (cual === 'sale')),
    filas: partes.map(p => p[cual]),
    cargo: cargo[cual],
  })
  const dos: [Cuenta, Cuenta] = [lado('queda'), lado('sale')]
  expect([caso, descuentoDe(...dos), servicioDe(...dos)]).toEqual([caso, descuentoDe(c), servicioDe(c)])
  for (const cuenta of dos) expect([caso, guardado(recalcular(cuenta))]).toEqual([caso, guardado(cuenta)])
  return dos
}

/** mulberry32: el mismo azar en cada corrida. */
const azar = (semilla: number) => () => {
  semilla = (semilla + 0x6d2b79f5) | 0
  let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Una fila de descuento de cuenta, sin separar. `segundo`: cuándo se puso (la cascada de los % va por fecha). */
const fila = (id: string, type: string, value: number, amount: number, segundo: number) => ({
  id,
  type,
  value,
  amount,
  createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
  appliedToItemIds: [],
  taxReduction: 0,
  usoContado: false,
  aplicacionId: null,
  nacioEnOrderId: null,
  beneficiarioCustomerId: null,
  reparto: nuevoRepartoDeCuenta({ conPromociones: false }),
})

/** Cuentas al azar: 2 a 6 productos, uno o dos % de cuenta, a veces un fijo, y su servicio %. */
function alAzar(semilla: number) {
  const r = azar(semilla)
  const entero = (min: number, max: number) => min + Math.floor(r() * (max - min + 1))
  const uno = <T>(xs: T[]) => xs[entero(0, xs.length - 1)]
  /** De centavos a $300; uno de cada cinco es un combo (no lleva el % y sí el servicio). */
  const productos = (cuantos: number, prefijo: string): RenglonParaReparto[] =>
    Array.from({ length: cuantos }, (_, i) => ({
      id: `${prefijo}${i}`,
      total: (r() < 0.2 ? entero(1, 60) : entero(100, 30000)) / 100,
      discountAmount: 0,
      orderPromotionId: r() < 0.2 ? `combo-${prefijo}${i}` : null,
    }))
  /** Unos sí y otros no: nunca todos ni ninguno. */
  const algunos = (c: Cuenta) => {
    const ids = c.renglones.map(x => x.id).sort(() => r() - 0.5)
    return new Set(ids.slice(0, entero(1, ids.length - 1)))
  }
  const cuenta = (): Cuenta => {
    const renglones = productos(entero(2, 6), 'a')
    const sinCombos = renglones.filter(x => !x.orderPromotionId).reduce((s, x) => s + centavos(x.total), 0)
    const filas = [fila('z', 'PERCENTAGE', uno([5, 10, 12.5, 15]), 0, 1)]
    if (r() < 0.5) filas.push(fila('y', 'PERCENTAGE', uno([5, 10, 20]), 0, 2))
    if (r() < 0.25) filas.push(fila('x', 'FIXED_AMOUNT', 0, Math.floor(sinCombos / 10) / 100, 3))
    return recalcular({ renglones, filas, cargo: { type: 'PERCENTAGE', value: uno([10, 12, 15]), amount: 0, renglones: null } })
  }
  return { entero, productos, algunos, cuenta }
}
const nombreDe = (n: number, c: Cuenta) => `cuenta ${n}: ${JSON.stringify(c.renglones.map(x => [x.total, !!x.orderPromotionId]))}`

describe('Agregar después de separar = la cuenta sin separar (Task 6c)', () => {
  it('500 cuentas al azar: ± 2¢ de descuento y ± 2¢ de servicio; quitar lo agregado regresa al centavo; repetir no cambia nada', () => {
    const { entero, productos, algunos, cuenta } = alAzar(20261221)
    let conDescuentoNuevo = 0
    for (let n = 0; n < 500; n++) {
      const original = cuenta()
      const caso = nombreDe(n, original)
      const dos = separar(original, algunos(original), caso)
      const nuevos = productos(entero(1, 3), 'b')
      const donde = entero(0, 1)
      const agregada = recalcular({ ...dos[donde], renglones: [...dos[donde].renglones, ...nuevos] })
      const junta = recalcular({ ...original, renglones: [...original.renglones, ...nuevos] })

      const [descuento, servicio] = [
        descuentoDe(agregada, dos[1 - donde]) - descuentoDe(junta),
        servicioDe(agregada, dos[1 - donde]) - servicioDe(junta),
      ]
      expect([caso, Math.abs(descuento) <= 2, Math.abs(servicio) <= 2]).toEqual([caso, true, true])
      expect([caso, guardado(recalcular(agregada))]).toEqual([caso, guardado(agregada)])
      expect([caso, guardado(recalcular({ ...agregada, renglones: dos[donde].renglones }))]).toEqual([caso, guardado(dos[donde])])
      // Volver a separar una cuenta que ya tiene algo nuevo también cuadra.
      separar(agregada, algunos(agregada), `${caso}, otra vez`)
      if (descuentoDe(agregada) > descuentoDe(dos[donde])) conDescuentoNuevo++
    }
    expect(conDescuentoNuevo).toBeGreaterThan(300) // el azar sí ejercita lo nuevo
  })
})

describe('Un descuento puesto después de separar: el servicio sigue a lo que hoy vale cada producto', () => {
  it('300 cuentas al azar, un % de 5 a 100 en cada parte: como sin separar, ± 1.5¢ por renglón; quitarlo regresa al centavo', () => {
    const { entero, algunos, cuenta } = alAzar(20261222)
    for (let n = 0; n < 300; n++) {
      const original = cuenta()
      for (const parte of separar(original, algunos(original), nombreDe(n, original))) {
        const valor = n % 10 === 0 ? 100 : entero(5, 100)
        const caso = `${nombreDe(n, parte)}, ${valor} %`
        const rebajada = recalcular({ ...parte, filas: [...parte.filas, fila('n', 'PERCENTAGE', valor, 0, 9)] })

        // Los mismos productos con los mismos descuentos, y el servicio sin partir.
        const sinSeparar = recalcular({ ...rebajada, cargo: { ...rebajada.cargo, renglones: null } })
        const diferencia = Math.abs(servicioDe(rebajada) - servicioDe(sinSeparar))
        expect([caso, diferencia, diferencia <= 1.5 * parte.renglones.length]).toEqual([caso, diferencia, true])
        if (valor === 100 && !parte.renglones.some(x => x.orderPromotionId)) expect([caso, servicioDe(rebajada)]).toEqual([caso, 0])

        expect([caso, guardado(recalcular(rebajada))]).toEqual([caso, guardado(rebajada)])
        expect([caso, guardado(recalcular({ ...rebajada, filas: rebajada.filas.slice(0, -1) }))]).toEqual([caso, guardado(parte)])
        if (parte.renglones.length > 1) separar(rebajada, algunos(rebajada), `${caso}, otra vez`)
      }
    }
  })
})
