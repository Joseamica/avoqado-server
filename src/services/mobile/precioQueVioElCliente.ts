import { Prisma } from '@prisma/client'
import { conPlazo } from '../../utils/conPlazo'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'

/**
 * «Se cobra el precio que vio el cliente» (spec docs/superpowers/specs/2026-10-17-precio-que-vio-el-cliente-design.md).
 * Si la tablet cobró con una lista vieja, el cliente paga el MÁS BAJO entre el precio que vio —si fue real en algún momento
 * de [catalogAt − holgura, hora de la venta] y el catálogo no tiene más de 72 h— y el precio vigente (`Product.price`, que
 * siempre pasa quien llama). Aquí vive la regla pura, la búsqueda en `ProductPriceHistory` y la decisión de una venta entera
 * (`decidirPrecios`), que usan Cobrar (`order.mobile.service.ts`) y las rondas de Mesas (`order.tpv.service.ts`).
 *
 * Relojes: `catalogAt` y la hora de la venta los sella Node; el historial, Postgres (máquinas distintas en producción).
 * Por eso la ventana se abre `HOLGURA_DE_RELOJ_MS` hacia atrás y nunca hacia adelante: jamás se reconoce un precio
 * posterior a la venta.
 */

export const VENTANA_DEL_CATALOGO_MS = 72 * 3_600_000
export const HOLGURA_DE_RELOJ_MS = 60_000
/** Tope del servidor: candidatas por consulta al historial. */
export const TAMANO_DE_BLOQUE = 100
export const CODIGO_PRECIO_CAMBIADO = 'ORDER_PRICE_CHANGED'
/**
 * Epoch ms. Un catálogo anterior no se busca: no hay historial antes de la migración (el veredicto es el mismo) y así a
 * Postgres sólo llegan horas que sabe leer (el año 0 o el extremo de `Date` truenan el `::timestamptz`).
 */
export const CATALOGO_MAS_VIEJO_POSIBLE = Date.parse('2020-01-01T00:00:00.000Z')

/**
 * Precio que usó el servidor ≠ al que mostró la tablet, por línea. Centavos (el sufijo marca la excepción a los pesos).
 * Con `modifierId`, el cambio es de ESE extra de la línea (los centavos son del extra, por unidad); sin él, del producto.
 */
export interface CambioDePrecio {
  externalId: string | null
  productId: string
  productName: string
  modifierId?: string
  catalogAt: string | null
  displayedUnitPriceCents: number
  unitPriceCents: number
}

export type VeredictoDeLinea = 'COMO_HOY' | 'BAJO' | 'BUSCAR' | 'NO_RECONOCIDO'

/** Lo más que representan las apps (Int de 32 bits). */
const MAXIMO_CENTAVOS = 2_147_483_647

/** Centavos enteros 0…2^31−1; cualquier otra cosa es basura ⇒ `null` («como hoy», nunca un 400). */
export function precioMostradoValido(x: unknown): number | null {
  return Number.isInteger(x) && (x as number) >= 0 && (x as number) <= MAXIMO_CENTAVOS ? (x as number) : null
}

/**
 * El precio de extra que mostró la tablet (`displayedModifierPrices[modifierId]`, centavos) o `null`. Lo que no sea un objeto
 * se ignora entero; cada entrada, como `precioMostradoValido`. Nunca un 400.
 */
export function precioDeExtraMostrado(mostrados: unknown, modifierId: string): number | null {
  if (mostrados === null || typeof mostrados !== 'object' || Array.isArray(mostrados)) return null
  return Object.prototype.hasOwnProperty.call(mostrados, modifierId)
    ? precioMostradoValido((mostrados as Record<string, unknown>)[modifierId])
    : null
}

/**
 * En línea, la llegada al servidor. De la cola sin red, la hora en que el aparato capturó la venta (`createdAtLocal`,
 * epoch ms, número o texto de sólo dígitos), acotada POR ARRIBA a la llegada (un reloj adelantado no la mueve al futuro).
 * Sin piso. Ilegible ⇒ la llegada.
 */
export function horaDeLaVenta(input: { isOfflineReplay?: boolean; createdAtLocal?: number | string | null }, llegada: Date): Date {
  if (input.isOfflineReplay !== true) return llegada
  const v = input.createdAtLocal
  const capturada = new Date(typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : Number.NaN)
  if (Number.isNaN(capturada.getTime())) return llegada
  return capturada < llegada ? capturada : llegada
}

/**
 * ¿Este renglón va por kilo? En línea lo dice el producto, y la caja corrige antes de cobrar. De la cola lo dice el renglón: esa venta ya se
 * cobró así, y que el dueño le haya cambiado la forma de venta mientras tanto no la rechaza (hz:2790c379:D3).
 */
export const seVendioPorPeso = (soldByWeight: boolean, weightQuantity: unknown, deLaCola: boolean): boolean =>
  deLaCola ? weightQuantity != null : soldByWeight

/**
 * `llegada` sólo de la cola: con ella, la hora de la línea es la de `horaDeLaLinea` y un catálogo posterior no se reconoce. `otraUnidad`:
 * se vendió por kilo y hoy va por pieza, o al revés; un precio por kilo y uno por pieza no se comparan, así que no hay «más bajo».
 */
export function clasificarLinea(a: {
  actualCents: number
  mostradoCents: number | null
  catalogAt: Date | null
  horaDeLaVenta: Date
  llegada?: Date
  otraUnidad?: boolean
}): VeredictoDeLinea {
  if (a.mostradoCents === null || (a.mostradoCents === a.actualCents && !a.otraUnidad)) return 'COMO_HOY'
  if (a.mostradoCents > a.actualCents && !a.otraUnidad) return 'BAJO'
  // Una fecha inválida compararía `false` contra todo y caería en BUSCAR: se descarta antes (`NaN < piso` es `false`).
  if (a.catalogAt === null || Number.isNaN(a.catalogAt.getTime()) || a.catalogAt.getTime() < CATALOGO_MAS_VIEJO_POSIBLE)
    return 'NO_RECONOCIDO'
  // De la cola: el servidor fechó el catálogo DESPUÉS de recibir la venta; no pudo verse al venderla.
  if (a.llegada && a.catalogAt.getTime() > a.llegada.getTime()) return 'NO_RECONOCIDO'
  const edad = horaDeLaLinea(a.catalogAt, a.horaDeLaVenta, a.llegada).getTime() - a.catalogAt.getTime()
  if (edad < -HOLGURA_DE_RELOJ_MS || edad > VENTANA_DEL_CATALOGO_MS) return 'NO_RECONOCIDO'
  return 'BUSCAR'
}

/**
 * Hasta cuándo pudo venderse la línea. En línea, la hora de la venta. De la cola (con `llegada`), `catalogAt` lo selló el
 * SERVIDOR y la hora capturada el aparato, cuyo reloj puede ir atrasado o adelantado: la venta no pudo ser antes de leer ese
 * catálogo ni después de llegar ⇒ `min(llegada, max(horaDeLaVenta, catalogAt))` (Codex plan-r2 #9).
 * 🔴 Codex servidor r1 #5: una hora capturada claramente ANTES del catálogo (más que la holgura) es un reloj equivocado y no dice
 * cuándo se vendió: la única cota cierta es la llegada. Acotarla a `catalogAt` daba edad 0 y un catálogo de 96 h pasaba la regla.
 */
function horaDeLaLinea(catalogAt: Date, horaDeLaVenta: Date, llegada?: Date): Date {
  if (!llegada) return horaDeLaVenta
  if (horaDeLaVenta.getTime() < catalogAt.getTime() - HOLGURA_DE_RELOJ_MS) return llegada
  return new Date(Math.min(llegada.getTime(), Math.max(horaDeLaVenta.getTime(), catalogAt.getTime())))
}

/** La holgura sólo amplía hacia atrás; la ventana termina en la hora de la línea. */
export function ventanaDeLaLinea(catalogAt: Date, horaDeLaVenta: Date, llegada?: Date): { desde: Date; hasta: Date } {
  return { desde: new Date(catalogAt.getTime() - HOLGURA_DE_RELOJ_MS), hasta: horaDeLaLinea(catalogAt, horaDeLaVenta, llegada) }
}

// Identificadores fijos (nunca del cliente): Prisma no parametriza nombres de tabla o columna.
const HISTORIAL_DE_PRODUCTO = { tabla: Prisma.sql`"ProductPriceHistory"`, columna: Prisma.sql`"productId"` }
const HISTORIAL_DE_EXTRA = { tabla: Prisma.sql`"ModifierPriceHistory"`, columna: Prisma.sql`"modifierId"` }

/**
 * ¿Cada candidata fue el precio vigente de su producto, en ESTE negocio, en algún momento de su ventana? Alineado con
 * `candidatas`. Una consulta por bloque de `TAMANO_DE_BLOQUE`; `EXISTS` por candidata, así que un producto con mucha
 * historia nunca tapa a otro (no hay `LIMIT` sobre el historial). Intervalos `[validFrom, validTo)`; las horas se pasan
 * como texto ISO y se llevan a UTC sin zona, igual que las columnas, sin importar la zona de la sesión.
 */
export function preciosQueFueronVigentes(
  venueId: string,
  candidatas: Array<{ productId: string; mostradoCents: number; desde: Date; hasta: Date }>,
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<boolean[]> {
  return fueronVigentes(
    HISTORIAL_DE_PRODUCTO,
    venueId,
    candidatas.map(c => ({ ...c, id: c.productId })),
    db,
  )
}

/** Gemela de `preciosQueFueronVigentes` para los extras, sobre `"ModifierPriceHistory"` (trae su `venueId`). */
export function preciosDeExtrasQueFueronVigentes(
  venueId: string,
  candidatas: Array<{ modifierId: string; mostradoCents: number; desde: Date; hasta: Date }>,
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<boolean[]> {
  return fueronVigentes(
    HISTORIAL_DE_EXTRA,
    venueId,
    candidatas.map(c => ({ ...c, id: c.modifierId })),
    db,
  )
}

async function fueronVigentes(
  historial: typeof HISTORIAL_DE_PRODUCTO,
  venueId: string,
  candidatas: Array<{ id: string; mostradoCents: number; desde: Date; hasta: Date }>,
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<boolean[]> {
  const vigentes = candidatas.map(() => false)
  for (let inicio = 0; inicio < candidatas.length; inicio += TAMANO_DE_BLOQUE) {
    const filas = candidatas.slice(inicio, inicio + TAMANO_DE_BLOQUE).map(
      (c, j) =>
        Prisma.sql`(${inicio + j}::int, ${c.id}::text, ${new Prisma.Decimal(c.mostradoCents).div(100)}::numeric,
          (${c.desde.toISOString()}::timestamptz AT TIME ZONE 'UTC'), (${c.hasta.toISOString()}::timestamptz AT TIME ZONE 'UTC'))`,
    )
    const encontradas = await db.$queryRaw<Array<{ i: number }>>(Prisma.sql`
      SELECT c.i FROM (VALUES ${Prisma.join(filas)}) AS c(i, ref_id, price, desde, hasta)
      WHERE EXISTS (
        SELECT 1 FROM ${historial.tabla} h
        WHERE h."venueId" = ${venueId} AND h.${historial.columna} = c.ref_id AND h."price" = c.price
          AND h."validFrom" <= c.hasta AND (h."validTo" IS NULL OR h."validTo" > c.desde)
      )`)
    for (const { i } of encontradas) vigentes[i] = true
  }
  return vigentes
}

/** El precio que regía a esa hora, por producto. Un producto sin historial de esa hora no sale. */
async function preciosQueRegian(
  venueId: string,
  productIds: string[],
  hora: Date,
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<Map<string, Prisma.Decimal>> {
  const filas = await db.$queryRaw<Array<{ productId: string; price: Prisma.Decimal }>>`
    SELECT h."productId", h."price" FROM "ProductPriceHistory" h
    WHERE h."venueId" = ${venueId} AND h."productId" IN (${Prisma.join(productIds)})
      AND h."validFrom" <= ${utcTs(hora)} AND (h."validTo" IS NULL OR h."validTo" > ${utcTs(hora)})`
  return new Map(filas.map(f => [f.productId, f.price]))
}

/** Lo que una línea de catálogo dice que vio el cliente: los tres campos OPCIONALES del contrato (nombres EXACTOS en las apps). */
export interface LineaConPrecioVisto {
  productId: string
  quantity: number
  externalId?: string | null
  modifierIds?: string[]
  weightQuantity?: number | null
  displayedUnitPrice?: number | null
  catalogAt?: string | null
  displayedModifierPrices?: Record<string, number> | null
}

/** El catálogo de HOY (pesos), ya leído por quien llama con la conexión de la venta. */
export interface CatalogoDeHoy {
  products: Array<{ id: string; name: string; price: Prisma.Decimal; soldByWeight: boolean }>
  modifiers: Array<{ id: string; name: string; price: Prisma.Decimal }>
}

/** Lo que se cobra en una línea (pesos). `extras` sólo trae los respetados: los demás van a su precio de hoy. */
export interface PrecioDecidido {
  producto: Prisma.Decimal
  productoRespetado: boolean
  extras: Map<string, Prisma.Decimal>
}

/**
 * Una línea (o un extra de ella, con `modifierId`) cobrada al precio MENOR que vio el cliente (rastro
 * `ORDER_PREVIOUS_PRICE_HONORED`). Dinero en pesos; en un extra, por unidad del extra y `cantidad` = las que se cobraron.
 */
export type PrecioRespetado = {
  externalId: string | null
  productId: string
  producto: string
  modifierId?: string
  extra?: string
  cantidad: number
  pesoKg: number | null
  precioRespetado: number
  precioActual: number
  horaDelCatalogo: string
}

/**
 * Decide el precio de cada línea y de cada extra suyo: el de hoy, salvo que la tableta haya mostrado uno MENOR que fue real en su
 * ventana. Cada línea se decide sola (el mismo producto puede venir dos veces con precios distintos). Una consulta por historial, con la
 * conexión de la venta. Es la ÚNICA decisión: la usan la venta de Cobrar y la ronda de Mesas.
 *
 * De la cola y vendida en otra unidad que la de hoy, sin un precio visto que reconocer (app vieja, menú de más de 72 h): rige el que tenía a
 * la hora de la venta. El de hoy le pondría el precio de un kilo a una pieza (Codex D3 r1 #1).
 *
 * `cambios`: lo que se cobra distinto de lo mostrado (bajó, o subió y no se reconoció). `sinReconocer`: hay alguno de estos últimos;
 * sólo Cobrar en línea lo rechaza (el cajero todavía no cobra). Una ronda de Mesas nunca: lo pedido ya se está preparando.
 */
export async function decidirPrecios(
  venueId: string,
  lineas: LineaConPrecioVisto[],
  { products, modifiers }: CatalogoDeHoy,
  { horaDeLaVenta, llegada }: { horaDeLaVenta: Date; llegada?: Date },
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<{ decididas: PrecioDecidido[]; cambios: CambioDePrecio[]; sinReconocer: boolean }> {
  const productoDe = (item: LineaConPrecioVisto) => products.find(p => p.id === item.productId)!
  const decididas: PrecioDecidido[] = lineas.map(item => ({
    producto: productoDe(item).price,
    productoRespetado: false,
    extras: new Map(),
  }))
  // Cada precio a decidir: el del producto (`modifierId` null) y, si la línea trae `catalogAt`, el de cada extra suyo.
  const precios = lineas.flatMap((item, k) => {
    const catalogAt = typeof item.catalogAt === 'string' ? new Date(item.catalogAt) : null
    const precio = (modifierId: string | null, actual: Prisma.Decimal, mostradoCents: number | null) => {
      const actualCents = Math.round(Number(actual) * 100)
      const soldByWeight = !!productoDe(item).soldByWeight
      const otraUnidad = modifierId === null && seVendioPorPeso(soldByWeight, item.weightQuantity, llegada !== undefined) !== soldByWeight
      const veredicto = clasificarLinea({ actualCents, mostradoCents, catalogAt, horaDeLaVenta, llegada, otraUnidad })
      return { k, item, modifierId, mostradoCents, catalogAt, actualCents, veredicto, otraUnidad }
    }
    const extras = catalogAt
      ? [...new Set(Array.isArray(item.modifierIds) ? item.modifierIds : [])].flatMap(id => {
          const extra = modifiers.find(m => m.id === id)
          return extra ? [precio(id, extra.price, precioDeExtraMostrado(item.displayedModifierPrices, id))] : []
        })
      : []
    return [precio(null, decididas[k].producto, precioMostradoValido(item.displayedUnitPrice)), ...extras]
  })
  const buscar = precios.filter(l => l.veredicto === 'BUSCAR')
  const deProducto = buscar.filter(l => l.modifierId === null)
  const deExtra = buscar.filter(l => l.modifierId !== null)
  const ventana = (l: (typeof buscar)[number]) => ({
    mostradoCents: l.mostradoCents!,
    ...ventanaDeLaLinea(l.catalogAt!, horaDeLaVenta, llegada),
  })
  const vigentesDeProducto = deProducto.length
    ? await preciosQueFueronVigentes(
        venueId,
        deProducto.map(l => ({ productId: l.item.productId, ...ventana(l) })),
        db,
      )
    : []
  const vigentesDeExtra = deExtra.length
    ? await preciosDeExtrasQueFueronVigentes(
        venueId,
        deExtra.map(l => ({ modifierId: l.modifierId!, ...ventana(l) })),
        db,
      )
    : []
  const respetados = new Set([...deProducto.filter((_, j) => vigentesDeProducto[j]), ...deExtra.filter((_, j) => vigentesDeExtra[j])])
  for (const l of respetados) {
    const mostrado = new Prisma.Decimal(l.mostradoCents!).div(100)
    if (l.modifierId !== null) decididas[l.k].extras.set(l.modifierId, mostrado)
    else {
      decididas[l.k].producto = mostrado
      decididas[l.k].productoRespetado = true
    }
  }
  const deOtraUnidad = precios.filter(l => l.otraUnidad && !respetados.has(l))
  if (deOtraUnidad.length > 0) {
    const regian = await preciosQueRegian(venueId, [...new Set(deOtraUnidad.map(l => l.item.productId))], horaDeLaVenta, db)
    for (const l of deOtraUnidad) {
      const precio = regian.get(l.item.productId) ?? decididas[l.k].producto
      decididas[l.k].producto = precio
      l.actualCents = Math.round(Number(precio) * 100)
    }
  }
  const cambios: CambioDePrecio[] = []
  let sinReconocer = false
  for (const l of precios) {
    if (l.mostradoCents === null || l.mostradoCents === l.actualCents || respetados.has(l)) continue
    // Bajó ⇒ se cobra el actual y sólo se avisa. Subió sin reconocerse ⇒ el actual, y Cobrar en línea lo rechaza.
    if (l.veredicto !== 'BAJO') sinReconocer = true
    cambios.push({
      externalId: typeof l.item.externalId === 'string' ? l.item.externalId : null,
      productId: l.item.productId,
      productName: productoDe(l.item).name,
      ...(l.modifierId !== null ? { modifierId: l.modifierId } : {}),
      catalogAt: typeof l.item.catalogAt === 'string' ? l.item.catalogAt : null,
      displayedUnitPriceCents: l.mostradoCents,
      unitPriceCents: l.actualCents,
    })
  }
  return { decididas, cambios, sinReconocer }
}

/** Los renglones del rastro `ORDER_PREVIOUS_PRICE_HONORED`: cada precio respetado, con el de hoy a un lado. Vacío = no hay rastro. */
export function rastroDePreciosRespetados(
  lineas: LineaConPrecioVisto[],
  decididas: PrecioDecidido[],
  { products, modifiers }: CatalogoDeHoy,
): PrecioRespetado[] {
  return lineas.flatMap((item, k) => {
    const { producto, productoRespetado, extras } = decididas[k]
    if (!productoRespetado && extras.size === 0) return []
    const product = products.find(p => p.id === item.productId)!
    const comun = {
      externalId: typeof item.externalId === 'string' ? item.externalId : null,
      productId: product.id,
      producto: product.name,
    }
    const horaDelCatalogo = new Date(item.catalogAt!).toISOString()
    return [
      ...(productoRespetado
        ? [
            {
              ...comun,
              cantidad: item.quantity,
              pesoKg: item.weightQuantity != null ? Math.round(Number(item.weightQuantity) * 1000) / 1000 : null,
              precioRespetado: Number(producto),
              precioActual: Number(product.price),
              horaDelCatalogo,
            },
          ]
        : []),
      ...[...extras].map(([modifierId, precioRespetado]) => {
        const extra = modifiers.find(m => m.id === modifierId)!
        return {
          ...comun,
          modifierId,
          extra: extra.name,
          cantidad: item.quantity * (item.modifierIds ?? []).filter(id => id === modifierId).length,
          pesoKg: null,
          precioRespetado: Number(precioRespetado),
          precioActual: Number(extra.price),
          horaDelCatalogo,
        }
      }),
    ]
  })
}

/** Decide por renglón y consulta el historial por bloques, con la misma conexión de la venta o del cambio. */
export async function resolverPreciosDeLineas(
  venueId: string,
  entradas: Array<{ productId: string; actualCents: number; displayedUnitPrice?: unknown; catalogAt?: unknown }>,
  horaDeLaVenta: Date,
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
) {
  const lineas = entradas.map((item, k) => {
    const mostradoCents = precioMostradoValido(item.displayedUnitPrice)
    const catalogAt = typeof item.catalogAt === 'string' ? new Date(item.catalogAt) : null
    const veredicto = clasificarLinea({ actualCents: item.actualCents, mostradoCents, catalogAt, horaDeLaVenta })
    return { k, item, mostradoCents, catalogAt, veredicto, unitPriceCents: item.actualCents, respetado: false }
  })
  const buscar = lineas.filter(l => l.veredicto === 'BUSCAR')
  const vigentes = buscar.length
    ? await preciosQueFueronVigentes(
        venueId,
        buscar.map(l => ({
          productId: l.item.productId,
          mostradoCents: l.mostradoCents!,
          ...ventanaDeLaLinea(l.catalogAt!, horaDeLaVenta),
        })),
        db,
      )
    : []
  buscar.forEach((l, j) => {
    if (!vigentes[j]) return
    l.respetado = true
    l.unitPriceCents = l.mostradoCents!
  })
  return lineas
}

/**
 * Lo GUARDADO de esos renglones de ronda, en la cuenta del negocio en que estén: separar y juntar los mueven con su llave, así que la
 * cuenta a la que se mandaron puede ya no traerlos. Sólo sirve para avisar: se lee con la ronda YA guardada, y quien llama sigue sin él
 * si falla o no contesta en 2 s (dentro de la transacción, o sin plazo, detenía el cobro que viene detrás; Codex código r4 #1 y r5 #1).
 */
export const renglonesPorLlave = (venueId: string, llaves: string[]) =>
  conPlazo(
    prisma.orderItem.findMany({
      where: { externalId: { in: llaves }, order: { venueId } },
      select: {
        externalId: true,
        productId: true,
        productName: true,
        unitPrice: true,
        isCortesia: true,
        modifiers: { select: { modifierId: true, price: true } },
      },
      take: llaves.length * 2,
    }),
    2_000,
  )

/**
 * Reintento de una orden que ya existe (respuesta perdida), o una ronda de Mesas, nueva o reenviada: reconstruye `priceChanges`
 * comparando cada línea que trae precio mostrado con la línea guardada del MISMO `externalId`. Sin `externalId` o sin guardada ⇒
 * nada; nunca adivina por `productId` (el mismo producto puede venir en dos líneas con precios distintos). `catalogAt` = el de ESTE
 * reintento. Los extras, igual que en la creación: sólo con `catalogAt`, contra el `price` GUARDADO de ese extra en esa línea. Una
 * línea guardada como cortesía (al mandarla o después) no se cobra: no se anuncia.
 */
export function cambiosDeOrdenExistente(
  items: Array<{
    externalId?: string | null
    productId?: string | null
    displayedUnitPrice?: unknown
    catalogAt?: unknown
    modifierIds?: string[]
    displayedModifierPrices?: unknown
  }>,
  guardados: Array<{
    externalId: string | null
    productId: string | null
    productName: string | null
    unitPrice: number | Prisma.Decimal /* pesos */
    isCortesia?: boolean
    modifiers?: Array<{ modifierId: string | null; price: number | Prisma.Decimal /* pesos */ }>
  }>,
): CambioDePrecio[] {
  const porLinea = new Map(guardados.filter(g => g.externalId).map(g => [g.externalId as string, g]))
  const cambios: CambioDePrecio[] = []
  for (const item of items) {
    const guardado = item.externalId ? porLinea.get(item.externalId) : undefined
    // Sin producto guardado (importe libre) no es línea de catálogo; el productId del cliente no cuenta.
    if (!guardado?.productId || guardado.isCortesia) continue
    const productId = guardado.productId
    const catalogAt = typeof item.catalogAt === 'string' ? item.catalogAt : null
    const cambio = (mostrado: number | null, pesos: number | Prisma.Decimal, modifierId?: string) => {
      const unitPriceCents = Math.round(Number(pesos) * 100)
      if (mostrado === null || unitPriceCents === mostrado) return
      cambios.push({
        externalId: item.externalId as string,
        productId,
        productName: guardado.productName ?? '',
        ...(modifierId ? { modifierId } : {}),
        catalogAt,
        displayedUnitPriceCents: mostrado,
        unitPriceCents,
      })
    }
    cambio(precioMostradoValido(item.displayedUnitPrice), guardado.unitPrice)
    if (catalogAt === null) continue
    for (const modifierId of new Set(Array.isArray(item.modifierIds) ? item.modifierIds : [])) {
      const extra = guardado.modifiers?.find(m => m.modifierId === modifierId)
      if (extra) cambio(precioDeExtraMostrado(item.displayedModifierPrices, modifierId), extra.price, modifierId)
    }
  }
  return cambios
}
