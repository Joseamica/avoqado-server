// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
/**
 * Partir una aplicación (R6-4): un descuento de cuenta o un cargo por servicio se parte entre la cuenta que se queda y la que se separa
 * con los centavos que cada producto ya tenía; nunca se recalcula ni se mueve a otro producto. Puro: sin base ni reloj.
 * Caso de prueba: Mesa 4, 6 comensales = Tacos $120 + Refresco $40 + Pozole $90; cupón 10 %, servicio 10 %; se separan Refresco y Pozole.
 */
import { Prisma } from '@prisma/client'
import { partirCargo, partirDescuento } from '@/services/mobile/separarCuenta/partirAplicacion'
import type { CentavosDelCargo } from '@/services/shared/cargoPorRenglones'
import { leerReparto } from '@/services/shared/repartoDescuento'

const centavos = (pesos: number) => Math.round(pesos * 100)
const suma = (m: Record<string, number>) => Object.values(m).reduce((s, c) => s + c, 0)
const sumaDelCargo = (m: CentavosDelCargo) => Object.values(m).reduce((s, x) => s + x.cents, 0)

/** El cupón MESA10 de la Mesa 4: −$12 Tacos, −$4 Refresco, −$9 Pozole. */
const cupon = (extra: Record<string, unknown> = {}) => ({
  id: 'dsc1',
  orderId: 'ord1',
  name: 'MESA10',
  type: 'PERCENTAGE',
  value: 10,
  amount: 25,
  taxReduction: 0,
  appliedToItemIds: [] as string[],
  usoContado: true,
  aplicacionId: 'dsc1' as string | null,
  nacioEnOrderId: 'ord1' as string | null,
  beneficiarioCustomerId: 'cus1' as string | null,
  reparto: {
    v: 1,
    alcance: 'CUENTA',
    conPromociones: false,
    espejo: false,
    renglones: { tacos: 1200, refresco: 400, pozole: 900 },
    sobreLoRebajado: true,
  } as unknown,
  ...extra,
})

/** El servicio automático 10 % desde 6 personas, sobre lo ya descontado: 10.80 + 3.60 + 8.10. */
const servicio = (extra: Record<string, unknown> = {}) => ({
  id: 'osc1',
  orderId: 'ord1',
  serviceChargeId: 'sc1' as string | null,
  name: 'Servicio 10 % desde 6 personas',
  type: 'PERCENTAGE',
  value: 10,
  amount: 22.5,
  taxable: true,
  isAutomatic: true,
  appliedById: 'staff1' as string | null,
  aplicacionId: null as string | null,
  renglones: null as unknown,
  ...extra,
})
const base = { tacos: 10800, refresco: 3600, pozole: 8100 }
const sale = new Set(['refresco', 'pozole'])

describe('partirDescuento — el cupón de la Mesa 4', () => {
  it('Mesa 4: el cupón queda 12 en la original y 4+9 en la nueva', () => {
    const { queda, sale: nueva } = partirDescuento(cupon(), sale, { tacos: 1600, refresco: 1600, pozole: 1600 })
    expect(queda.amount).toBe(12)
    expect(nueva.amount).toBe(13)
    expect(queda.reparto.renglones).toEqual({ tacos: 1200 })
    expect(nueva.reparto.renglones).toEqual({ refresco: 400, pozole: 900 })
  })

  it('cada parte queda DIRIGIDA, sin ámbito ni base, y guarda lo que cabe; el cupón sigue siendo el mismo (nombre, %, tipo)', () => {
    const { queda, sale: nueva } = partirDescuento(cupon(), sale, {})
    for (const parte of [queda, nueva]) {
      expect(parte.reparto).toMatchObject({ v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, guardaLoQueCabe: true })
      expect(parte.reparto).not.toHaveProperty('base')
      expect(parte.reparto).not.toHaveProperty('ambito')
      expect(parte.reparto).not.toHaveProperty('sobreLoRebajado')
      expect(parte).toMatchObject({ name: 'MESA10', type: 'PERCENTAGE', value: 10, orderId: 'ord1' })
      // Lo que se escribe tiene que poder leerse tal cual.
      expect(leerReparto(parte.reparto)).toEqual(parte.reparto)
    }
  })

  it('el uso contado no viaja a la parte que sale (lo decide la Task 5); la que se queda conserva el de la original', () => {
    const { queda, sale: nueva } = partirDescuento(cupon({ usoContado: true }), sale, {})
    expect(queda.usoContado).toBe(true)
    expect(nueva.usoContado).toBe(false)
    expect(partirDescuento(cupon({ usoContado: false }), sale, {}).queda.usoContado).toBe(false)
  })

  it('los productos con el descuento (appliedToItemIds) se reparten entre las partes; vacío sigue vacío', () => {
    const conLista = partirDescuento(cupon({ appliedToItemIds: ['tacos', 'refresco', 'pozole'] }), sale, {})
    expect(conLista.queda.appliedToItemIds).toEqual(['tacos'])
    expect(conLista.sale.appliedToItemIds).toEqual(['refresco', 'pozole'])
    const vacia = partirDescuento(cupon(), sale, {})
    expect(vacia.queda.appliedToItemIds).toEqual([])
    expect(vacia.sale.appliedToItemIds).toEqual([])
  })

  it('no toca la fila que recibe', () => {
    const original = cupon()
    const copia = JSON.parse(JSON.stringify(original))
    partirDescuento(original, sale, { tacos: 1600 })
    expect(original).toEqual(copia)
  })

  it('una parte sin productos del descuento queda en $0 (una parte en $0 no cuenta, lo decide quien lee)', () => {
    const { queda, sale: nueva } = partirDescuento(cupon(), new Set(['tacos', 'refresco', 'pozole']), {})
    expect(queda.amount).toBe(0)
    expect(queda.reparto.renglones).toEqual({})
    expect(nueva.amount).toBe(25)
  })

  it('con un reparto que no se lee, o que no suma lo que dice el importe, no inventa nada: lanza', () => {
    expect(() => partirDescuento(cupon({ reparto: null }), sale, {})).toThrow(/reparto/)
    expect(() => partirDescuento(cupon({ amount: 26 }), sale, {})).toThrow(/centavo/)
  })
})

describe('partirDescuento — el IVA que el descuento restó (IVA aparte)', () => {
  // Tacos $120.30 + Pozole $120.30, IVA 19.25 c/u, cupón 10 % ⇒ −12.03 c/u; la reducción registrada es 3.85 (un redondeo por fila).
  const ivaAparte = (extra: Record<string, unknown> = {}) =>
    cupon({
      amount: 24.06,
      taxReduction: 3.85,
      reparto: {
        v: 1,
        alcance: 'CUENTA',
        conPromociones: false,
        espejo: false,
        renglones: { tacos: 1203, pozole: 1203 },
        reduceImpuesto: true,
        sobreLoRebajado: true,
      },
      ...extra,
    })

  it('IVA aparte: 385 se parte 193/192', () => {
    const { queda, sale: nueva } = partirDescuento(ivaAparte(), new Set(['pozole']), { tacos: 1600, pozole: 1600 })
    expect(queda.taxReduction).toBe(1.93)
    expect(nueva.taxReduction).toBe(1.92)
    expect(queda.reparto.reduccionPorRenglon).toEqual({ tacos: 193 })
    expect(nueva.reparto.reduccionPorRenglon).toEqual({ pozole: 192 })
    // La marca de D16 viaja con las dos partes.
    expect(queda.reparto.reduceImpuesto).toBe(true)
    expect(nueva.reparto.reduceImpuesto).toBe(true)
  })

  it('el centavo que sobra va al primero de los renglones de la ORIGINAL (el orden de las tasas), no al que se mueve', () => {
    const alReves = partirDescuento(ivaAparte(), new Set(['pozole']), { pozole: 1600, tacos: 1600 })
    expect(alReves.queda.taxReduction).toBe(1.92)
    expect(alReves.sale.taxReduction).toBe(1.93)
  })

  it('un producto sin IVA (tasa 0) no se lleva reducción', () => {
    const { queda, sale: nueva } = partirDescuento(ivaAparte(), new Set(['pozole']), { tacos: 1600, pozole: 0 })
    expect(queda.taxReduction).toBe(3.85)
    expect(nueva.taxReduction).toBe(0)
  })

  it('sin reducción de IVA no escribe ningún mapa', () => {
    const { queda, sale: nueva } = partirDescuento(cupon(), sale, { tacos: 1600, refresco: 1600, pozole: 1600 })
    expect(queda.taxReduction).toBe(0)
    expect(queda.reparto).not.toHaveProperty('reduccionPorRenglon')
    expect(nueva.reparto).not.toHaveProperty('reduccionPorRenglon')
  })

  it('volver a separar parte los centavos guardados', () => {
    // Con las tasas de hoy, repartir de nuevo mandaría todo a «b»: lo guardado manda y sale exactamente 97/96.
    const guardada = cupon({
      amount: 10,
      taxReduction: 1.93,
      reparto: {
        v: 1,
        alcance: 'DIRIGIDO',
        conPromociones: null,
        espejo: false,
        renglones: { a: 500, b: 500 },
        guardaLoQueCabe: true,
        reduccionPorRenglon: { a: 97, b: 96 },
      },
    })
    const { queda, sale: nueva } = partirDescuento(guardada, new Set(['b']), { a: 0, b: 1600 })
    expect(queda.reparto.reduccionPorRenglon).toEqual({ a: 97 })
    expect(nueva.reparto.reduccionPorRenglon).toEqual({ b: 96 })
    expect(queda.taxReduction).toBe(0.97)
    expect(nueva.taxReduction).toBe(0.96)
    expect(queda.amount).toBe(5)
    expect(nueva.amount).toBe(5)
  })
})

describe('partirDescuento — el tope en pesos', () => {
  const topes = (tope: number, vale?: Record<string, number>, movidos: ReadonlySet<string> = sale) => {
    const fila = cupon({ reparto: { ...(cupon().reparto as object), tope } })
    const partes = partirDescuento(fila, movidos, {}, null, vale)
    return [partes.queda.reparto.tope, partes.sale.reparto.tope] as [number, number]
  }

  it('cada parte lleva lo que ya usa más lo que sobra según lo que vale cada cuenta', () => {
    const vale = { tacos: 12000, refresco: 4000, pozole: 9000 }
    expect(topes(30, vale)).toEqual([14.4, 15.6])
    expect(topes(100, { ...vale, combo: 10000 }, new Set(['combo']))).toEqual([78.57, 21.43]) // la nueva no había usado nada
    expect(topes(100, {})).toEqual([87, 13]) // nadie cobra: lo que sobra se queda en la original
  })

  it('Σ = el tope, con cualquier separación (300 casos)', () => {
    const azar = mulberry32(61)
    for (let caso = 0; caso < 300; caso++) {
      const vale = Object.fromEntries(['tacos', 'refresco', 'pozole', 'combo'].map(id => [id, Math.floor(azar() * 30000)] as const))
      const tope = (2500 + Math.floor(azar() * 20000)) / 100
      const movidos = new Set(Object.keys(vale).filter(() => azar() < 0.5))
      const [queda, seVa] = topes(tope, vale, movidos)
      expect(centavos(queda) + centavos(seVa)).toBe(centavos(tope))
    }
  })
})

describe('partirDescuento — lo guardado de cada renglón y hasta cuándo vale', () => {
  // El chicle de 3¢ no recibió ni un centavo del 10 %: se guarda con 0 y con lo que le quedaba.
  const bases = { tacos: 12000, refresco: 4000, pozole: 9000, chicle: 3 }

  it('un %: cada renglón se va con sus centavos y con lo que le quedaba cuando se los dieron', () => {
    const { queda, sale: nueva } = partirDescuento(cupon(), sale, {}, bases)
    expect(queda.reparto).toMatchObject({
      guardadoPorRenglon: { tacos: 1200, chicle: 0 },
      basePorRenglon: { tacos: 12000, chicle: 3 },
    })
    expect(nueva.reparto).toMatchObject({
      guardadoPorRenglon: { refresco: 400, pozole: 900 },
      basePorRenglon: { refresco: 4000, pozole: 9000 },
    })
    for (const parte of [queda, nueva]) expect(leerReparto(parte.reparto)).toEqual(parte.reparto)
  })

  it('volver a separar un % guarda lo de HOY con lo que HOY le queda; un 0 sin base sigue sin ella', () => {
    // El Pozole trae ya otro 50 %: hoy lleva 450, no 900. El Postre es de la cuenta a la que llegó esta parte (`fundirPartesEnTx`).
    const parte = cupon({
      amount: 8.5,
      reparto: {
        ...(cupon().reparto as object),
        alcance: 'DIRIGIDO',
        conPromociones: null,
        renglones: { refresco: 400, pozole: 450, postre: 0 },
        guardadoPorRenglon: { refresco: 400, pozole: 900, postre: 0 },
        basePorRenglon: { refresco: 4000, pozole: 9000 },
      },
    })
    const { queda, sale: nueva } = partirDescuento(parte, new Set(['pozole']), {}, { refresco: 4000, pozole: 4500, postre: 5000 })
    expect(queda.reparto).toMatchObject({ guardadoPorRenglon: { refresco: 400, postre: 0 }, basePorRenglon: { refresco: 4000 } })
    expect(queda.reparto.basePorRenglon).not.toHaveProperty('postre')
    expect(nueva.reparto).toMatchObject({ guardadoPorRenglon: { pozole: 450 }, basePorRenglon: { pozole: 4500 } })
  })

  it('un fijo no guarda base y conserva lo que tenía al separar, aunque hoy le quepa menos', () => {
    const fijo = cupon({
      type: 'FIXED_AMOUNT',
      value: 25,
      amount: 20.5,
      reparto: {
        ...(cupon().reparto as object),
        alcance: 'DIRIGIDO',
        conPromociones: null,
        renglones: { tacos: 1200, refresco: 400, pozole: 450 },
        guardadoPorRenglon: { tacos: 1200, refresco: 400, pozole: 900 },
      },
    })
    const { queda, sale: nueva } = partirDescuento(fijo, sale, {}, null)
    expect(nueva.amount).toBe(8.5)
    expect(nueva.reparto.guardadoPorRenglon).toEqual({ refresco: 400, pozole: 900 })
    for (const parte of [queda, nueva]) expect(parte.reparto).not.toHaveProperty('basePorRenglon')
  })

  // hz:14c40593:D4: lo que un producto dejó libre ya lo lleva otro de esa cuenta; partir lo de entonces lo contaría dos veces.
  it('volver a separar un fijo parte lo de HOY, más lo que hoy no cabe entre los que les falta: Σ = lo guardado de antes', () => {
    const fijo = (renglones: Record<string, number>, guardadoPorRenglon: Record<string, number>, mas: object = {}) =>
      cupon({
        type: 'FIXED_AMOUNT',
        amount: suma(renglones) / 100,
        reparto: { ...(cupon().reparto as object), alcance: 'DIRIGIDO', conPromociones: null, renglones, guardadoPorRenglon, ...mas },
      })
    const partes = (f: ReturnType<typeof fijo>) => {
      const { queda, sale: nueva } = partirDescuento(f, new Set(['pozole']), {}, null)
      return [queda, nueva].map(p => p.reparto)
    }
    // Cancelaron el Refresco: sus $4 ya los lleva el Pozole, con su IVA.
    const [tacos, pozole] = partes(
      fijo(
        { tacos: 1200, pozole: 1300 },
        { tacos: 1200, refresco: 400, pozole: 900 },
        {
          reduccionPorRenglon: { tacos: 0, pozole: 0 },
          reduccionGuardadaPorRenglon: { tacos: 192, refresco: 64, pozole: 144 },
        },
      ),
    )
    expect([tacos.guardadoPorRenglon, pozole.guardadoPorRenglon]).toMatchObject([{ tacos: 1200 }, { pozole: 1300 }])
    expect(suma({ ...tacos.guardadoPorRenglon, ...pozole.guardadoPorRenglon })).toBe(2500)
    expect(pozole.reduccionGuardadaPorRenglon).toEqual({ pozole: 0 }) // la de hoy, no los 144 que iban con $9
    // Al Pozole sólo le caben $5: de los $8 que no caben, la mitad le falta a él y la otra era del que ya no está.
    // Con lo que no cabe se guarda también el IVA que restaba, para cuando vuelva a caber.
    const iva = {
      reduccionPorRenglon: { agua: 0, pozole: 0 },
      reduccionGuardadaPorRenglon: { agua: 16, refresco: 64, pozole: 144 },
    }
    const [queda, sinLugar] = partes(fijo({ agua: 100, pozole: 500 }, { agua: 100, refresco: 400, pozole: 900 }, iva))
    expect([queda.guardadoPorRenglon, sinLugar.guardadoPorRenglon]).toEqual([{ agua: 100, refresco: 400 }, { pozole: 900 }])
    expect([queda.reduccionGuardadaPorRenglon, sinLugar.reduccionGuardadaPorRenglon]).toEqual([{ agua: 0, refresco: 64 }, { pozole: 144 }])
  })

  it('las dos partes recuerdan si el descuento incluía combos, también al volver a separar', () => {
    const conCombos = cupon({ reparto: { ...(cupon().reparto as object), conPromociones: true } })
    const { queda, sale: nueva } = partirDescuento(conCombos, sale, {})
    expect([queda.reparto, nueva.reparto]).toMatchObject([{ conCombos: true }, { conCombos: true }])
    expect(partirDescuento(nueva, new Set(['pozole']), {}).sale.reparto).toMatchObject({ conCombos: true })
    expect(partirDescuento(cupon(), sale, {}).sale.reparto).not.toHaveProperty('conCombos')
  })
})

describe('partirDescuento — la identidad de la aplicación viaja con las dos partes', () => {
  it('volver a partir conserva aplicacionId, nacioEnOrderId y beneficiarioCustomerId, también null', () => {
    const conDatos = partirDescuento(cupon({ aplicacionId: 'apl1', nacioEnOrderId: 'ordX', beneficiarioCustomerId: 'cusY' }), sale, {})
    for (const parte of [conDatos.queda, conDatos.sale]) {
      expect(parte).toMatchObject({ aplicacionId: 'apl1', nacioEnOrderId: 'ordX', beneficiarioCustomerId: 'cusY' })
    }
    // «Sin clienta» y «sin cuenta de origen» son valores guardados, no huecos que alguien rellene.
    const sinNada = partirDescuento(cupon({ aplicacionId: 'apl1', nacioEnOrderId: null, beneficiarioCustomerId: null }), sale, {})
    for (const parte of [sinNada.queda, sinNada.sale]) {
      expect(parte.aplicacionId).toBe('apl1')
      expect(parte.nacioEnOrderId).toBeNull()
      expect(parte.beneficiarioCustomerId).toBeNull()
    }
    // Una fila de antes (sin aplicacionId) sigue sin él: quien separa la primera vez lo escribe ANTES de partir.
    const deAntes = partirDescuento(cupon({ aplicacionId: null, nacioEnOrderId: null, beneficiarioCustomerId: null }), sale, {})
    expect(deAntes.queda.aplicacionId).toBeNull()
    expect(deAntes.sale.aplicacionId).toBeNull()
  })
})

describe('partirCargo — el servicio automático de la Mesa 4', () => {
  it('Mesa 4: el servicio queda 10.80 y 3.60+8.10, y sigue siendo PERCENTAGE con value 10', () => {
    const { queda, sale: nueva } = partirCargo(servicio(), base, sale)
    expect(queda.amount).toBe(10.8)
    expect(nueva.amount).toBe(11.7)
    // Cada renglón guarda sus centavos y lo que valía entonces.
    expect(queda.renglones).toEqual({ tacos: { cents: 1080, base: 10800 } })
    expect(nueva.renglones).toEqual({ refresco: { cents: 360, base: 3600 }, pozole: { cents: 810, base: 8100 } })
    for (const parte of [queda, nueva]) {
      expect(parte.type).toBe('PERCENTAGE') // Task 6c: lo que se agregue después lleva este %
      expect(parte.value).toBe(10)
    }
  })

  it('un cargo con taxable false deja las dos partes con taxable false', () => {
    const { queda, sale: nueva } = partirCargo(servicio({ taxable: false }), base, sale)
    expect(queda.taxable).toBe(false)
    expect(nueva.taxable).toBe(false)
  })

  it('conserva appliedById y serviceChargeId (y el nombre, si es automático y la identidad de la aplicación)', () => {
    const { queda, sale: nueva } = partirCargo(servicio({ aplicacionId: 'apl9' }), base, sale)
    for (const parte of [queda, nueva]) {
      expect(parte).toMatchObject({
        appliedById: 'staff1',
        serviceChargeId: 'sc1',
        isAutomatic: true,
        name: 'Servicio 10 % desde 6 personas',
        aplicacionId: 'apl9',
      })
    }
    // Y «sin quien lo aplicó» y «sin regla del catálogo» también se conservan.
    const sinNada = partirCargo(servicio({ appliedById: null, serviceChargeId: null }), base, sale)
    expect(sinNada.queda.appliedById).toBeNull()
    expect(sinNada.sale.serviceChargeId).toBeNull()
  })

  it('volver a partir un cargo que ya tiene renglones parte esos centavos; no recalcula con la base de hoy', () => {
    const yaPartido = servicio({
      type: 'FIXED_AMOUNT',
      amount: 11.7,
      aplicacionId: 'apl9',
      renglones: { refresco: { cents: 360, base: null }, pozole: { cents: 810, base: null } },
    })
    const { queda, sale: nueva } = partirCargo(yaPartido, { refresco: 1, pozole: 99999 }, new Set(['pozole']))
    expect(queda.renglones).toEqual({ refresco: { cents: 360, base: null } })
    expect(nueva.renglones).toEqual({ pozole: { cents: 810, base: null } })
    expect(queda.amount).toBe(3.6)
    expect(nueva.amount).toBe(8.1)
    expect(queda.value).toBe(10)
  })

  it('un servicio en pesos: lo del Refresco cancelado o en cortesía lo ponen los demás según su base, y las dos partes suman lo de antes', () => {
    const yaPartido = servicio({
      type: 'FIXED_AMOUNT',
      amount: 26,
      aplicacionId: 'apl9',
      renglones: { refresco: { cents: 800, base: null }, pozole: { cents: 1800, base: null } },
    })
    // Hoy cobran el Pozole ($90) y un Agua de $30 que llegó después: los $8 van $6 y $2.
    const hoy = { pozole: 9000, agua: 3000 }
    const { queda, sale: nueva } = partirCargo(yaPartido, hoy, new Set(['agua']), new Set(Object.keys(hoy)))
    expect(queda).toMatchObject({ amount: 24, renglones: { pozole: { cents: 2400, base: null } } })
    expect(nueva).toMatchObject({ amount: 2, renglones: { agua: { cents: 200, base: null } } })
    // Con todo en cortesía no hay a quién pasárselo: se queda donde estaba.
    const nadie = partirCargo(yaPartido, {}, new Set(['pozole']), new Set())
    expect([nadie.queda.amount, nadie.sale.amount]).toEqual([8, 18])
  })

  it('un cargo cuyos renglones no suman su importe, o no se leen, no se parte: lanza', () => {
    expect(() => partirCargo(servicio({ amount: 12, renglones: { tacos: { cents: 1080, base: 10800 } } }), base, sale)).toThrow(/centavo/)
    const ilegibles = [{ tacos: 1080 }, { tacos: { cents: 10.5, base: 10800 } }, { tacos: { cents: 1080 } }, { tacos: null }, ['tacos']]
    for (const renglones of ilegibles) expect(() => partirCargo(servicio({ renglones }), base, sale)).toThrow(/no se pueden leer/)
    expect(() => partirCargo(servicio(), {}, sale)).toThrow(/base/)
  })

  it('acepta el importe como Decimal, como llega de Prisma, y devuelve números', () => {
    const { queda, sale: nueva } = partirCargo(servicio({ amount: new Prisma.Decimal('22.50') }), base, sale)
    expect(queda.amount).toBe(10.8)
    expect(nueva.amount).toBe(11.7)
  })
})

/** Generador con semilla: la misma corrida, los mismos 500 casos. */
function mulberry32(semilla: number) {
  let a = semilla
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('propiedad: la suma de las partes es la fila de antes', () => {
  it('la suma de las partes es la fila de antes, al centavo, con 1 a 20 renglones al azar (descuento, 500 casos)', () => {
    for (let caso = 0; caso < 500; caso++) {
      const azar = mulberry32(caso + 1)
      const n = 1 + Math.floor(azar() * 20)
      const ids = Array.from({ length: n }, (_, i) => `r${i}`)
      const renglones = Object.fromEntries(ids.map(id => [id, Math.floor(azar() * 6000)]))
      const total = suma(renglones)
      const tasas = Object.fromEntries(ids.map(id => [id, [0, 800, 1600][Math.floor(azar() * 3)]]))
      const conMapa = azar() < 0.5
      let reduccion = Math.floor(azar() * (total * 0.16 + 1))
      let mapa: Record<string, number> | undefined
      if (conMapa) {
        mapa = Object.fromEntries(ids.map(id => [id, Math.floor(azar() * 500)]))
        reduccion = suma(mapa)
      }
      const movidos = new Set(ids.filter(() => azar() < 0.5))
      const lista = ids.filter(() => azar() < 0.7)
      const fila = cupon({
        amount: total / 100,
        taxReduction: reduccion / 100,
        appliedToItemIds: lista,
        reparto: {
          v: 1,
          alcance: 'CUENTA',
          conPromociones: false,
          espejo: false,
          renglones,
          ...(mapa ? { reduccionPorRenglon: mapa } : {}),
        },
      })

      const { queda, sale: nueva } = partirDescuento(fila, movidos, tasas)

      expect(centavos(queda.amount) + centavos(nueva.amount)).toBe(total)
      expect(centavos(queda.taxReduction) + centavos(nueva.taxReduction)).toBe(reduccion)
      // Cada renglón está en una sola parte, con los centavos que tenía; ninguno se pierde ni se duplica.
      expect(Object.keys(queda.reparto.renglones).some(id => movidos.has(id))).toBe(false)
      expect(Object.keys(nueva.reparto.renglones).every(id => movidos.has(id))).toBe(true)
      expect({ ...queda.reparto.renglones, ...nueva.reparto.renglones }).toEqual(renglones)
      expect(centavos(queda.amount)).toBe(suma(queda.reparto.renglones))
      expect(centavos(nueva.amount)).toBe(suma(nueva.reparto.renglones))
      expect([...queda.appliedToItemIds, ...nueva.appliedToItemIds].sort()).toEqual([...lista].sort())
      // El IVA: cada parte lo suma de sus renglones, y lo guardado manda sobre lo que dirían las tasas.
      const reducidos = { ...queda.reparto.reduccionPorRenglon, ...nueva.reparto.reduccionPorRenglon }
      expect(centavos(queda.taxReduction)).toBe(suma(queda.reparto.reduccionPorRenglon ?? {}))
      expect(centavos(nueva.taxReduction)).toBe(suma(nueva.reparto.reduccionPorRenglon ?? {}))
      if (mapa) {
        expect(reducidos).toEqual(mapa)
      } else if (reduccion > 0 && ids.some(id => renglones[id] * tasas[id] > 0)) {
        for (const id of ids) if (renglones[id] * tasas[id] === 0) expect(reducidos[id] ?? 0).toBe(0)
      }
      // Lo que sale de aquí tiene que poder leerse y escribirse tal cual.
      expect(leerReparto(queda.reparto)).toEqual(queda.reparto)
      expect(leerReparto(nueva.reparto)).toEqual(nueva.reparto)
    }
  })

  it('y lo mismo con un cargo por servicio (500 casos): las partes suman el importe de antes y cada parte suma sus renglones', () => {
    for (let caso = 0; caso < 500; caso++) {
      const azar = mulberry32(10_000 + caso)
      const n = 1 + Math.floor(azar() * 20)
      const ids = Array.from({ length: n }, (_, i) => `r${i}`)
      const baseCents = Object.fromEntries(ids.map(id => [id, Math.floor(azar() * 9000)]))
      const importe = Math.floor(azar() * 5000)
      const movidos = new Set(ids.filter(() => azar() < 0.5))
      const { queda, sale: nueva } = partirCargo(
        servicio({ amount: importe / 100, type: azar() < 0.5 ? 'PERCENTAGE' : 'FIXED_AMOUNT' }),
        baseCents,
        movidos,
      )

      expect(centavos(queda.amount) + centavos(nueva.amount)).toBe(importe)
      expect(centavos(queda.amount)).toBe(sumaDelCargo(queda.renglones))
      expect(centavos(nueva.amount)).toBe(sumaDelCargo(nueva.renglones))
      expect(Object.keys(queda.renglones).some(id => movidos.has(id))).toBe(false)
      expect(Object.keys(nueva.renglones).every(id => movidos.has(id))).toBe(true)
      // Un producto sin base no se lleva servicio, salvo que ninguno tenga base (entonces el primero se lleva todo).
      if (ids.some(id => baseCents[id] > 0)) {
        for (const id of ids) if (baseCents[id] === 0) expect({ ...queda.renglones, ...nueva.renglones }[id]?.cents ?? 0).toBe(0)
      }
      // Y volver a partir lo ya partido da exactamente las mismas piezas: nada se recalcula.
      const otraVez = partirCargo(nueva, {}, new Set(ids))
      expect(otraVez.sale.renglones).toEqual(nueva.renglones)
      expect(centavos(otraVez.sale.amount)).toBe(centavos(nueva.amount))
      expect(otraVez.queda.amount).toBe(0)
    }
  })
})
