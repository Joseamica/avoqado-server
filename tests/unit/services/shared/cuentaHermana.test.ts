// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
/**
 * hz:cf2c4372:D4. Una cuenta que ya se separó y su HERMANA, igual pero nunca separada: a las dos les pasa lo mismo después (productos,
 * cortesías, premios, descuentos, separar otra vez, juntar) y las dos cobran lo mismo, salvo el redondeo de cada fila. Con las funciones
 * reales, sin base. Larga, a mano: `CUENTAS_HERMANAS=8000 SEMILLA=7 npx jest --selectProjects=unit --testPathPattern cuentaHermana`.
 * Fuera a propósito, porque ahí separar SÍ cambia algo: (1) un descuento FIJO que ya no le cabe a NADIE de su cuenta (`noCabe`); (2) uno
 * fijo o un % con tope, junto a un premio en % o a una cortesía dada sin internet (`otraBase`): de centavos a unos pesos; (3) un % y un fijo
 * que juntos dejan un producto en $0, como un 99 % más un fijo (`lleno`); (4) IVA aparte y un producto rebajado casi al 100 %: 1 a 5 de cada
 * 8,000 cuentas no se dejan separar por un centavo de IVA (`noCuadra`).
 */
import { Prisma } from '@prisma/client'
import {
  aCentavos,
  basesDeLosPorcentajes,
  capacidadRestante,
  importesDeLasFilas,
  leerReparto,
  mismoReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  porcentajeEnCentavos,
  recorteDeFila,
  type FilaParaReparto,
  type RenglonParaReparto,
} from '@/services/shared/repartoDescuento'
import { sincronizarRepartos } from '@/services/shared/repartoDescuentoTx'
import { baseSinPaqueteDeLaCuenta } from '@/services/shared/baseSinPaqueteTx'
import { baseDelCargo, centavosDelCargoPartido } from '@/services/shared/cargoPorRenglones'
import { partirCargo, partirDescuento, type FilaCargo, type FilaDescuento } from '@/services/mobile/separarCuenta/partirAplicacion'
import { fundirPartesEnTx } from '@/services/mobile/separarCuenta/unirPartes'

type Fila = FilaDescuento & FilaParaReparto
type Cargo = FilaCargo & { id: string; aplicacionId: string | null; serviceChargeId: string }
type Renglon = RenglonParaReparto & { precio: number; conIva: boolean; iva: number }
type Cuenta = { renglones: Renglon[]; filas: Fila[]; cargo: Cargo; ivaAparte: boolean; descuento: number; iva: number }

const SEMILLAS = process.env.SEMILLA ? [Number(process.env.SEMILLA)] : [1, 7, 42]
const CUENTAS = Number(process.env.CUENTAS_HERMANAS ?? 700)
const azar = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0
  let t = Math.imul(s ^ (s >>> 15), 1 | s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const suma = (xs: number[]) => xs.reduce((s, x) => s + x, 0)
const vale = (c: { renglones: Renglon[] }) => suma(c.renglones.map(x => aCentavos(x.total)))

const fila = (id: string, type: string, value: number, amount: number, segundo: number, reparto: object, ivaAparte: boolean): Fila => ({
  id,
  type,
  value,
  amount: new Prisma.Decimal(amount),
  createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
  appliedToItemIds: [],
  taxReduction: new Prisma.Decimal(0),
  usoContado: false,
  aplicacionId: null,
  nacioEnOrderId: null,
  beneficiarioCustomerId: null,
  reparto: ivaAparte ? { ...reparto, reduceImpuesto: true } : reparto,
})

/** La transacción mínima que piden las funciones reales, sobre las filas de estas cuentas. */
function baseDeMentiras(filas: Fila[], cargos: Cargo[], cuenta: { contratoDePrecio: string; taxAmount: Prisma.Decimal }) {
  const f = new Map(filas.map(x => [x.id, { ...x }]))
  const c = new Map(cargos.map(x => [x.id, { ...x }]))
  const tabla = (m: Map<string, object>) => ({
    // La base devuelve siempre `Decimal`, aunque se le escriba un número.
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const pesos = ['amount', 'taxReduction']
        .filter(k => data[k] !== undefined)
        .map(k => [k, new Prisma.Decimal(String(data[k]))] as const)
      Object.assign(m.get(where.id)!, data, Object.fromEntries(pesos))
    },
    delete: async ({ where }: { where: { id: string } }) => void m.delete(where.id),
  })
  const order = {
    findUniqueOrThrow: async () => cuenta,
    update: async ({ data }: { data: { taxAmount: { increment: Prisma.Decimal } } }) =>
      void (cuenta.taxAmount = cuenta.taxAmount.plus(data.taxAmount.increment)),
  }
  return {
    tx: { order, orderDiscount: tabla(f), orderServiceCharge: tabla(c) } as never,
    filas: () => [...f.values()],
    cargos: () => [...c.values()],
  }
}

/** Una pasada del recálculo, como `recalculateOrderTotals`: los descuentos, su IVA y luego el servicio. */
async function recalcular(c: Omit<Cuenta, 'descuento' | 'iva'>): Promise<Cuenta> {
  const { montosRederivados, descuento } = importesDeLasFilas(c.renglones, c.filas)
  const restado = suma(c.filas.map(f => aCentavos(f.taxReduction)))
  const cuenta = {
    contratoDePrecio: c.ivaAparte ? 'IVA_APARTE' : 'IVA_INCLUIDO',
    taxAmount: new Prisma.Decimal(suma(c.renglones.map(x => x.iva)) - restado).div(100),
  }
  const db = baseDeMentiras(c.filas, [], cuenta)
  const { repartos } = await sincronizarRepartos(db.tx, 'x', { renglones: c.renglones, filas: c.filas, montosRederivados })
  const base = baseDelCargo(c.renglones, repartos.values())
  const renglones = c.cargo.renglones as Record<string, unknown> | null
  // Sin separar, el servicio sale de la cabecera (`baseDeCargos`); separado, de sus renglones.
  const cents = renglones
    ? centavosDelCargoPartido({ ...c.cargo, renglones }, base)
    : c.cargo.type === 'PERCENTAGE'
      ? porcentajeEnCentavos(Math.max(0, vale(c) - aCentavos(descuento)), c.cargo.value)
      : aCentavos(c.cargo.amount) // un fijo es de toda la cuenta: no cambia si cancelan o regalan un producto
  return {
    ...c,
    filas: db.filas(),
    descuento: aCentavos(descuento),
    iva: aCentavos(cuenta.taxAmount),
    cargo: { ...c.cargo, amount: new Prisma.Decimal(cents).div(100) },
  }
}
const paga = (c: Cuenta) => Math.max(0, vale(c) - c.descuento)
/** Lo que un descuento nuevo todavía puede rebajar: con un paquete de clases en la cuenta, sólo lo que no es paquete (hz:433063d4:D18). */
const libreDe = (c: Cuenta) =>
  c.renglones.some(y => y.creditPackId) ? Math.min(paga(c), baseSinPaqueteDeLaCuenta(c.renglones, c.filas)) : paga(c)

function separar(c: Cuenta, movidos: Set<string>): [Cuenta, Cuenta] {
  const base = baseDelCargo(
    c.renglones,
    c.filas.map(f => leerReparto(f.reparto)),
  )
  const bases = basesDeLosPorcentajes(c.renglones, c.filas)
  const tasas = Object.fromEntries(c.renglones.map(x => [x.id, x.iva > 0 ? 1600 : 0]))
  const partes = c.filas.map(f =>
    partirDescuento({ ...f, aplicacionId: f.aplicacionId ?? f.id }, movidos, tasas, bases.get(f.id), baseDelCargo(c.renglones, [])),
  )
  const cargo = partirCargo({ ...c.cargo, aplicacionId: c.cargo.aplicacionId ?? c.cargo.id }, base, movidos, new Set(Object.keys(base)))
  const lado = (cual: 'queda' | 'sale'): Cuenta => {
    const renglones = c.renglones.filter(r => movidos.has(r.id) === (cual === 'sale'))
    // La copia de cada fila es otra fila: su id cambia, su fecha no.
    const suya = (id: string) => (cual === 'sale' ? `${id}'` : id)
    const filas = partes.map(
      p =>
        ({
          ...p[cual],
          id: suya(p[cual].id),
          amount: new Prisma.Decimal(p[cual].amount),
          taxReduction: new Prisma.Decimal(p[cual].taxReduction),
        }) as unknown as Fila,
    )
    return {
      ...c,
      renglones,
      filas,
      cargo: { ...cargo[cual], id: suya(cargo[cual].id), amount: new Prisma.Decimal(cargo[cual].amount) } as unknown as Cargo,
      descuento: suma(filas.map(f => aCentavos(f.amount))),
      iva: suma(renglones.map(x => x.iva)) - suma(filas.map(f => aCentavos(f.taxReduction))),
    }
  }
  return [lado('queda'), lado('sale')]
}

/** «Juntar» con las funciones reales: las partes del origen se funden en las del destino y luego llegan sus productos. */
async function juntar(destino: Cuenta, origen: Cuenta) {
  const db = baseDeMentiras([...destino.filas, ...origen.filas], [destino.cargo, origen.cargo], {
    contratoDePrecio: '',
    taxAmount: new Prisma.Decimal(0),
  })
  const enCero = Object.fromEntries(destino.renglones.map(x => [x.id, 0]))
  const lados = {
    origen: { descuentos: origen.filas, cargos: [origen.cargo] },
    destino: { descuentos: destino.filas, cargos: [destino.cargo] },
    enCero,
  }
  await fundirPartesEnTx(db.tx, 'x', lados as never)
  return recalcular({ ...destino, renglones: [...destino.renglones, ...origen.renglones], filas: db.filas(), cargo: db.cargos()[0] })
}

const deApp = (f: Fila) => f.aplicacionId ?? f.id
/** Lo que dio la mesa es lo que quedó tras su primer recálculo (`applyOrderDiscountInTransaction`, D15). */
const conSuTope = (c: Cuenta, id: string): Cuenta => ({
  ...c,
  filas: c.filas.map(f =>
    f.id === id && Number(f.amount) < leerReparto(f.reparto)!.tope!
      ? { ...f, reparto: { ...(f.reparto as object), tope: Number(f.amount) } }
      : f,
  ),
})
/** Nunca separada: un % es un % de toda la cuenta (con el tope que le toca); un fijo, uno de toda la cuenta por lo que hoy descuentan sus partes. */
const comoEntera = (f: Fila, cents: number, ivaAparte: boolean): Fila => ({
  ...f,
  id: deApp(f),
  aplicacionId: null,
  amount: new Prisma.Decimal(cents).div(100),
  taxReduction: new Prisma.Decimal(0),
  reparto: {
    ...nuevoRepartoDeCuenta({ conPromociones: f.type !== 'PERCENTAGE', sobreLoRebajado: true, tope: leerReparto(f.reparto)?.tope ?? null }),
    ...(ivaAparte ? { reduceImpuesto: true } : {}),
  },
})
const hermanaDe = (c: Cuenta) =>
  recalcular({
    ...c,
    filas: c.filas.map(f => comoEntera(f, aCentavos(f.amount), c.ivaAparte)),
    cargo: { ...c.cargo, renglones: null, aplicacionId: null },
  })

type Paso = {
  nombre: string
  hacer: (c: Cuenta) => Omit<Cuenta, 'descuento' | 'iva'>
  dirigido?: true
  fijaSuTope?: string
}
const cambiar = (id: string, f: (x: Renglon) => Renglon) => (c: Cuenta) => ({
  ...c,
  renglones: c.renglones.map(x => (x.id === id ? f(x) : x)),
})
/** Antes de cancelar o regalar un producto, lo que cada fila le daba se recorta con la función real. */
const recortar = (id: string, seQueda: boolean) => (c: Cuenta) => ({
  ...c,
  filas: c.filas.flatMap(f => {
    const r = recorteDeFila(f, [{ id, discountAmount: 0, seQueda }])
    if (r.accion === 'NADA') return [f]
    if (r.accion === 'RETIRAR') return []
    const reduccion = r.reparto?.reduccionPorRenglon
    return [
      {
        ...f,
        amount: new Prisma.Decimal(r.amountCents).div(100),
        reparto: r.reparto ?? f.reparto,
        ...(reduccion ? { taxReduction: new Prisma.Decimal(suma(Object.values(reduccion))).div(100) } : {}),
      },
    ]
  }),
})
/** ¿A un fijo separado ya no le cabe todo en NADIE de su cuenta? (`amount` es lo que hoy reparte; lo guardado, lo que es de esta cuenta.) */
const noCabe = (c: Cuenta) =>
  c.filas.some(
    f =>
      f.aplicacionId &&
      f.type === 'FIXED_AMOUNT' &&
      suma(Object.values(leerReparto(f.reparto)!.guardadoPorRenglon!)) !== aCentavos(f.amount),
  )

/** Lo que el SERVIDOR deja separar (`sePuedePartir`): ni premios, cortesías o dirigidos, y cada fila repartida completa. */
const sePuedeSeparar = (c: Cuenta) =>
  c.renglones.length > 1 &&
  c.filas.every(f => {
    const reparto = leerReparto(f.reparto)!
    const dirigida = reparto.alcance === 'DIRIGIDO' || reparto.naceDePorcentaje || f.type === 'COMP'
    return (f.aplicacionId || !dirigida) && suma(Object.values(reparto.renglones)) === aCentavos(f.amount)
  })

/** Con un fijo o un tope, a qué producto le tocó cada peso cambia el IVA aparte cuando las tasas son distintas: ahí sólo se compara lo demás. */
const repartoAmbiguo = (c: Cuenta) =>
  c.filas.some(f => f.aplicacionId && (f.type === 'FIXED_AMOUNT' || leerReparto(f.reparto)?.tope !== undefined))

/**
 * El pedazo de un fijo separado se queda en sus productos (diseño); en la hermana se reparte también en los que llegaron después. Si hay un
 * combo, al premio en % le toca otra parte en él, y un % puesto DESPUÉS del premio sale de otra base: no se comparan. Igual la cortesía
 * dada sin internet, que sólo cubre lo que la caja veía: con un fijo o un % con tope separados, que se quedan en sus productos aunque lleguen
 * otros, a los que veía les queda otro lugar.
 */
const otraBase = (c: Cuenta) => {
  const premio = c.filas.find(f => leerReparto(f.reparto)?.naceDePorcentaje)
  const fijo = c.filas.some(f => f.aplicacionId && f.type === 'FIXED_AMOUNT')
  if (repartoAmbiguo(c) && c.filas.some(f => f.type === 'COMP')) return true
  return (
    !!premio &&
    fijo &&
    c.renglones.some(y => y.orderPromotionId) &&
    c.filas.some(f => !f.aplicacionId && f.type === 'PERCENTAGE' && f.createdAt! > premio.createdAt!)
  )
}

/**
 * ¿Un % y un fijo dejaron juntos un producto en $0? En la hermana el fijo se vuelve a repartir (llega otro, se cancela uno) y le deja lugar al
 * %, que da más; en la separada, lo que cada uno le dio a ese producto ya está guardado.
 */
const lleno = (c: Cuenta) => {
  const queda = capacidadRestante(c.renglones, c.filas)
  const leDa = (id: string, tipo: string) =>
    c.filas.some(f => f.type === tipo && !leerReparto(f.reparto)!.regalo && leerReparto(f.reparto)!.renglones[id] > 0)
  return c.renglones.some(y => queda.get(y.id) === 0 && leDa(y.id, 'PERCENTAGE') && leDa(y.id, 'FIXED_AMOUNT'))
}

const cuentas: Record<string, { veces: number; malas: number; peor: number; ejemplo: string }> = {}
let noCuadra = 0

async function unaCuenta(semilla: number, n: number) {
  const r = azar(semilla * 1_000_003 + n)
  const entero = (min: number, max: number) => min + Math.floor(r() * (max - min + 1))
  const uno = <T>(xs: T[]) => xs[entero(0, xs.length - 1)]
  const revueltos = (xs: Renglon[]) => xs.map(x => x.id).sort(() => r() - 0.5)
  const ivaAparte = r() < 0.25
  const conPrecio = (x: Omit<Renglon, 'total' | 'taxAmount' | 'iva'>): Renglon => {
    const iva = ivaAparte && x.conIva ? Math.round(x.precio * 0.16) : 0
    return { ...x, total: x.precio / 100, iva, taxAmount: iva / 100 }
  }
  const producto = (id: string) => {
    const combo = r() < 0.15
    const paquete = !combo && r() < 0.06
    return conPrecio({
      id,
      precio: r() < 0.15 ? entero(1, 60) : entero(100, 30000),
      discountAmount: 0,
      orderPromotionId: combo ? `combo-${id}` : null,
      creditPackId: paquete ? `paquete-${id}` : null,
      productId: `p-${id}`,
      product: { categoryId: null },
      isCortesia: false,
      conIva: r() < 0.7,
    })
  }
  // Un % de toda la cuenta no rebaja un combo; un fijo sí (founder, 11-dic-2026, «B»).
  const deCuenta = (tope: number | null = null) => nuevoRepartoDeCuenta({ conPromociones: false, sobreLoRebajado: true, tope })
  const fijo = () => nuevoRepartoDeCuenta({ conPromociones: true, sobreLoRebajado: true })
  const nuevaFila = (id: string, type: string, value: number, amount: number, segundo: number, reparto: object) =>
    fila(id, type, value, amount, segundo, reparto, ivaAparte)

  const renglones = Array.from({ length: entero(2, uno([4, 6, 12])) }, (_, i) => producto(`a${i}`))
  const sinCombos = suma(renglones.filter(x => !x.orderPromotionId && !x.creditPackId).map(x => x.precio))
  const topeAlAzar = (pct: number) => (r() < 0.15 ? Math.max(1, Math.round(((sinCombos * pct) / 10000) * (0.3 + r()))) : null)
  const filas: Fila[] = []
  const pct = (id: string, value: number, segundo: number) =>
    filas.push(nuevaFila(id, 'PERCENTAGE', value, 0, segundo, deCuenta(topeAlAzar(value))))
  if (r() < 0.7) pct('z', uno([5, 10, 12.5, 15, 50, 99]), 1)
  if (r() < 0.3) pct('y', uno([5, 10, 20]), 2)
  if (r() < 0.4) filas.push(nuevaFila('x', 'FIXED_AMOUNT', 0, Math.floor(sinCombos / uno([5, 10, 20])) / 100, entero(0, 1) ? 3 : 0, fijo()))
  const valor = uno([5, 10, 12, 15])
  // Una de cada cinco, con el servicio en pesos (R2, hz:14c40593:D4). Sin gastar azar: las demás cuentas son las de siempre.
  const enPesos = n % 5 === 0
  const cargo = {
    id: 's',
    aplicacionId: null,
    serviceChargeId: 'regla',
    type: enPesos ? 'FIXED_AMOUNT' : 'PERCENTAGE',
    value: valor,
    amount: enPesos ? valor : 0,
    renglones: null,
  }
  const original = await recalcular({ renglones, filas, cargo, ivaAparte })
  if (!sePuedeSeparar(original) || paga(original) === 0) return

  let k = 0
  const unPaso = (c: Cuenta, lado: string, deLaCuenta: boolean): Paso => {
    k++
    const id = `${lado}${k}`
    const regalado = (y: Renglon) => c.filas.some(f => leerReparto(f.reparto)?.regalo && leerReparto(f.reparto)?.renglones[y.id])
    const x = uno(c.renglones)
    const libre = uno(c.renglones.filter(y => !y.orderPromotionId && !y.creditPackId && !y.isCortesia && aCentavos(y.total) > 0).concat(x))
    const cortesias = c.renglones.filter(y => y.isCortesia)
    const deMas = r() < 0.3 ? 40 : 1
    const opciones: Paso[] = [
      {
        nombre: 'agregar productos',
        hacer: (nuevos => (cta: Cuenta) => ({ ...cta, renglones: [...cta.renglones, ...nuevos] }))(
          Array.from({ length: entero(1, 3) }, (_, i) => producto(`n${id}-${i}`)),
        ),
      },
      {
        nombre: 'cambia la cantidad de un producto',
        hacer: (por =>
          cambiar(x.id, y => (y.isCortesia || regalado(x) ? y : conPrecio({ ...y, precio: Math.max(1, Math.round(y.precio * por)) }))))(
          uno([2, 3, 0.5]),
        ),
      },
    ]
    if (c.renglones.length > 1) {
      opciones.push({
        nombre: 'cancelar un producto',
        hacer: cta => ({ ...recortar(x.id, false)(cta), renglones: cta.renglones.filter(y => y.id !== x.id) }),
      })
    }
    if (!libre.isCortesia && !libre.orderPromotionId && !libre.creditPackId && aCentavos(libre.total) > 0) {
      opciones.push({
        nombre: 'cortesía de un producto',
        hacer: cta =>
          cambiar(libre.id, y => ({ ...y, isCortesia: true, total: 0, iva: 0, taxAmount: 0 }))(recortar(libre.id, true)(cta) as Cuenta),
      })
      const p = uno([10, 25, 50])
      const monto = porcentajeEnCentavos(aCentavos(libre.total), p) / 100
      const ambito = { productos: [libre.productId!], categorias: [] }
      opciones.push({
        nombre: 'un % a un solo producto',
        dirigido: true,
        hacer: cta => ({
          ...cta,
          filas: [
            ...cta.filas,
            nuevaFila(
              `d${id}`,
              'PERCENTAGE',
              p,
              monto,
              10 + k,
              nuevoRepartoDirigido(monto, { [libre.id]: Number(libre.total) }, { espejo: false, ambito }),
            ),
          ],
        }),
      })
      // Dos veces el mismo, no: una pieza que ya está en $0 no se regala.
      if (!regalado(libre))
        opciones.push({
          nombre: 'premio: producto gratis',
          dirigido: true,
          hacer: cta => ({
            ...cta,
            filas: [
              ...cta.filas,
              nuevaFila(
                `g${id}`,
                'FIXED_AMOUNT',
                0,
                Number(libre.total),
                10 + k,
                nuevoRepartoDirigido(libre.total, { [libre.id]: Number(libre.total) }, { espejo: false, regalo: true }),
              ),
            ],
          }),
        })
    }
    if (cortesias.length > 0) {
      const y = uno(cortesias)
      // Tres veces: sólo se puede si antes se dio una, y es de lo que más mueve un fijo separado.
      const quitarla: Paso = { nombre: 'quitar la cortesía', hacer: cambiar(y.id, z => conPrecio({ ...z, isCortesia: false })) }
      opciones.push(quitarla, quitarla, quitarla)
    }
    if (deLaCuenta) {
      const p = uno([5, 10, 20, 50])
      const vistos = c.renglones.filter(y => !y.isCortesia && !y.creditPackId && r() < 0.7)
      const topeDeLaMesa = Math.max(1, Math.round(paga(c) * uno([0.1, 0.3, 0.6, 2])))
      const da = (cta: Cuenta) => Math.min(topeDeLaMesa, libreDe(cta), suma(vistos.map(y => aCentavos(y.total)))) / 100
      const cortesiaDeLaCola: Paso[] =
        da(c) <= 0
          ? []
          : [
              {
                nombre: 'cortesía con tope dada sin internet',
                dirigido: true,
                fijaSuTope: `c${id}`,
                hacer: cta => ({
                  ...cta,
                  filas: [
                    ...cta.filas,
                    nuevaFila(
                      `c${id}`,
                      'COMP',
                      0,
                      da(cta),
                      10 + k,
                      nuevoRepartoDeCuenta({ conPromociones: true, base: vistos.map(y => y.id), guardaLoQueCabe: true, tope: da(cta) }),
                    ),
                  ],
                }),
              },
            ]
      opciones.push(
        {
          nombre: 'otro % de toda la cuenta',
          hacer: cta => ({ ...cta, filas: [...cta.filas, nuevaFila(`q${id}`, 'PERCENTAGE', p, 0, 10 + k, deCuenta())] }),
        },
        {
          nombre: 'un fijo de toda la cuenta',
          hacer: (m => (cta: Cuenta) => ({ ...cta, filas: [...cta.filas, nuevaFila(`f${id}`, 'FIXED_AMOUNT', 0, m, 10 + k, fijo())] }))(
            Math.max(1, Math.min(entero(1, 2000), Math.floor(libreDe(c) / 5 / deMas))) / 100,
          ),
        },
        // La cortesía con tope que llega de la cola (hz:a3cf9914:D15): sólo lo que la caja veía, y nunca más de lo que dio.
        ...cortesiaDeLaCola,
        // El premio en % se calcula sobre lo que falta por pagar en CADA cuenta.
        {
          nombre: 'premio en %',
          dirigido: true,
          hacer: cta => ({
            ...cta,
            filas: [
              ...cta.filas,
              nuevaFila(
                `p${id}`,
                'FIXED_AMOUNT',
                0,
                porcentajeEnCentavos(libreDe(cta), p) / 100,
                10 + k,
                nuevoRepartoDeCuenta({ conPromociones: true, naceDePorcentaje: true }),
              ),
            ],
          }),
        },
      )
      if (c.filas.length > 0) {
        const f = uno(c.filas)
        opciones.push({
          nombre: `quitar un descuento ${f.type === 'PERCENTAGE' ? 'de %' : 'fijo'}`,
          hacer: cta => ({ ...cta, filas: cta.filas.filter(g => deApp(g) !== deApp(f)) }),
        })
      }
    }
    return uno(opciones)
  }

  const hechos: string[] = []
  let dirigida = false
  // Para el resto del recorrido: lo que se puso entonces (un premio, una cortesía, lo guardado al separar) ya salió de otra base.
  let fuera = false
  const comparar = (nombre: string, a: Cuenta, b: Cuenta, exacto = false) => {
    fuera ||= otraBase(a) || lleno(a) || lleno(b)
    if (!exacto && fuera) return
    const c = (cuentas[nombre] ??= { veces: 0, malas: 0, peor: 0, ejemplo: '' })
    c.veces++
    const margen = exacto ? 0 : a.filas.length + 1
    const difs: Array<[number, number]> = [
      [paga(a) - paga(b), margen],
      [aCentavos(a.cargo.amount) - aCentavos(b.cargo.amount), exacto ? 0 : 2],
      [!exacto && repartoAmbiguo(a) ? 0 : a.iva - b.iva, exacto ? 0 : margen + 1],
    ]
    const peor = difs
      .filter(([d, m]) => Math.abs(d) > m)
      .map(([d]) => d)
      .sort((x, y) => Math.abs(y) - Math.abs(x))[0]
    if (peor === undefined) return
    c.malas++
    if (Math.abs(peor) > Math.abs(c.peor)) {
      const texto = {
        semilla,
        n,
        difs: difs.map(([d]) => d),
        productos: original.renglones.map(x => [x.id, x.precio, !!x.orderPromotionId, x.iva]),
        descuentos: original.filas.map(f => [f.id, f.type, Number(f.value), Number(f.amount), leerReparto(f.reparto)?.tope]),
        servicio: cargo.value,
        pasos: hechos,
      }
      Object.assign(c, { peor, ejemplo: JSON.stringify(texto) })
    }
  }
  /** El mismo paso a la parte y a su hermana; `null` si un fijo separado ya no cabe. */
  const pasar = async (paso: Paso, a: Cuenta, b: Cuenta | null): Promise<[Cuenta, Cuenta | null] | null> => {
    hechos.push(paso.nombre)
    dirigida ||= !!paso.dirigido
    const pasada = async (c: Cuenta) => {
      const quedo = await recalcular(paso.hacer(c))
      return paso.fijaSuTope ? conSuTope(quedo, paso.fijaSuTope) : quedo
    }
    const parte = await pasada(a)
    // De 1 a 2 y otra vez a 1: la parte queda como estaba, también lo que guarda, o «Deshacer separación» diría que la cuenta cambió.
    if (paso.nombre === 'cambia la cantidad de un producto') {
      const { filas } = await recalcular({ ...parte, renglones: a.renglones })
      const igual = filas.every((f, i) => mismoReparto(leerReparto(f.reparto), leerReparto(a.filas[i].reparto)))
      comparar('7 · cambiar una cantidad y regresarla (exacto)', igual ? a : { ...a, descuento: a.descuento + 1 }, a, true)
    }
    if (noCabe(parte)) {
      // Volver a separarla así tampoco mueve nada: lo que hoy no cabe se guarda entre los que les falta (`partirDescuento`).
      if (sePuedeSeparar(parte)) {
        const otros = revueltos(parte.renglones)
        if (!(await exactas(parte, separar(parte, new Set(otros.slice(0, entero(1, otros.length - 1))))))) noCuadra++
      }
      return null
    }
    return [parte, b && (await pasada(b))]
  }

  /** Al separar, las dos juntas son la de antes al centavo; y cada una, recalculada recién separada, no mueve nada. */
  const exactas = async (antes: Cuenta, partes: [Cuenta, Cuenta]) => {
    const [q, s] = await Promise.all(partes.map(recalcular))
    // IVA aparte y un producto rebajado casi al 100 %: el centavo de IVA no cabe en su mitad y el SERVIDOR no separa (SEPARAR_NO_CUADRA).
    if (q.iva + s.iva !== antes.iva) return false
    const juntas = {
      ...antes,
      descuento: vale(antes) - paga(q) - paga(s),
      iva: q.iva + s.iva,
      cargo: { ...antes.cargo, amount: new Prisma.Decimal(aCentavos(q.cargo.amount) + aCentavos(s.cargo.amount)).div(100) },
    }
    comparar('0 · las dos suman la de antes (exacto)', juntas, antes, true)
    const quietas = [q, s].every(
      (x, i) => JSON.stringify(x.filas.map(f => f.reparto)) === JSON.stringify(partes[i].filas.map(f => f.reparto)),
    )
    comparar(
      '0 · recalcular recién separada no mueve nada (exacto)',
      quietas ? antes : { ...antes, descuento: antes.descuento + 1 },
      antes,
      true,
    )
    return true
  }

  const ids = revueltos(renglones)
  let [queda, sale] = separar(original, new Set(ids.slice(0, entero(1, ids.length - 1))))
  if (!(await exactas(original, [queda, sale]))) return void noCuadra++
  if (noCabe(queda) || noCabe(sale)) return
  if (r() < 0.5) {
    let a = uno([queda, sale])
    let b: Cuenta = await hermanaDe(a)
    comparar('1 · recién separada', a, b)
    for (let p = 0; p < entero(1, 4); p++) {
      if (sePuedeSeparar(a) && r() < 0.2) {
        hechos.push('separar otra vez')
        const otros = revueltos(a.renglones)
        const dos = separar(a, new Set(otros.slice(0, entero(1, otros.length - 1))))
        if (!(await exactas(a, dos))) return void noCuadra++
        // Con el pedazo de un fijo de por medio, un % puesto después no le da a cada producto su % exacto (se reparte por lo que queda):
        // unos centavos quedan en una cuenta y no en la otra. Juntas suman lo mismo, y es lo que se comprueba arriba.
        if (a.filas.some(f => f.aplicacionId && f.type === 'FIXED_AMOUNT')) return
        a = uno(dos)
        b = await hermanaDe(a)
        comparar('3 · separada otra vez, con cambios en medio', a, b)
        continue
      }
      const paso = unPaso(a, 'u', true)
      const par = await pasar(paso, a, b)
      if (!par) return
      ;[a, b] = par as [Cuenta, Cuenta]
      comparar(hechos.length === 1 ? `2 · ${paso.nombre}` : `4 · varios pasos, el último: ${paso.nombre}`, a, b)
    }
    return
  }
  for (let p = entero(0, 2); p > 0; p--) {
    const par = await pasar(unPaso(queda, 'q', false), queda, null)
    if (!par) return
    queda = par[0]
  }
  const dirigidaEnDestino = dirigida
  dirigida = false
  for (let p = entero(0, 2); p > 0; p--) {
    const par = await pasar(unPaso(sale, 's', false), sale, null)
    if (!par) return
    sale = par[0]
  }
  if (dirigida) return // un descuento a un producto en la cuenta que llega: «Fusionar» lo rechaza
  let a = await juntar(queda, sale)
  if (noCabe(a)) return
  // Su hermana: la de antes, con el tope entero, y cada fijo por lo que hoy descuentan sus dos partes.
  let b = await recalcular({
    ...a,
    filas: a.filas.map(f => (f.aplicacionId ? comoEntera(f, aCentavos(f.amount), ivaAparte) : f)),
    // Un servicio en pesos vuelve completo, cancelen lo que cancelen en medio.
    cargo: { ...a.cargo, renglones: null, aplicacionId: null, ...(enPesos ? { amount: original.cargo.amount } : {}) },
  })
  comparar(
    `5 · juntar ${hechos.length === 0 ? 'sin cambios' : 'con cambios'}${dirigidaEnDestino ? ' y un descuento a un producto' : ''}`,
    a,
    b,
  )
  for (let p = entero(0, 2); p > 0; p--) {
    const paso = unPaso(a, 'j', true)
    const par = await pasar(paso, a, b)
    if (!par) return
    ;[a, b] = par as [Cuenta, Cuenta]
    comparar(`6 · después de juntar: ${paso.nombre}`, a, b)
  }
}

/** Lo que le puede pasar a una cuenta (`unPaso`). */
const PASOS = [
  'agregar productos',
  'cambia la cantidad de un producto',
  'cancelar un producto',
  'cortesía de un producto',
  'quitar la cortesía',
  'un % a un solo producto',
  'premio: producto gratis',
  'otro % de toda la cuenta',
  'un fijo de toda la cuenta',
  'cortesía con tope dada sin internet',
  'premio en %',
  'quitar un descuento de %',
  'quitar un descuento fijo',
]
const RECORRIDOS = [
  '0 · las dos suman la de antes (exacto)',
  '0 · recalcular recién separada no mueve nada (exacto)',
  '1 · recién separada',
  // Quitar una cortesía nunca es lo primero que pasa: antes hay que darla.
  ...PASOS.filter(p => p !== 'quitar la cortesía').map(p => `2 · ${p}`),
  '3 · separada otra vez, con cambios en medio',
  ...PASOS.map(p => `4 · varios pasos, el último: ${p}`),
  '5 · juntar sin cambios',
  '5 · juntar con cambios',
  '5 · juntar con cambios y un descuento a un producto',
  ...PASOS.map(p => `6 · después de juntar: ${p}`),
  '7 · cambiar una cantidad y regresarla (exacto)',
]

it('una cuenta separada cobra lo mismo que su hermana sin separar, les pase lo que les pase', async () => {
  for (const semilla of SEMILLAS) for (let n = 0; n < CUENTAS; n++) await unaCuenta(semilla, n)
  const malas = Object.entries(cuentas).filter(([, c]) => c.malas > 0)
  expect(malas.map(([nombre, c]) => `${nombre}: ${c.malas} de ${c.veces}, la peor ${c.peor}¢ · ${c.ejemplo}`)).toEqual([])
  // El azar sí ejercita cada recorrido, y casi ninguna cuenta se queda sin comparar por el centavo de IVA.
  expect(RECORRIDOS.filter(nombre => (cuentas[nombre]?.veces ?? 0) < 10)).toEqual([])
  expect(noCuadra).toBeLessThanOrEqual((SEMILLAS.length * CUENTAS) / 1000)
}, 900_000)

it('IVA aparte: una parte que no restó IVA al separar no se queda con el que restó en un estado anterior', async () => {
  const producto = (id: string, conIva: boolean): Renglon => ({
    id,
    precio: 10000,
    total: 100,
    discountAmount: 0,
    orderPromotionId: null,
    creditPackId: null,
    productId: `p-${id}`,
    product: { categoryId: null },
    isCortesia: false,
    conIva,
    iva: conIva ? 1600 : 0,
    taxAmount: conIva ? 16 : 0,
  })
  const [vino, agua, pan, queso] = [producto('a', true), producto('b', false), producto('c', false), producto('d', true)]
  const diez = fila('z', 'PERCENTAGE', 10, 0, 1, nuevoRepartoDeCuenta({ conPromociones: false }), true)
  const premio = { espejo: false, regalo: true }
  const gratis = fila('g', 'FIXED_AMOUNT', 0, 100, 2, nuevoRepartoDirigido(100, { a: 100 }, premio), true)
  const cargo = {
    id: 's',
    aplicacionId: null,
    serviceChargeId: 'regla',
    type: 'PERCENTAGE',
    value: 10,
    amount: 0,
    renglones: null,
  } as unknown as Cargo

  // Lo único con IVA está en cortesía cuando se separa el pan: ninguna de las dos partes restó IVA.
  const enCortesia = { ...vino, isCortesia: true, total: 0, iva: 0, taxAmount: 0 }
  const [mesa] = separar(await recalcular({ renglones: [enCortesia, agua, pan], filas: [diez], cargo, ivaAparte: true }), new Set(['c']))
  const pasos = [await recalcular({ ...mesa, renglones: [vino, agua] })] // le quitan la cortesía
  pasos.push(await recalcular({ ...pasos[0], filas: [...pasos[0].filas, gratis] })) // y sale gratis por un premio
  pasos.push(await recalcular({ ...pasos[1], renglones: [vino, agua, queso] })) // llega otro de $100 + $16
  expect(pasos.map(c => c.iva)).toEqual([1440, 0, 1440])
})
