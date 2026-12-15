import { createHash } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { esTratamientoGlobal } from '@/services/fiscal/globalPorTratamiento'
import logger from '@/config/logger'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { buildCreditPackSnapshot, type CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'

/** Quien lee: el cliente raíz o una transacción (la cotización la abre en REPEATABLE READ: paquete y renglones de una sola foto). */
type DbDeLectura = Pick<Prisma.TransactionClient, 'creditPack' | 'venue'>

/**
 * ponytail: lo que la carta enseña y lo que lee para encontrarlo (sin `ids`): la factura uniforme se revisa ya leídos, así que el corte va
 * DESPUÉS de ese filtro. Un negocio tiene unos pocos; si alguno se recorta queda un aviso en el log y toca paginar la carta. Con `ids` (la
 * cotización) el tope es el número de ids.
 */
const MAX_PAQUETES_EN_TIENDA = 100
const MAX_CANDIDATOS = 500

/**
 * Lo que trae el paquete se podrá usar: acepta paquetes de créditos y no está archivado. `active` cuenta sólo en lo que se RESERVA (en línea
 * lo exige, `reservation.public.controller.ts`): en un producto común quiere decir «agotado» por un rato, y eso no saca su paquete.
 */
const USABLE_CON_SUS_CREDITOS = {
  allowCreditRedemption: true,
  deletedAt: null,
  OR: [{ active: true }, { type: { notIn: ['CLASS', 'APPOINTMENTS_SERVICE'] } }],
} satisfies Prisma.ProductWhereInput

const PAQUETE_DE_LA_TIENDA_SELECT = {
  id: true,
  name: true,
  price: true,
  currency: true,
  validityDays: true,
  items: {
    select: {
      productId: true,
      quantity: true,
      unlimited: true,
      product: { select: { satProductKey: true, satUnitKey: true, ivaTratamiento: true } },
    },
    orderBy: { productId: 'asc' },
  },
} satisfies Prisma.CreditPackSelect

export type PaqueteDeLaTienda = Prisma.CreditPackGetPayload<{ select: typeof PAQUETE_DE_LA_TIENDA_SELECT }>

/** Con algo escrito (una clave en blanco cuenta como faltante). */
const conValor = (v: string | null) => !!v?.trim()

/**
 * La factura de cada producto del paquete: todos con clave SAT, unidad e IVA, los TRES iguales en todos, y un IVA que admite la factura
 * global (la misma regla de la global: sin bloqueados ni el 8 %). Así el renglón del paquete se factura como un solo concepto.
 */
function facturaUniforme(items: PaqueteDeLaTienda['items']): boolean {
  if (items.length === 0) return false
  const [{ product: p }] = items
  if (!conValor(p.satProductKey) || !conValor(p.satUnitKey) || !esTratamientoGlobal(p.ivaTratamiento)) return false
  return items.every(
    ({ product: q }) => q.satProductKey === p.satProductKey && q.satUnitKey === p.satUnitKey && q.ivaTratamiento === p.ivaTratamiento,
  )
}

/**
 * Paquete en el folio (hz:433063d4:D18): qué paquete se vende en la tienda en línea y la foto con que se vendería. Vendible = del
 * negocio, `active`, precio > 0, en la moneda del negocio, sin tope por clienta (`maxPerCustomer` nulo: el folio no lo puede contar), con
 * todo lo que trae usable (`USABLE_CON_SUS_CREDITOS`: si no, la clienta pagaría algo que después no puede usar), y con la factura uniforme
 * (`facturaUniforme`). Sólo decide qué se vende: un folio ya pedido se entrega desde su foto. La foto sale de `buildCreditPackSnapshot` (el
 * ÚNICO que la arma), con la factura de cada producto y sin titular (la pone el pedido); un paquete cuya foto no se podría entregar (sin
 * productos, Ilimitado sin vigencia) no se vende. `ids` = sólo esos (la cotización); sin `ids`, los de la carta, por su orden.
 */
export async function paquetesVendiblesEnTienda(
  db: DbDeLectura,
  venueId: string,
  ids?: string[],
): Promise<Map<string, { pack: PaqueteDeLaTienda; snapshotBase: CreditPackSnapshot }>> {
  const out = new Map<string, { pack: PaqueteDeLaTienda; snapshotBase: CreditPackSnapshot }>()
  if (ids && ids.length === 0) return out
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { currency: true } })
  if (!venue) return out
  const leidos = await db.creditPack.findMany({
    where: {
      venueId,
      active: true,
      maxPerCustomer: null,
      currency: venue.currency,
      price: { gt: 0 },
      items: { every: { product: USABLE_CON_SUS_CREDITOS } },
      ...(ids ? { id: { in: ids } } : {}),
    },
    select: PAQUETE_DE_LA_TIENDA_SELECT,
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    // Uno de más: sólo así se sabe si de verdad quedó alguno fuera.
    take: ids ? ids.length : MAX_CANDIDATOS + 1,
  })
  const packs = leidos.slice(0, MAX_CANDIDATOS)
  let recortada = leidos.length > packs.length
  for (const pack of packs) {
    if (!facturaUniforme(pack.items)) continue
    let snapshotBase: CreditPackSnapshot
    try {
      snapshotBase = buildCreditPackSnapshot({
        id: pack.id,
        name: pack.name,
        price: pack.price,
        currency: pack.currency,
        validityDays: pack.validityDays,
        items: pack.items.map(i => ({
          productId: i.productId,
          quantity: i.quantity,
          unlimited: i.unlimited,
          satProductKey: i.product.satProductKey,
          satUnitKey: i.product.satUnitKey,
          ivaTratamiento: i.product.ivaTratamiento,
        })),
      })
    } catch {
      continue
    }
    if (out.size === MAX_PAQUETES_EN_TIENDA) {
      recortada = true
      break
    }
    out.set(pack.id, { pack, snapshotBase })
  }
  if (recortada) {
    logger.warn('⚠️ [OnlineOrdering] la carta no enseña todos los paquetes del negocio: se llegó al tope', {
      leidos: packs.length,
      enseñados: out.size,
    })
  }
  return out
}

/**
 * `packVersion`: la huella corta de lo que la clienta compra (precio, moneda, vigencia y renglones: producto, cantidad e Ilimitado). El
 * nombre y los datos fiscales no entran. Sale de la foto, así que la que se compara al pedir es la de la foto que guarda el folio.
 */
export const versionDelPaquete = (foto: CreditPackSnapshot): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        foto.price,
        foto.currency,
        foto.validityDays,
        // Un producto va una sola vez por foto: con él basta para ordenar.
        foto.items.map(i => [i.productId, i.quantity, i.unlimited === true] as const).sort(([a], [b]) => (a < b ? -1 : 1)),
      ]),
    )
    .digest('hex')
    .slice(0, 16)

/** `packContents`: lo que trae, para enseñarlo. `sessions` suma los renglones que no son Ilimitados; `null` si todos lo son. */
export function contenidoDelPaquete(foto: CreditPackSnapshot): {
  sessions: number | null
  unlimited: boolean
  validityDays: number | null
} {
  const contadas = foto.items.filter(i => !i.unlimited)
  return {
    sessions: contadas.length > 0 ? contadas.reduce((s, i) => s + i.quantity, 0) : null,
    unlimited: contadas.length < foto.items.length,
    validityDays: foto.validityDays,
  }
}

/** ¿El carrito (o los paquetes de una cotización guardada) trae un paquete? */
export const traePaquete = (items: ReadonlyArray<{ creditPackId?: string | null }>): boolean => items.some(i => !!i.creditPackId)

/**
 * Un pedido con paquete se paga en la caja: el borrador de tarjeta («Mi equipo» y «Pagar en línea» de «Nadie») y su confirmación lo
 * rechazan con `PACK_PAY_AT_COUNTER`.
 */
export function rechazarSiTraePaquete(items: ReadonlyArray<{ creditPackId?: string | null }>): void {
  if (traePaquete(items)) throw errorDePaquete('PACK_PAY_AT_COUNTER')
}
