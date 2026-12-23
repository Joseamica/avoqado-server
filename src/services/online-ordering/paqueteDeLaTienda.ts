import { createHash } from 'node:crypto'
import { Prisma, type IvaTratamiento, type ProductType, type VenueType } from '@prisma/client'
import { esTratamientoGlobal } from '@/services/fiscal/globalPorTratamiento'
import { clavesSatDelProducto } from '@/services/fiscal/satCatalog'
import logger from '@/config/logger'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { CLASE_CON_BANDERAS, comoSeOfrece, otrasClases, type Banderas } from '@/services/credits/coberturaDelSaldo'
import { aceptaPaquetes, alMenosUna, CANJEABLE } from '@/services/credits/paqueteVendible'
import { buildCreditPackSnapshot, type CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'

/** Quien lee: el cliente raíz o una transacción (la cotización la abre en REPEATABLE READ: paquete y renglones de una sola foto). */
type DbDeLectura = Pick<Prisma.TransactionClient, 'creditPack' | 'venue'>

/**
 * ponytail: cuántos paquetes lee la carta (sin `ids`); enseña todos los vendibles que haya entre ellos. Un negocio tiene unos pocos; si alguno
 * pasa de aquí queda un aviso en el log y toca paginar la carta. Con `ids` (la cotización) el tope es el número de ids.
 */
const MAX_CANDIDATOS = 500

const SE_RESERVA: ProductType[] = ['CLASS', 'APPOINTMENTS_SERVICE', 'EVENT']

/**
 * Una clase, servicio o producto del paquete se podrá usar: la regla de la caja (`CANJEABLE`) y, además, `active` sólo en lo que se RESERVA
 * (en línea lo exige, `reservation.public.controller.ts`): en un producto común quiere decir «agotado» por un rato, y eso no saca su paquete.
 */
const USABLE_CON_SUS_CREDITOS = {
  ...CANJEABLE,
  OR: [{ active: true }, { type: { notIn: SE_RESERVA } }],
} satisfies Prisma.ProductWhereInput

/** Lo de `USABLE_CON_SUS_CREDITOS`, para una clase ya leída (hz:cf6cbc51:D5). */
export function seUsaEnLaTienda(p: Banderas & { type: ProductType }): boolean {
  return aceptaPaquetes(p) && (p.active || !SE_RESERVA.includes(p.type))
}

/** De cada clase de un renglón: su nombre, si se puede usar y con qué se factura. */
const CLASE_DE_LA_TIENDA = {
  ...CLASE_CON_BANDERAS,
  satProductKey: true,
  satUnitKey: true,
  ivaTratamiento: true,
  category: { select: { defaultSatProductKey: true, defaultSatUnitKey: true } },
} satisfies Prisma.ProductSelect

const PAQUETE_DE_LA_TIENDA_SELECT = {
  id: true,
  name: true,
  price: true,
  currency: true,
  validityDays: true,
  validityStartsOnFirstClass: true,
  items: {
    select: {
      productId: true,
      quantity: true,
      unlimited: true,
      product: { select: CLASE_DE_LA_TIENDA },
      alsoCovers: { select: { productId: true, product: { select: CLASE_DE_LA_TIENDA } } },
    },
    orderBy: { productId: 'asc' },
  },
} satisfies Prisma.CreditPackSelect

export type PaqueteDeLaTienda = Prisma.CreditPackGetPayload<{ select: typeof PAQUETE_DE_LA_TIENDA_SELECT }>

type FacturaDelProducto = { satProductKey: string; satUnitKey: string; ivaTratamiento: IvaTratamiento }

/** Con qué saldría hoy este producto en una factura: sus claves ya resueltas (propia, de su categoría o del giro) y su IVA. */
function facturaDe(p: PaqueteDeLaTienda['items'][number]['product'], giro: VenueType): FacturaDelProducto {
  const categoria = { categoryDefaultProductKey: p.category.defaultSatProductKey, categoryDefaultUnitKey: p.category.defaultSatUnitKey }
  return { ...clavesSatDelProducto({ ...p, ...categoria }, giro), ivaTratamiento: p.ivaTratamiento }
}

/**
 * La factura de cada producto del paquete: los TRES (clave SAT, unidad e IVA) iguales en todos, ninguna clave en blanco, y un IVA que admite
 * la factura global (la misma regla de la global: sin bloqueados ni el 8 %). Así el renglón del paquete se factura como un solo concepto.
 * Cuentan TODAS las clases de cada renglón, también la que hoy no se puede usar: la clienta la compra igual (hz:cf6cbc51:D5).
 */
function facturaUniforme(facturas: FacturaDelProducto[]): boolean {
  if (facturas.length === 0) return false
  const [f] = facturas
  if (!f.satProductKey.trim() || !f.satUnitKey.trim() || !esTratamientoGlobal(f.ivaTratamiento)) return false
  return facturas.every(g => g.satProductKey === f.satProductKey && g.satUnitKey === f.satUnitKey && g.ivaTratamiento === f.ivaTratamiento)
}

/**
 * Paquete en el folio (hz:433063d4:D18): qué paquete se vende en la tienda en línea y la foto con que se vendería. Vendible = del
 * negocio, `active`, precio > 0, en la moneda del negocio, sin tope por clienta (`maxPerCustomer` nulo: el folio no lo puede contar), con
 * algo usable en CADA renglón (`USABLE_CON_SUS_CREDITOS`: si no, la clienta pagaría algo que después no puede usar), y con la factura uniforme
 * (`facturaUniforme`). Sólo decide qué se vende: un folio ya pedido se entrega desde su foto. La foto sale de `buildCreditPackSnapshot` (el
 * ÚNICO que la arma), con la factura de cada producto ya resuelta y sin titular (la pone el pedido); un paquete cuya foto no se podría entregar (sin
 * productos, Ilimitado sin vigencia) no se vende. `ids` = sólo esos (la cotización); sin `ids`, los de la carta, por su orden.
 */
export async function paquetesVendiblesEnTienda(
  db: DbDeLectura,
  venueId: string,
  ids?: string[],
): Promise<Map<string, { pack: PaqueteDeLaTienda; snapshotBase: CreditPackSnapshot }>> {
  const out = new Map<string, { pack: PaqueteDeLaTienda; snapshotBase: CreditPackSnapshot }>()
  if (ids && ids.length === 0) return out
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { currency: true, type: true } })
  if (!venue) return out
  const leidos = await db.creditPack.findMany({
    where: {
      venueId,
      active: true,
      maxPerCustomer: null,
      currency: venue.currency,
      price: { gt: 0 },
      ...alMenosUna(USABLE_CON_SUS_CREDITOS),
      ...(ids ? { id: { in: ids } } : {}),
    },
    select: PAQUETE_DE_LA_TIENDA_SELECT,
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    // Uno de más: sólo así se sabe si de verdad quedó alguno fuera.
    take: ids ? ids.length : MAX_CANDIDATOS + 1,
  })
  const packs = leidos.slice(0, MAX_CANDIDATOS)
  for (const pack of packs) {
    const facturas = pack.items.flatMap(i => [i.product, ...i.alsoCovers.map(o => o.product)]).map(p => facturaDe(p, venue.type))
    if (!facturaUniforme(facturas)) continue
    let snapshotBase: CreditPackSnapshot
    try {
      snapshotBase = buildCreditPackSnapshot({
        id: pack.id,
        name: pack.name,
        price: pack.price,
        currency: pack.currency,
        validityDays: pack.validityDays,
        validityStartsOnFirstClass: pack.validityStartsOnFirstClass,
        items: pack.items.map(i => ({
          productId: i.productId,
          quantity: i.quantity,
          unlimited: i.unlimited,
          alsoProductIds: otrasClases(i),
          ...facturas[0], // la misma en todos
        })),
      })
    } catch {
      continue
    }
    out.set(pack.id, { pack, snapshotBase })
  }
  if (leidos.length > packs.length) {
    logger.warn('⚠️ [OnlineOrdering] la carta no enseña todos los paquetes del negocio: se llegó al tope', {
      leidos: packs.length,
      enseñados: out.size,
    })
  }
  return out
}

/**
 * `packVersion`: la huella corta de lo que la clienta compra (precio, moneda, vigencia, renglones: producto, cantidad e Ilimitado, y
 * «desde la primera clase» si lo trae). Las otras clases de un renglón (hz:cf6cbc51:D5) cuentan, su orden no. El nombre y los datos
 * fiscales no entran. Sale de la foto, así que la que se compara al pedir es la de la foto que guarda el folio.
 */
export const versionDelPaquete = (foto: CreditPackSnapshot): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        foto.price,
        foto.currency,
        foto.validityDays,
        // Un producto va una sola vez por foto: con él basta para ordenar. Sin otras clases, el renglón de siempre.
        foto.items
          .map(i => [i.productId, i.quantity, i.unlimited === true, ...(i.alsoProductIds ? [[...i.alsoProductIds].sort()] : [])] as const)
          .sort(([a], [b]) => (a < b ? -1 : 1)),
        // hz:79185340:D6: «desde la primera clase» es otra cosa que se compra; sin él, la versión de siempre.
        ...(foto.validityStartsOnFirstClass ? [true] : []),
      ]),
    )
    .digest('hex')
    .slice(0, 16)

/** `packContents`: lo que trae, para enseñarlo. `sessions` suma los renglones que no son Ilimitados; `null` si todos lo son. */
export function contenidoDelPaquete(foto: CreditPackSnapshot): {
  sessions: number | null
  unlimited: boolean
  validityDays: number | null
  startsOnFirstClass?: true
} {
  const contadas = foto.items.filter(i => !i.unlimited)
  return {
    sessions: contadas.length > 0 ? contadas.reduce((s, i) => s + i.quantity, 0) : null,
    unlimited: contadas.length < foto.items.length,
    validityDays: foto.validityDays,
    // hz:79185340:D6: campo nuevo y opcional; sólo si la foto lo trae.
    ...(foto.validityStartsOnFirstClass ? { startsOnFirstClass: true as const } : {}),
  }
}

/**
 * `goodFor` (hz:cf6cbc51:D5): los nombres de las que hoy se pueden usar, si TODO el paquete es un renglón para varias. Con dos renglones no se
 * dice: «10 sesiones · sirve para Hatha y Yin» sería falso para las del otro.
 */
export const paraQueSirve = (pack: PaqueteDeLaTienda): string[] | undefined =>
  pack.items.length === 1 ? comoSeOfrece(pack.items[0], seUsaEnLaTienda).covers?.map(c => c.name) : undefined

/** ¿El carrito (o los paquetes de una cotización guardada) trae un paquete? */
export const traePaquete = (items: ReadonlyArray<{ creditPackId?: string | null }>): boolean => items.some(i => !!i.creditPackId)

/**
 * Un pedido con paquete se paga en la caja: el borrador de tarjeta («Mi equipo» y «Pagar en línea» de «Nadie») y su confirmación lo
 * rechazan con `PACK_PAY_AT_COUNTER`.
 */
export function rechazarSiTraePaquete(items: ReadonlyArray<{ creditPackId?: string | null }>): void {
  if (traePaquete(items)) throw errorDePaquete('PACK_PAY_AT_COUNTER')
}
