/**
 * hz:801a9cf9:D2: una devolución por productos que se pagó entre varios cobros de la misma cuenta. Puras, en centavos enteros. La vista
 * previa y el escritor llaman a las DOS: lo que se enseña es lo que se escribe.
 */
import { BadRequestError } from '@/errors/AppError'

export interface CobroQueAporta {
  paymentId: string
  /** Lo que todavía se le puede devolver, de venta y de propina. */
  ventaCents: number
  propinaCents: number
}

export interface ParteDeLaDevolucion {
  paymentId: string
  saleCents: number
  tipCents: number
}

/** Una cuenta con más cobros que esto no se reparte desde una pantalla. */
const TOPE_DE_PARTES = 50
/** Ocho tarjetas en una cuenta ya es rarísimo; con más de éstas sólo se prueban las primeras (2^12 combinaciones). */
const TOPE_DE_PIEZAS = 12
const centavos = (valor: unknown): valor is number => Number.isSafeInteger(valor) && (valor as number) >= 0

/** Las `parts` del cuerpo de la petición: lo que la persona vio y confirmó. Ausentes, la devolución de siempre. */
export function partesDeLaPeticion(parts: unknown): ParteDeLaDevolucion[] | undefined {
  if (parts === undefined || parts === null) return undefined
  const validas =
    Array.isArray(parts) &&
    parts.length > 0 &&
    parts.length <= TOPE_DE_PARTES &&
    parts.every(
      p => p && typeof p.paymentId === 'string' && p.paymentId && centavos(p.saleCents) && p.saleCents > 0 && centavos(p.tipCents),
    ) &&
    new Set(parts.map(p => p.paymentId)).size === parts.length
  if (!validas) throw new BadRequestError('parts debe traer cada cobro una vez, con saleCents y tipCents en centavos enteros')
  return (parts as ParteDeLaDevolucion[]).map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents }))
}

/** Los `covers` del cuerpo: las devoluciones de la terminal que la persona dijo que fueron por estos productos. Ausentes, ninguna. */
export function cubiertasDeLaPeticion(covers: unknown): string[] | undefined {
  if (covers === undefined || covers === null) return undefined
  if (!Array.isArray(covers) || covers.length > TOPE_DE_PARTES || !covers.every(id => typeof id === 'string' && id))
    throw new BadRequestError('covers debe traer los ids de las devoluciones de la terminal')
  return [...new Set(covers as string[])]
}

/**
 * Cuáles de estas piezas (una tarjeta de la terminal por abrir, o algo que la terminal ya devolvió) sirven para lo elegido: las que están
 * en ALGÚN grupo que no pasa de lo que falta y deja a los otros cobros un resto que sí pueden dar. Cubrirlo exacto sólo sirve si con eso
 * se devolvió la venta entera: si no, no quedaría ninguna fila donde anotar el producto.
 */
export function piezasQueSirven<T extends { cents: number; porAbrir: boolean }>(p: {
  faltaCents: number
  /** Lo que pueden dar los demás cobros. */
  otrosCents: number
  /** La venta que le queda por devolver a toda la cuenta. */
  quedaCents: number
  piezas: T[]
}): Set<T> {
  const piezas = p.piezas.slice(0, TOPE_DE_PIEZAS)
  const sirven = new Set<T>()
  for (let grupo = 1; grupo < 1 << piezas.length; grupo++) {
    const suyas = piezas.filter((_, i) => grupo & (1 << i))
    const resto = p.faltaCents - suyas.reduce((suma, x) => suma + x.cents, 0)
    const queda = p.quedaCents - suyas.reduce((suma, x) => suma + (x.porAbrir ? x.cents : 0), 0)
    if (resto > 0 ? resto <= p.otrosCents : resto === 0 && queda === 0) for (const x of suyas) sirven.add(x)
  }
  return sirven
}

/**
 * De qué cobro sale cada peso: cada uno hasta lo que le queda, en el orden en que vienen (quien llama pone primero el cobro abierto y
 * quita los que no pueden aportar). La propina es la que le queda a cada cobro tocado. `faltanCents` > 0: no alcanzan.
 */
export function repartirDevolucion(
  ventaCents: number,
  conPropina: boolean,
  cobros: CobroQueAporta[],
): { parts: ParteDeLaDevolucion[]; faltanCents: number } {
  const parts: ParteDeLaDevolucion[] = []
  let faltanCents = ventaCents
  for (const c of cobros) {
    const saleCents = Math.min(faltanCents, Math.max(0, c.ventaCents))
    if (saleCents === 0) continue
    parts.push({ paymentId: c.paymentId, saleCents, tipCents: conPropina ? Math.max(0, c.propinaCents) : 0 })
    faltanCents -= saleCents
  }
  return { parts, faltanCents }
}

/**
 * Qué renglones dice cada fila REFUND (`ventaPorFila`, en su orden). La cantidad del renglón va completa en la fila donde cae su primer
 * centavo y las demás llevan 0: regresa UNA vez al inventario y cuenta una vez. En cada fila, Σ (producto + servicio) = su venta.
 */
export function repartirRenglones<T extends { quantity: number; amountCents: number; amount: number; serviceChargeCents?: number }>(
  renglones: T[],
  ventaPorFila: number[],
): T[][] {
  const deRenglones = renglones.reduce((s, r) => s + r.amountCents + (r.serviceChargeCents ?? 0), 0)
  if (ventaPorFila.length === 0 || deRenglones !== ventaPorFila.reduce((s, c) => s + c, 0)) {
    throw new Error(`REFUND_SPLIT_MISMATCH: los productos suman ${deRenglones} centavos y las filas ${ventaPorFila.join(' + ')}`)
  }
  const filas: T[][] = ventaPorFila.map(() => [])
  let fila = 0
  let cabe = ventaPorFila[0]
  for (const renglon of renglones) {
    let { quantity, amountCents: producto, serviceChargeCents: servicio = 0 } = renglon
    do {
      while (cabe === 0 && producto + servicio > 0) cabe = ventaPorFila[++fila]
      const amountCents = Math.min(producto, cabe)
      const serviceChargeCents = Math.min(servicio, cabe - amountCents)
      const { serviceChargeCents: _suyo, ...resto } = renglon
      filas[fila].push({
        ...resto,
        quantity,
        amountCents,
        amount: amountCents / 100,
        ...(serviceChargeCents > 0 ? { serviceChargeCents } : {}),
      } as T)
      quantity = 0
      producto -= amountCents
      servicio -= serviceChargeCents
      cabe -= amountCents + serviceChargeCents
    } while (producto + servicio > 0)
  }
  return filas
}

/**
 * Los renglones de cada fila cuando la terminal ya regresó `cubiertoCents` de ellos. Cada fila sigue sumando SU venta; lo cubierto se anota
 * aparte (`coveredCents`, y su servicio), en la primera fila donde aparece el producto, junto con su cantidad.
 */
export function cubrirRenglones<
  T extends { orderItemId: string; quantity: number; amountCents: number; amount: number; serviceChargeCents?: number },
>(
  renglones: T[],
  ventaPorFila: number[],
  cubiertoCents: number,
): Array<Array<T & { coveredCents?: number; coveredServiceCents?: number }>> {
  if (cubiertoCents === 0) return repartirRenglones(renglones, ventaPorFila)
  const conCubierto = repartirRenglones(renglones, [...ventaPorFila, cubiertoCents])
  const cubiertos = conCubierto[ventaPorFila.length]
  const filas: Array<Array<T & { coveredCents?: number; coveredServiceCents?: number }>> = conCubierto.slice(0, -1)
  for (const { orderItemId, quantity, amountCents, serviceChargeCents, ...resto } of cubiertos) {
    const cubierto = { coveredCents: amountCents, ...(serviceChargeCents ? { coveredServiceCents: serviceChargeCents } : {}) }
    const suya = filas.flat().find(r => r.orderItemId === orderItemId)
    if (suya) Object.assign(suya, { quantity: suya.quantity + quantity, ...cubierto })
    else filas[filas.length - 1].push({ ...(resto as unknown as T), orderItemId, quantity, amountCents: 0, amount: 0, ...cubierto })
  }
  return filas
}
