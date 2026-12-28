/**
 * hz:cf6cbc51:D5 · un renglón de paquete, y el saldo que nace de él, puede servir para VARIAS clases con un solo total. La primera vive en
 * `productId`, como siempre; las demás, en `alsoCovers`. Aquí se contesta qué clases cubre y se arma la forma en que lo recibe cada pantalla.
 */
import type { Prisma, ProductType } from '@prisma/client'

/** Cuántas clases caben, sumando todos los renglones, en un paquete con algún renglón para varias. */
export const TOPE_CLASES_COMPARTIDAS = 100

export type Clase = { id: string; name: string; type: ProductType }
export type Banderas = { allowCreditRedemption: boolean; active: boolean; deletedAt: Date | null }

export const CLASE_CON_BANDERAS = {
  id: true,
  name: true,
  type: true,
  allowCreditRedemption: true,
  active: true,
  deletedAt: true,
} satisfies Prisma.ProductSelect

// Lo que se lee de las adicionales, para el `include` o el `select` de un renglón o de un saldo. Cada lector pide lo mínimo.
export const OTRAS_IDS = { alsoCovers: { select: { productId: true } } } satisfies Prisma.CreditItemBalanceSelect
export const OTRAS_NOMBRES = {
  alsoCovers: { select: { productId: true, product: { select: { name: true, type: true } } } },
} satisfies Prisma.CreditItemBalanceSelect
export const OTRAS_CLASES = {
  alsoCovers: { select: { productId: true, product: { select: CLASE_CON_BANDERAS } } },
} satisfies Prisma.CreditItemBalanceSelect

// En el tipo, `alsoCovers` es obligatorio: olvidarlo en un `select` no compila. Al leerlo se tolera que falte, porque los datos simulados de
// las pruebas de antes no lo traen.

/** Las adicionales, ordenadas por id. */
export function otrasClases(x: { alsoCovers: { productId: string }[] }): string[] {
  return (x.alsoCovers ?? []).map(o => o.productId).sort()
}

/** Todas: la primera y luego las demás. */
export function clasesDe(x: { productId: string; alsoCovers: { productId: string }[] }): string[] {
  return [x.productId, ...otrasClases(x)]
}

export function cubreElProducto(x: { productId: string; alsoCovers: { productId: string }[] }, productId: string): boolean {
  return clasesDe(x).includes(productId)
}

/**
 * Los saldos que hoy pagan alguna de esas clases (sin `productIds`, cualquiera). La clase pedida y la que acepta paquetes son LA MISMA: con
 * Hatha apagada, un saldo de Hatha y Yin no sale al pedir Hatha. No mira `deletedAt`: el de un producto archivado siempre ha salido.
 */
export function saldosQueCubren(productIds?: string[]): Prisma.CreditItemBalanceWhereInput {
  const product: Prisma.ProductWhereInput = { allowCreditRedemption: true, ...(productIds && { id: { in: productIds } }) }
  return { OR: [{ product }, { alsoCovers: { some: { product } } }] }
}

// Node trae `Intl.ListFormat`; el `lib` de TypeScript de este repo (es2020), no. Pone sola la «e» y la «u»: «Hatha e Iyengar», «Hatha u Ola».
type Union = 'conjunction' | 'disjunction'
const { ListFormat } = Intl as unknown as {
  ListFormat: new (idioma: string, opciones: { type: Union }) => { format(nombres: string[]): string }
}
export const enLista = (nombres: string[], type: Union = 'conjunction') => new ListFormat('es', { type }).format(nombres)
const porNombre = (a: string, b: string) => a.localeCompare(b, 'es')
/** Dos clases con el mismo nombre se dicen una sola vez. */
export const enOrden = (nombres: string[]) => [...new Set(nombres)].sort(porNombre)

/** «Hatha» · «Hatha o Yin» · «Hatha, Vinyasa o Yin» · «Ashtanga, Hatha y 4 más». */
export function nombreJunto(nombres: string[]): string {
  const orden = enOrden(nombres)
  return orden.length > 3 ? `${orden[0]}, ${orden[1]} y ${orden.length - 2} más` : enLista(orden, 'disjunction')
}

/** Completa: «Hatha, Vinyasa y Yin»; con `'disjunction'`, «Hatha, Vinyasa o Yin». */
export function listaDeNombres(nombres: string[], type: Union = 'conjunction'): string {
  return enLista(enOrden(nombres), type)
}

type ConNombre = { productId: string; product: { name: string; type?: ProductType } }

/** De los servicios de una cita, los que cubre el saldo que la pagó: los demás no los pagó él. Lee OTRAS_NOMBRES. */
export function nombresQueCubre(saldo: ConNombre & { alsoCovers: ConNombre[] }, productIds: string[]): string[] {
  return [saldo, ...(saldo.alsoCovers ?? [])].filter(c => productIds.includes(c.productId)).map(c => c.product.name)
}

/** Lo comprado, clase por clase: TODAS, por nombre, con su tipo si se leyó. Lee OTRAS_NOMBRES. */
export function clasesCompradas(saldo: ConNombre & { alsoCovers: ConNombre[] }): (Pick<Clase, 'id' | 'name'> & Partial<Clase>)[] {
  return [saldo, ...(saldo.alsoCovers ?? [])]
    .map(c => ({ id: c.productId, name: c.product.name, type: c.product.type }))
    .sort((a, b) => porNombre(a.name, b.name))
}

// Las tres formas quitan `alsoCovers`, y lo de UNA sola clase sale idéntico a como salía antes de que existiera.

/** Lo comprado: sólo cambia `product.name`, con TODAS. Lee OTRAS_NOMBRES. */
export function conNombreJunto<T extends { product: { name: string }; alsoCovers: { product: { name: string } }[] }>(
  x: T,
): Omit<T, 'alsoCovers'> {
  const { alsoCovers, ...resto } = x
  if (!alsoCovers?.length) return resto
  return { ...resto, product: { ...x.product, name: nombreJunto([x.product.name, ...alsoCovers.map(o => o.product.name)]) } }
}

type ClaseConBanderas = Clase & Banderas
type Otra = { productId: string; product: ClaseConBanderas }

/** Por nombre, las que pasan el primer filtro que deja alguna; si ninguno deja, todas. */
function lasQue(primera: ClaseConBanderas, otras: Otra[], ...filtros: ((p: ClaseConBanderas) => boolean)[]): ClaseConBanderas[] {
  const todas = [primera, ...otras.map(o => o.product)].sort((a, b) => porNombre(a.name, b.name))
  return filtros.map(sirve => todas.filter(sirve)).find(quedan => quedan.length) ?? todas
}

/**
 * A la ALUMNA. `product.name` y `covers`: las que pasan `sirve`, sin banderas (tampoco en `product`). `alsoProductIds`: todas las adicionales.
 * Lee OTRAS_CLASES, y `product` con CLASE_CON_BANDERAS.
 */
export function comoSeOfrece<T extends { product: ClaseConBanderas; alsoCovers: Otra[] }>(
  x: T,
  sirve: (p: ClaseConBanderas) => boolean,
): Omit<T, 'alsoCovers' | 'product'> & { product: Omit<T['product'], keyof Banderas>; alsoProductIds?: string[]; covers?: Clase[] } {
  const { alsoCovers, ...leido } = x
  // `leido` trae `product` para que la respuesta conserve el orden de sus llaves; los dos `return` lo reemplazan, y TypeScript no lo ve.
  const resto = leido as unknown as Omit<T, 'alsoCovers' | 'product'>
  const { allowCreditRedemption, active, deletedAt, ...product } = x.product as T['product']
  if (!alsoCovers?.length) return { ...resto, product }
  // Si hoy ninguna sirve (la única que acepta paquetes se archivó), el saldo se sigue enseñando, pero la que la DUEÑA apagó no reaparece.
  const usables = lasQue(x.product, alsoCovers, sirve, p => p.allowCreditRedemption)
  return {
    ...resto,
    product: { ...product, name: nombreJunto(usables.map(c => c.name)) },
    alsoProductIds: otrasClases(x),
    covers: usables.map(({ id, name, type }) => ({ id, name, type })),
  }
}

type ParaElPanel<T> = Omit<T, 'alsoCovers'> & { alsoProductIds?: string[]; covers?: (Clase & Partial<Banderas>)[] }

/**
 * Al panel. `covers`: todas, con sus banderas si hay `sirve`. `product.name`: las que pasan `sirve` (es lo que la CAJERA lee en la tablet).
 * `alsoProductIds`: todas las adicionales. Lee OTRAS_CLASES, y `product` con `type`; con `sirve`, con CLASE_CON_BANDERAS. Son dos firmas
 * para que olvidarlo en un `select` no compile: la primera clase saldría incompleta en `covers`.
 */
export function conTodasSusClases<T extends { product: Clase; alsoCovers: Otra[] }>(x: T): ParaElPanel<T>
export function conTodasSusClases<T extends { product: ClaseConBanderas; alsoCovers: Otra[] }>(
  x: T,
  sirve: (p: ClaseConBanderas) => boolean,
): ParaElPanel<T>
export function conTodasSusClases<T extends { product: ClaseConBanderas; alsoCovers: Otra[] }>(
  x: T,
  sirve?: (p: ClaseConBanderas) => boolean,
): ParaElPanel<T> {
  const { alsoCovers, ...resto } = x
  if (!alsoCovers?.length) return resto
  const todas = lasQue(x.product, alsoCovers)
  const conNombre = sirve ? lasQue(x.product, alsoCovers, sirve) : todas
  return {
    ...resto,
    product: { ...x.product, name: nombreJunto(conNombre.map(c => c.name)) },
    alsoProductIds: otrasClases(x),
    covers: todas.map(({ id, name, type, allowCreditRedemption, active, deletedAt }) => ({
      id,
      name,
      type,
      ...(sirve && { allowCreditRedemption, active, deletedAt }),
    })),
  }
}
