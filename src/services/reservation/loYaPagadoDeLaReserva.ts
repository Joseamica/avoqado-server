/**
 * Los servicios de una reserva que ya se pagaron con créditos de paquete, para que la cuenta del check-in no los vuelva a cobrar
 * (hz:fefa11b6:D20, bloque 0a).
 *
 * Antes, `createOrderFromReservation` abría la cuenta a precio de lista aunque la clienta hubiera pagado la clase con créditos: salía
 * en «Sin cobrar» y la caja podía cobrarla dos veces. Ahora los lugares pagados con créditos entran en $0 con la nota «Pagada con
 * paquete» y los demás a su precio. Si un servicio tiene lugares de los dos tipos (p. ej. la reserva pasó de 1 a 2 personas después
 * del canje, Codex 0-r3), se parte en dos renglones, y CADA renglón lleva los extras de SUS lugares (precio × sus lugares, la misma
 * forma que el renglón entero de siempre): inventario, ingresos y factura leen cada extra una vez por lugar (Codex 0-r2 #8). Los
 * extras se siguen cobrando. La cuenta sigue ABIERTA aunque quede en $0: se le puede agregar un consumo, deshacer la llegada no deja
 * una venta, y el turno y el cobro corren como siempre (Codex 0-r1 #4-#6, #9).
 *
 * Créditos = el NETO, por las clases que paga cada saldo, de los movimientos de ESTA reserva: canjes (`REDEEM`, cantidad negativa)
 * menos devoluciones positivas (`REFUND` > 0; un `REFUND` de 0 es sólo la marca de una cancelación tardía). Un pase Ilimitado deja el
 * mismo `REDEEM −1` y se trata igual. 🔴 Nunca se leen los saldos (`remainingQuantity`, `originalQuantity`): en un Ilimitado valen
 * 99,999 por dentro.
 * No se depende de `creditPackItemId` (puede ser null). Un canje ya hecho cubre aunque después marquen la compra «reembolsada»: esa
 * marca sólo anula lo que quedaba (`refundPurchase`).
 *
 * El depósito en línea NO se aplica aquí: aplicarlo bien pide registrarlo como pago de la cuenta (forma «aplicación de anticipos»),
 * no como precio rebajado (perdería extras y comisiones a precio de lista; Codex 0-r1 #1, #7, #14). Va a la deuda.
 */
import { Prisma } from '@prisma/client'
import { clasesDe, OTRAS_IDS } from '@/services/credits/coberturaDelSaldo'
import { MARCA_DE_RESERVA, reservaDeSuMarca } from './reservationPrepaymentPredicates'

export const NOTA_PAGADA_CON_PAQUETE = 'Pagada con paquete'

/**
 * hz:15ec4b14:D22 · La cuenta de una cita que su paquete pagó completa y a la que nadie le agregó nada. Sigue abierta en $0 a propósito
 * (arriba), pero no le falta nada: la caja no la enseña entre las «Abiertas», no frena el «Cierre del día» y nadie la tiene que cerrar a mano,
 * igual que «Cuentas por cobrar» de la terminal. Con un producto agregado (se reconoce por su marca: la nota también la escribe quien
 * atiende), un extra (también gratis), un servicio que descuenta inventario (sale de las existencias al cerrarla), un pago o una mesa que
 * liberar, es una cuenta como cualquier otra. 🔴 Su gemela en SQL es [SQL_NO_ES_CITA_YA_PAGADA]: se cambian juntas y una prueba las compara.
 */
export const ES_CITA_YA_PAGADA = {
  AND: [
    { reservationId: { not: null }, tableId: null, status: 'PENDING', paymentStatus: 'PENDING', total: 0 },
    { payments: { none: {} } },
    { items: { some: { removedAt: null } } },
    {
      items: {
        none: {
          removedAt: null,
          OR: [
            { notes: null },
            { notes: { not: NOTA_PAGADA_CON_PAQUETE } },
            { externalId: null },
            { externalId: { not: { startsWith: MARCA_DE_RESERVA } } },
            { product: { trackInventory: true } },
            { modifiers: { some: {} } },
          ],
        },
      },
    },
  ],
} satisfies Prisma.OrderWhereInput

/** Lo contrario. Trae la llave `NOT`: con otro `NOT` al lado, va dentro de `AND`. */
export const NO_ES_CITA_YA_PAGADA = { NOT: ES_CITA_YA_PAGADA } satisfies Prisma.OrderWhereInput

/** De estas cuentas, las de una cita ya pagada con su paquete. No consulta si ninguna puede serlo. */
export async function citasYaPagadas(
  db: Prisma.TransactionClient,
  venueId: string,
  cuentas: { id: string; reservationId?: string | null; total: Prisma.Decimal | number }[],
): Promise<Set<string>> {
  const ids = cuentas.filter(c => c.reservationId && Number(c.total) === 0).map(c => c.id)
  if (ids.length === 0) return new Set()
  const pagadas = await db.order.findMany({
    where: { id: { in: ids }, venueId, ...ES_CITA_YA_PAGADA },
    select: { id: true },
    take: ids.length,
  })
  return new Set(pagadas.map(o => o.id))
}

/** ¿La cuenta que se abrió al llegar a esta cita ya la pagó su paquete? */
export const laPagoSuPaquete = async (db: Prisma.TransactionClient, venueId: string, reservationId: string): Promise<boolean> =>
  (await db.order.count({ where: { venueId, reservationId, ...ES_CITA_YA_PAGADA } })) > 0

/** [NO_ES_CITA_YA_PAGADA] para una consulta con el alias `o` sobre "Order": la baja de la clienta y los casos de dinero. */
export const SQL_NO_ES_CITA_YA_PAGADA = Prisma.sql`NOT (
  o."reservationId" IS NOT NULL AND o."tableId" IS NULL AND o."status" = 'PENDING' AND o."paymentStatus" = 'PENDING' AND o."total" = 0
  AND NOT EXISTS (SELECT 1 FROM "Payment" pg WHERE pg."orderId" = o.id)
  AND EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."orderId" = o.id AND oi."removedAt" IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM "OrderItem" oi LEFT JOIN "Product" pr ON pr.id = oi."productId"
    WHERE oi."orderId" = o.id AND oi."removedAt" IS NULL
      AND (oi."notes" IS DISTINCT FROM ${NOTA_PAGADA_CON_PAQUETE} OR oi."externalId" IS NULL OR NOT starts_with(oi."externalId", ${MARCA_DE_RESERVA})
        OR pr."trackInventory" OR EXISTS (SELECT 1 FROM "OrderItemModifier" oim WHERE oim."orderItemId" = oi.id))))`

/** Una reserva tiene pocos movimientos (uno por servicio y lugar, más su devolución); el tope sólo cuida la consulta. */
const TOPE_DE_MOVIMIENTOS = 200

/** La llave son las clases que paga el saldo, ordenadas y unidas con «|»; con una sola, su id. */
export async function creditosDeLaReserva(
  tx: Prisma.TransactionClient,
  args: { venueId: string; reservationId: string },
): Promise<Map<string, number>> {
  const movimientos = await tx.creditTransaction.findMany({
    where: { venueId: args.venueId, reservationId: args.reservationId, type: { in: ['REDEEM', 'REFUND'] } },
    select: { type: true, quantity: true, creditItemBalance: { select: { productId: true, ...OTRAS_IDS } } },
    take: TOPE_DE_MOVIMIENTOS,
  })
  const porClases = new Map<string, number>()
  for (const m of movimientos) {
    const gastados = m.type === 'REDEEM' ? Math.abs(m.quantity) : m.quantity > 0 ? -m.quantity : 0
    const clave = clasesDe(m.creditItemBalance).sort().join('|')
    porClases.set(clave, (porClases.get(clave) ?? 0) + gastados)
  }
  for (const [clave, n] of porClases) if (n <= 0) porClases.delete(clave)
  return porClases
}

/** Un tramo de lugares de un servicio: `pagado` = esos lugares ya los pagó un crédito. */
export type Tramo = { quantity: number; pagado: boolean }

/**
 * Los tramos de cada servicio (por su posición en la reserva): primero los lugares pagados con créditos, luego los demás. Sin créditos
 * es un solo tramo con todos los lugares, igual que antes. Los créditos de un saldo se gastan una vez aunque el servicio se repita.
 *
 * Se reparten persona por persona, en el orden de la cita. Un saldo puede pagar varios servicios (hz:cf6cbc51:D5): si ya se gastó en uno
 * que también paga otro saldo, ése se pasa al otro. Así nunca queda por cobrar algo que los créditos alcanzaban a pagar.
 */
export function tramosPorCreditos(productIds: string[], lugares: number, creditos: Map<string, number>): Tramo[][] {
  const saldos = [...creditos].map(([clave, cantidad]) => ({ cubre: clave.split('|'), cantidad }))
  const quedan = saldos.map(c => c.cantidad)
  const uso = saldos.map(() => productIds.map(() => 0)) // uso[c][s]: lugares del servicio s que paga el saldo c
  const pagados = productIds.map(() => 0)
  const pagar = (s: number, vistos: Set<number>): boolean => {
    for (const [c, saldo] of saldos.entries()) {
      if (vistos.has(c) || !saldo.cubre.includes(productIds[s])) continue
      vistos.add(c)
      if (quedan[c] > 0) {
        quedan[c]--
        uso[c][s]++
        return true
      }
      const otro = uso[c].findIndex((n, o) => n > 0 && o !== s && pagar(o, vistos)) // ese servicio se pasa a otro saldo
      if (otro >= 0) {
        uso[c][otro]--
        uso[c][s]++
        return true
      }
    }
    return false
  }
  for (let lugar = 0; lugar < lugares; lugar++) for (let s = 0; s < productIds.length; s++) if (pagar(s, new Set())) pagados[s]++

  return pagados.map(n => {
    const tramos: Tramo[] = []
    if (n > 0) tramos.push({ quantity: n, pagado: true })
    if (lugares - n > 0) tramos.push({ quantity: lugares - n, pagado: false })
    return tramos
  })
}

/** Los servicios de la reserva, en su orden: la lista de varios servicios o, si no hay, el servicio suelto. */
export function productIdsDeLaReserva(r: { productIds: string[] | null; productId: string | null }): string[] {
  return r.productIds && r.productIds.length > 0 ? r.productIds : r.productId ? [r.productId] : []
}

/**
 * hz:nube0000:na59c6c6 · ¿La cuenta trae EXACTAMENTE lo que hoy reserva su cita (cada servicio, por sus lugares), en los renglones con que
 * nació? Ni de más (un producto agregado, otra pieza del mismo) ni de menos (se separó o se quitó algo, o la reserva ya es para más
 * personas). La de un folio que se cambió de clase, no.
 */
export async function traeSoloLoReservado(
  tx: Pick<Prisma.TransactionClient, 'order' | 'reservation'>,
  a: { venueId: string; orderId: string },
): Promise<boolean> {
  const cuenta = await tx.order.findFirst({
    where: { id: a.orderId, venueId: a.venueId },
    select: {
      reservation: { select: { id: true, productId: true, productIds: true, partySize: true, changedToReservationId: true } },
      items: { where: { removedAt: null }, select: { productId: true, quantity: true, externalId: true } },
    },
  })
  if (!cuenta?.reservation || cuenta.reservation.changedToReservationId) return false
  const { leerReservaDeHoy } = await import('./createOrderFromReservation')
  for (const origen of new Set(cuenta.items.map(r => reservaDeSuMarca(r.externalId)))) {
    if (origen === cuenta.reservation.id) continue
    // A la que cambiaron de clase, su cuenta se le fue con ella y sus renglones dicen la reserva de antes: es la misma.
    if (!origen || (await leerReservaDeHoy(tx, { venueId: a.venueId, reservationId: origen })) !== cuenta.reservation.id) return false
  }
  const diferencia = new Map<string | null, number>()
  const suma = (id: string | null, n: number) => diferencia.set(id, (diferencia.get(id) ?? 0) + n)
  for (const id of productIdsDeLaReserva(cuenta.reservation)) suma(id, cuenta.reservation.partySize ?? 1)
  for (const renglon of cuenta.items) suma(renglon.productId, -renglon.quantity)
  return [...diferencia.values()].every(n => n === 0)
}

/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): los servicios de la reserva con al menos un lugar pagado por un crédito (un tramo
 * `pagado`), con la MISMA regla que la cuenta del check-in. Un crédito de un servicio que ya no está en la reserva no cuenta.
 */
export function productosPagadosConPaquete(productIds: string[], lugares: number, creditos: Map<string, number>): string[] {
  const tramos = tramosPorCreditos(productIds, lugares, creditos)
  return productIds.filter((_, i) => tramos[i].some(t => t.pagado))
}
