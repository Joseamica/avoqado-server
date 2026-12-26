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
