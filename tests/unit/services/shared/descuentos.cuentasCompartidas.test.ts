/**
 * Descuentos que no fallan (hz:427d8cf9:D1): las MISMAS cuentas de prueba para el SERVIDOR y la tablet.
 *
 * El descuento se calcula en dos idiomas: Kotlin (lo que ve y paga el cliente) y TypeScript (lo que queda en la orden). Si no dan lo
 * mismo, la caja cobra una cosa y la orden debe otra. Este archivo comprueba el lado del SERVIDOR contra
 * `descuentos-cuentas-compartidas.json`; ANDROID lee una copia idéntica (`CuentasCompartidasDeDescuentosTest.kt`).
 *
 * Si truena, la pregunta no es «¿actualizo las cuentas?» sino «¿por qué cambió lo que se cobra?». Si el cambio es a propósito:
 * `REGENERAR_CUENTAS=1 npx jest --selectProjects unit --testPathPattern cuentasCompartidas`, prettier al archivo y su copia a ANDROID en el
 * mismo cambio.
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Prisma } from '@prisma/client'
import { buildOrderItemsData } from '@/services/mobile/order.mobile.service'
import { calcularDescuentoExactoCents, calculateDiscountCents, calculateDiscountPesos } from '@/services/shared/discount.service'
import { aCentavos } from '@/services/shared/repartoDescuento'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/kds/kitchenDisplayStations', () => ({ assertPreparationAuthoringAccess: jest.fn(), debeMarcarCocina: jest.fn() }))

type Descuento = { tipo: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'COMP'; valor: number; tope?: number }
type Renglon = {
  precio: number
  cantidad: number
  kg?: number
  extras?: number[]
  ajuste?: number
  cortesia?: boolean
  descuento?: Descuento
}
type Calculo = Descuento & { base: number; espera: number }
type Venta = {
  nombre?: string
  renglones: Renglon[]
  cuenta?: Descuento
  espera: { renglones: number[]; descuentoDeCuenta: number; total: number }
}
type Cuentas = { _leeme: string[]; descuentoDeCuenta: Calculo[]; descuentoDeRenglon: Calculo[]; ventas: Venta[] }

const ARCHIVO = path.join(__dirname, 'descuentos-cuentas-compartidas.json')
/** La misma que en `CuentasCompartidasDeDescuentosTest.kt` de ANDROID. */
const HUELLA_DE_LAS_CUENTAS = 'd2b2e00d1b5fdc23ec4c62d4f6a40a37e451378fbbb897ecee19b2f25e22f25a'
const D = (n: number) => new Prisma.Decimal(n)

/** Como lo entrega Prisma: importes en Decimal, sin tope = null. */
const delCatalogo = (d: Descuento, id = 'd') => ({
  id,
  name: 'Descuento',
  type: d.tipo,
  value: D(d.valor),
  maxDiscountAmount: d.tope == null ? null : D(d.tope),
  minPurchaseAmount: null,
  scope: 'ITEM',
  targetItemIds: [],
  active: true,
  requiresApproval: false,
})

/** Lo que el SERVIDOR deja en la orden: cada renglón ya con su descuento, y el descuento de la cuenta sobre lo que queda. */
async function comoElServidor(venta: Pick<Venta, 'renglones' | 'cuenta'>): Promise<Venta['espera']> {
  const extras = venta.renglones.flatMap((r, k) =>
    (r.extras ?? []).map((cents, j) => ({ id: `m${k}-${j}`, name: 'Extra', price: D(cents).div(100) })),
  )
  prismaMock.product.findMany.mockResolvedValue(
    venta.renglones.map((r, k) => ({
      id: `p${k}`,
      name: `Producto ${k}`,
      price: D(r.precio).div(100),
      sku: null,
      categoryId: 'c',
      soldByWeight: r.kg != null,
      category: { name: 'Categoría' },
    })),
  )
  prismaMock.modifier.findMany.mockResolvedValue(extras)
  prismaMock.discount.findMany.mockResolvedValue(
    venta.renglones.flatMap((r, k) => (r.descuento ? [delCatalogo(r.descuento, `d${k}`)] : [])),
  )
  const { itemsData } = await buildOrderItemsData(
    'venue-1',
    venta.renglones.map((r, k) => ({
      productId: `p${k}`,
      quantity: r.cantidad,
      modifierIds: (r.extras ?? []).map((_, j) => `m${k}-${j}`),
      ...(r.kg != null ? { weightQuantity: r.kg } : {}),
      ...(r.ajuste != null ? { adjustedUnitPrice: r.ajuste } : {}),
      ...(r.cortesia ? { isCortesia: true } : {}),
      ...(r.descuento ? { discountId: `d${k}` } : {}),
    })) as any,
    null,
    { horaDeLaVenta: new Date(), rechazarSiNoSeReconoce: false },
    undefined,
    { canCompItems: true, performedBy: 'staff-1', aprobacionDelDescuento: { por: 'staff-1' } } as any,
  )
  // La cortesía la valora después `crearVentaDeMostradorEnTx` como descuento de todo el renglón: queda en 0.
  const renglones = itemsData.map((x, k) => (venta.renglones[k].cortesia ? 0 : aCentavos(x.total) - aCentavos(x.discountAmount)))
  const neto = renglones.reduce((s, c) => s + c, 0)
  const descuentoDeCuenta = venta.cuenta ? Math.round(calculateDiscountPesos(delCatalogo(venta.cuenta), neto / 100) * 100) : 0
  return { renglones, descuentoDeCuenta, total: neto - descuentoDeCuenta }
}

const deCuenta = (c: Descuento & { base: number }) => Math.round(calculateDiscountPesos(delCatalogo(c), c.base / 100) * 100)
const deRenglon = (c: Descuento & { base: number }) => calculateDiscountCents(delCatalogo(c), c.base)

// ── Generador (semilla fija: dos corridas dan el mismo archivo) ──────────────────────────────────────────────────────────────────────
let semilla = 20261225
const azar = () => {
  semilla = (semilla + 0x6d2b79f5) | 0
  let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const ent = (a: number, b: number) => a + Math.floor(azar() * (b - a + 1))
const uno = <T>(xs: T[]) => xs[ent(0, xs.length - 1)]
const descuentoAlAzar = (): Descuento => {
  const tipo = uno<Descuento['tipo']>(['PERCENTAGE', 'PERCENTAGE', 'PERCENTAGE', 'FIXED_AMOUNT', 'COMP'])
  const valor =
    tipo === 'PERCENTAGE' ? uno([5, 10, 15, 20, 25, 33.33, 9.2, 12.5, 50, 80, 100]) : tipo === 'COMP' ? 100 : ent(100, 20000) / 100
  return { tipo, valor, ...(azar() < 0.2 ? { tope: ent(100, 5000) / 100 } : {}) }
}
const renglonAlAzar = (): Renglon => {
  const precio = ent(100, 60000)
  const kg = azar() < 0.2 ? ent(5, 4000) / 1000 : undefined
  return {
    precio,
    cantidad: kg == null ? ent(1, 4) : 1,
    ...(kg == null ? {} : { kg }),
    ...(azar() < 0.4 ? { extras: Array.from({ length: ent(1, 3) }, () => ent(0, 4000)) } : {}),
    ...(azar() < 0.2 ? { ajuste: ent(1, precio) } : {}),
    ...(azar() < 0.1 ? { cortesia: true } : {}),
    ...(azar() < 0.4 ? { descuento: descuentoAlAzar() } : {}),
  }
}

const cuentas: Cuentas = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'))
/** Las escritas a mano llevan nombre (ventas) o están antes de la marca; sólo lo demás se regenera. */
const A_MANO = 12

if (process.env.REGENERAR_CUENTAS) {
  it('regenera las cuentas al azar (las escritas a mano no se tocan)', async () => {
    const calculos = (calcula: (c: Descuento & { base: number }) => number) =>
      Array.from({ length: 150 }, () => {
        const c = { ...descuentoAlAzar(), base: ent(0, 200000) }
        return { ...c, espera: calcula(c) }
      })
    const ventas: Venta[] = []
    for (let i = 0; i < 150; i++) {
      const v = { renglones: Array.from({ length: ent(1, 5) }, renglonAlAzar), ...(azar() < 0.6 ? { cuenta: descuentoAlAzar() } : {}) }
      ventas.push({ ...v, espera: await comoElServidor(v) })
    }
    const nuevas = {
      ...cuentas,
      descuentoDeCuenta: [...cuentas.descuentoDeCuenta.slice(0, A_MANO), ...calculos(deCuenta)],
      descuentoDeRenglon: [...cuentas.descuentoDeRenglon.slice(0, A_MANO), ...calculos(deRenglon)],
      ventas: [...cuentas.ventas.filter(v => v.nombre), ...ventas],
    }
    const lista = (xs: unknown[]) => `[\n${xs.map(x => `    ${JSON.stringify(x)}`).join(',\n')}\n  ]`
    fs.writeFileSync(
      ARCHIVO,
      `{\n  "_leeme": ${lista(nuevas._leeme)},\n  "descuentoDeCuenta": ${lista(nuevas.descuentoDeCuenta)},\n  "descuentoDeRenglon": ${lista(nuevas.descuentoDeRenglon)},\n  "ventas": ${lista(nuevas.ventas)}\n}\n`,
    )
  })
} else {
  describe('cuentas de descuento compartidas con la tablet', () => {
    it('el archivo trae cuentas de verdad (uno vacío haría pasar todo)', () => {
      expect(cuentas.descuentoDeCuenta.length).toBeGreaterThan(100)
      expect(cuentas.descuentoDeRenglon.length).toBeGreaterThan(100)
      expect(cuentas.ventas.length).toBeGreaterThan(100)
      for (const llave of ['kg', 'extras', 'ajuste', 'cortesia', 'descuento'] as const)
        expect(cuentas.ventas.filter(v => v.renglones.some(r => r[llave] != null)).length).toBeGreaterThan(10)
    })

    // Sin esto, cada lado seguiría en verde con SU copia aunque ya no fueran las mismas cuentas.
    it('son las mismas cuentas que las de la tablet: si cambian, copia el archivo a ANDROID y la huella a las dos pruebas', () => {
      expect(crypto.createHash('sha256').update(fs.readFileSync(ARCHIVO)).digest('hex')).toBe(HUELLA_DE_LAS_CUENTAS)
    })

    it('descuento de toda la cuenta (la tablet, la terminal y las dos funciones del SERVIDOR)', () => {
      for (const c of cuentas.descuentoDeCuenta) {
        expect({ ...c, espera: deCuenta(c) }).toEqual(c)
        expect({ ...c, espera: calcularDescuentoExactoCents(delCatalogo(c), c.base) }).toEqual(c)
      }
    })

    it('descuento de un producto', () => {
      for (const c of cuentas.descuentoDeRenglon) expect({ ...c, espera: deRenglon(c) }).toEqual(c)
    })

    it('ventas completas: cada producto, el descuento de la cuenta y el total', async () => {
      for (const v of cuentas.ventas) expect({ ...v, espera: await comoElServidor(v) }).toEqual(v)
    })
  })
}
