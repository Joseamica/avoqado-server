/** hz:39ee10e9:D9 · Catálogo maestro en palabras: qué artículo cambia, en qué sucursal y de cuánto a cuánto. */
import { Prisma } from '@prisma/client'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import type { CatalogImportAppliedResult, CatalogImportPreviewResult } from '@/services/master-catalog/catalogImport.types'
import {
  catalogImportProposalMarkerV1,
  type CatalogImportStagedPayloadV1,
} from '@/services/master-catalog/catalogImportStagedPayload.service'
import { CATALOG_ITEM_DETAIL_SELECT, type CatalogItemDetailRow } from '@/services/master-catalog/catalogItem.types'
import type { CatalogPublicationPreview, CatalogPublicationPreviewLine, CatalogPublicationResult } from '@/types/master-catalog'
import prisma from '@/utils/prismaClient'
import { unidadLegible } from './tools/inventoryWaste'

/** Cuántos artículos trae `changes`, y cuántos caben en una frase; de lo demás se dice cuántos faltan. */
const EN_LA_LISTA = 20
const EN_EL_MENSAJE = 3

const CAMPOS: Record<string, string> = {
  cost: 'el costo',
  name: 'el nombre',
  description: 'la descripción',
  imageUrl: 'la foto',
  satProductKey: 'la clave de producto del SAT',
  satUnitKey: 'la clave de unidad del SAT',
  type: 'el tipo',
  unit: 'la unidad',
  sku: 'el SKU',
  kind: 'la clase de artículo',
  brandId: 'la marca',
  manufacturerId: 'el fabricante',
  familyId: 'la familia',
  presentationLabel: 'la presentación',
  productType: 'el tipo',
  taxRate: 'el IVA histórico',
  objetoImp: 'el objeto de impuesto histórico',
  iepsMode: 'el IEPS',
  iepsRate: 'la tasa del IEPS',
  iepsQuota: 'la cuota del IEPS',
  iepsQuotaUnit: 'la unidad de la cuota del IEPS',
  businessTypes: 'los giros',
  SALE_PRICE: 'el precio de venta',
  PURCHASE_COST: 'el costo',
}
/** Los que se dicen con su valor en la frase; los demás se nombran y su valor va en `changes`. */
const CON_VALOR = new Set(['cost', 'name', 'SALE_PRICE', 'PURCHASE_COST'])
const PALABRAS: Record<string, string> = {
  REGULAR: 'Artículo',
  FOOD_AND_BEV: 'Alimentos y bebidas',
  RETAIL_PRODUCT: 'Producto',
  PREPARED_DISH: 'Platillo',
  NONE: 'Sin IEPS',
  RATE: 'Por tasa',
  QUOTA: 'Por cuota',
  BOTH: 'Por tasa y por cuota',
}

interface Valor {
  campo: string
  de: string | null
  a: string | null
}

function legible(campo: string, valor: unknown, moneda = 'MXN'): string | null {
  if (valor === null || valor === undefined || valor === '') return null
  if (/^(cost|SALE_PRICE|PURCHASE_COST)$/.test(campo)) return formatoPesos(Number(valor)) + (moneda === 'MXN' ? '' : ` ${moneda}`)
  if (/Rate$/.test(campo)) return `${new Prisma.Decimal(String(valor)).mul(100)} %`
  if (campo === 'iepsQuota') return `$${new Prisma.Decimal(String(valor))}`
  if (campo === 'unit' || campo === 'iepsQuotaUnit') return unidadLegible(String(valor))
  if (/^(type|productType|kind|iepsMode)$/.test(campo)) return PALABRAS[String(valor)] ?? String(valor)
  if (Array.isArray(valor)) return [...valor].sort().join(', ')
  const texto = String(valor)
  return texto.length > 120 ? `${texto.slice(0, 119)}…` : texto
}
const llave = (campo: string) => campo.split(':')[0]
const nombreDe = (campo: string) => {
  const [cual, moneda] = campo.split(':')
  return CAMPOS[cual] + (moneda && moneda !== 'MXN' ? ` en ${moneda}` : '')
}
const entreComillas = (v: Valor, texto: string) => (v.campo === 'name' ? `«${texto}»` : texto)

/** «el costo pasa de $80.00 a $90.00; también cambian la foto y la unidad». */
function enFrase(valores: Valor[]): string {
  const dichos = valores
    .filter(v => CON_VALOR.has(llave(v.campo)))
    .map(v => {
      const campo = nombreDe(v.campo)
      if (v.de === null) return `${campo} queda en ${entreComillas(v, v.a!)}`
      if (v.a === null) return `se quita ${campo}, que es de ${entreComillas(v, v.de)}`
      return `${campo} pasa de ${entreComillas(v, v.de)} a ${entreComillas(v, v.a)}`
    })
  const otros = valores.filter(v => !CON_VALOR.has(llave(v.campo))).map(v => nombreDe(v.campo))
  const cambian = otros.length > 1 || otros[0]?.startsWith('los ') ? 'cambian' : 'cambia'
  return [dichos.length && enLista(dichos), otros.length && `${dichos.length ? 'también ' : ''}${cambian} ${enLista(otros)}`]
    .filter(Boolean)
    .join('; ')
}
const sinArticulo = (campo: string) => nombreDe(campo).replace(/^(el|la|los) /, '')
const enDatos = (valores: Valor[]) => valores.map(v => ({ field: sinArticulo(v.campo), from: v.de, to: v.a }))
const cuantos = (n: number, uno: string, varios: string) => `${n.toLocaleString('es-MX')} ${n === 1 ? uno : varios}`
/** «La lista enseña los primeros 20; faltan 5.» */
const cuantosFaltan = (total: number) =>
  total > EN_LA_LISTA
    ? `La lista enseña los primeros ${EN_LA_LISTA}; ${total - EN_LA_LISTA === 1 ? 'falta 1' : `faltan ${(total - EN_LA_LISTA).toLocaleString('es-MX')}`}.`
    : 'Están en la lista.'
const juntas = (frases: Array<string | false | undefined>) => frases.filter(Boolean).join(' ')

// ── Publicar en las sucursales ───────────────────────────────────────────────

const cambiaron = (linea: CatalogPublicationPreviewLine): Valor[] =>
  linea.fields
    .filter(f => f.field !== 'active' && JSON.stringify(f.before) !== JSON.stringify(f.after))
    .map(f => ({ campo: f.field, de: legible(f.field, f.before), a: legible(f.field, f.after) }))
/** Lo que la sucursal tiene distinto y ya se decidió dejarle (`APPROVE_LOCAL_OVERRIDE`), o falta decidir (`UNDECIDED`). */
const deLaSucursal = (linea: CatalogPublicationPreviewLine, decision: string): Valor[] =>
  linea.fields
    .filter(f => f.decision === decision)
    .map(f => ({ campo: f.field, de: legible(f.field, f.before), a: legible(f.field, f.proposed) }))
/** «su costo de $85.00 y su foto». */
const suyos = (valores: Valor[]) =>
  enLista(
    valores.map(
      v => `su ${sinArticulo(v.campo)}${v.de && CON_VALOR.has(v.campo) ? ` ${v.campo === 'name' ? `«${v.de}»` : `de ${v.de}`}` : ''}`,
    ),
  )
const porDecidir = (valores: Valor[]) =>
  enLista(
    valores.map(
      v =>
        nombreDe(v.campo) +
        (CON_VALOR.has(v.campo)
          ? ` (la sucursal tiene ${v.de ? entreComillas(v, v.de) : 'nada'} y el catálogo ${v.a ? entreComillas(v, v.a) : 'nada'})`
          : ''),
    ),
  )

/** Cómo se llama hoy cada producto y su sucursal. */
async function losProductos(organizationId: string, lineas: Array<{ productId: string }>) {
  const filas = await prisma.product.findMany({
    where: { id: { in: lineas.map(l => l.productId) }, venue: { organizationId } },
    select: { id: true, name: true, price: true, venue: { select: { name: true } } },
    take: EN_LA_LISTA,
  })
  return new Map(filas.map(p => [p.id, p]))
}

export async function loQuePublica(organizationId: string, vista: CatalogPublicationPreview) {
  const { lines, operation } = vista
  const activa = operation === 'CATALOG_PRODUCT_ACTIVATION'
  const falta = lines.filter(l => l.diagnosticCode || deLaSucursal(l, 'UNDECIDED').length)
  const cambian = lines.filter(l => activa || cambiaron(l).length || deLaSucursal(l, 'APPROVE_LOCAL_OVERRIDE').length)
  const deQuien = vista.canConfirm ? cambian : falta
  const enLaLista = deQuien.slice(0, EN_LA_LISTA)
  const productos = await losProductos(organizationId, enLaLista)
  const donde = (l: { productId: string }) => `«${productos.get(l.productId)?.name}» en ${productos.get(l.productId)?.venue.name}`
  const sucursales = cuantos(new Set(deQuien.map(l => l.venueId)).size, 'sucursal', 'sucursales')
  const frase = (l: CatalogPublicationPreviewLine) => {
    if (activa) return `Se activa ${donde(l)}, con su precio de ${formatoPesos(productos.get(l.productId)!.price)}.`
    const respeta = deLaSucursal(l, 'APPROVE_LOCAL_OVERRIDE')
    const sinDecidir = deLaSucursal(l, 'UNDECIDED')
    if (!vista.canConfirm) return `${donde(l)}: ${l.diagnostic ?? `falta decidir ${porDecidir(sinDecidir)}.`}`
    return `${donde(l)}: ${[enFrase(cambiaron(l)), respeta.length && `la sucursal conserva ${suyos(respeta)}`].filter(Boolean).join('; ')}.`
  }
  const pocos = deQuien.length <= EN_EL_MENSAJE
  const message = juntas([
    !vista.canConfirm && 'Todavía no se puede publicar.',
    !deQuien.length && 'Nada cambia: esos productos ya están como en el catálogo.',
    ...(pocos ? enLaLista.map(frase) : []),
    !pocos && `${vista.canConfirm ? 'Cambian' : 'Hay que revisar'} ${cuantos(deQuien.length, 'producto', 'productos')} en ${sucursales}.`,
    !pocos && cuantosFaltan(deQuien.length),
    vista.canConfirm && !activa && !!deQuien.length && 'Los precios de venta no cambian.',
  ])
  return {
    message,
    changes: enLaLista.map(l => ({
      product: productos.get(l.productId)?.name,
      venue: productos.get(l.productId)?.venue.name,
      ...(activa ? { active: { from: false, to: true } } : { values: enDatos(cambiaron(l)) }),
      ...(deLaSucursal(l, 'APPROVE_LOCAL_OVERRIDE').length
        ? { keptFromVenue: deLaSucursal(l, 'APPROVE_LOCAL_OVERRIDE').map(v => ({ field: sinArticulo(v.campo), value: v.de })) }
        : {}),
      ...(vista.canConfirm ? {} : { pending: l.diagnostic ?? porDecidir(deLaSucursal(l, 'UNDECIDED')) }),
    })),
    totalChanges: deQuien.length,
  }
}

/** Lo que quedó: sale de lo guardado, así que repetir la confirmación contesta lo mismo. */
export async function loQuePublico(
  organizationId: string,
  r: CatalogPublicationResult | { state: 'IN_PROGRESS'; retryAfterSeconds: number },
) {
  if (r.state === 'IN_PROGRESS')
    return `Todavía se está publicando. Pregunta otra vez en ${cuantos(r.retryAfterSeconds, 'segundo', 'segundos')}.`
  const quedaron = r.lines.filter(l => l.status === 'APPLIED')
  if (!quedaron.length) return 'No cambió nada: esos productos ya estaban como en el catálogo.'
  const sucursales = cuantos(new Set(quedaron.map(l => l.venueId)).size, 'sucursal', 'sucursales')
  if (quedaron.length > EN_EL_MENSAJE) return `Quedaron publicados ${cuantos(quedaron.length, 'producto', 'productos')} en ${sucursales}.`
  const productos = await losProductos(organizationId, quedaron)
  const nombres = enLista(quedaron.map(l => `«${productos.get(l.productId)?.name}» en ${productos.get(l.productId)?.venue.name}`))
  if (r.operation === 'CATALOG_PRODUCT_ACTIVATION') return `Quedó activo ${nombres}.`
  return `${quedaron.length === 1 ? 'Quedó publicado' : 'Quedaron publicados'} ${nombres}.`
}

// ── Importar al catálogo ─────────────────────────────────────────────────────

const enElArchivo = (organizationId: string, batchId: string, sourceSheet: string) => ({ organizationId, batchId, sourceSheet })

/** Cuántos artículos trae de cada cosa y los primeros, con lo que se va a guardar. */
async function losDelArchivo(organizationId: string, batchId: string) {
  const [lineas, conteo] = await Promise.all([
    prisma.catalogImportLine.findMany({
      where: enElArchivo(organizationId, batchId, 'Items'),
      select: { payload: true, catalogItemId: true },
      orderBy: { sourceRow: 'asc' },
      take: EN_LA_LISTA,
    }),
    prisma.$queryRaw<Array<{ que: string; n: number }>>`
      SELECT "payload"->'command'->>'operation' AS que, count(*)::int AS n FROM "CatalogImportLine"
      WHERE "batchId" = ${batchId} AND "organizationId" = ${organizationId} AND "sourceSheet" = 'Items' GROUP BY 1`,
  ])
  const n = (que: string) => conteo.find(c => c.que === que)?.n ?? 0
  const partes = [
    n('CREATE') && cuantos(n('CREATE'), 'nuevo', 'nuevos'),
    n('UPDATE') && `${n('UPDATE').toLocaleString('es-MX')} por actualizar`,
    n('RETIRE') && `${n('RETIRE').toLocaleString('es-MX')} por retirar`,
  ].filter(Boolean) as string[]
  return { lineas, partes, n, total: conteo.reduce((s, c) => s + c.n, 0) }
}
const elArticulo = (i: { name: string; sku: string }) => `«${i.name}» (${i.sku})`

export async function loQueImporta(organizationId: string, vista: CatalogImportPreviewResult) {
  if (!vista.canConfirm)
    return {
      message: vista.errorCount
        ? `El archivo tiene ${cuantos(vista.errorCount, 'error', 'errores')} y no se puede importar. Corrígelo y súbelo otra vez.`
        : 'El archivo es demasiado grande para importarlo de una vez. Pártelo en varios y súbelos por separado.',
      changes: [],
      totalChanges: 0,
    }
  const { lineas, partes, total } = await losDelArchivo(organizationId, vista.importBatchId)
  const payloads = lineas.map(l => l.payload as unknown as CatalogImportStagedPayloadV1)
  const nuevos = payloads.flatMap(p => (p.command.operation === 'RETIRE' ? [] : [p.command.input]))
  const deHoy = (where: { id: { in: string[] } }) => ({
    where: { organizationId, ...where },
    select: { id: true, name: true },
  })
  const [hoy, marcas, fabricantes, familias, propuestas, ligas] = await Promise.all([
    prisma.catalogItem.findMany({
      where: { organizationId, id: { in: lineas.flatMap(l => l.catalogItemId ?? []) } },
      select: CATALOG_ITEM_DETAIL_SELECT,
      take: EN_LA_LISTA,
    }),
    prisma.catalogBrand.findMany({ ...deHoy({ id: { in: nuevos.map(i => i.brandId) } }), take: EN_LA_LISTA }),
    prisma.catalogManufacturer.findMany({ ...deHoy({ id: { in: nuevos.map(i => i.manufacturerId) } }), take: EN_LA_LISTA }),
    prisma.catalogFamily.findMany({ ...deHoy({ id: { in: nuevos.map(i => i.familyId) } }), take: EN_LA_LISTA }),
    prisma.$queryRaw<Array<{ tipo: string; nombre: string; total: number }>>`
      SELECT tipo, nombre, count(*) OVER ()::int AS total FROM (
        SELECT DISTINCT ON (p->>'capacityMarker') p->>'referenceType' AS tipo, p->>'name' AS nombre
        FROM "CatalogImportLine" l CROSS JOIN LATERAL jsonb_array_elements(l."payload"->'referenceProposals') p
        WHERE l."batchId" = ${vista.importBatchId} AND l."organizationId" = ${organizationId} AND l."sourceSheet" = 'Items'
        ORDER BY p->>'capacityMarker', l."sourceRow") x
      ORDER BY tipo, nombre LIMIT ${EN_LA_LISTA}`,
    prisma.catalogImportLine.count({ where: enElArchivo(organizationId, vista.importBatchId, 'VenueBindingRequests') }),
  ])
  const porId = new Map(hoy.map(i => [i.id, i]))
  const nombres = new Map([
    ...[...marcas, ...fabricantes, ...familias].map(x => [x.id, x.name] as const),
    ...payloads.flatMap(p => p.referenceProposals.map(r => [catalogImportProposalMarkerV1(r), r.name] as const)),
  ])
  const antes = (i: CatalogItemDetailRow): Map<string, string | null> =>
    new Map(
      Object.entries({
        ...i,
        brandId: i.brand.name,
        manufacturerId: i.manufacturer.name,
        familyId: i.family.name,
        businessTypes: i.businessTypes.map(b => b.businessType),
        ...Object.fromEntries(i.prices.filter(p => p.active).map(p => [`${p.kind}:${p.currency}`, p.amount])),
      }).flatMap(([campo, v]) => {
        const [cual, moneda] = campo.split(':')
        return CAMPOS[cual] ? [[campo, legible(cual, v, moneda)] as const] : []
      }),
    )
  const articulos = payloads.map(({ command }, n) => {
    const actual = porId.get(lineas[n].catalogItemId ?? '')
    if (command.operation === 'RETIRE') return { que: 'retire' as const, ...elDe(actual!), valores: [] as Valor[] }
    const { input } = command
    const de = actual ? antes(actual) : new Map<string, string | null>()
    const a = new Map<string, string | null>([
      ...Object.keys(CAMPOS)
        .filter(campo => campo in input)
        .map(campo => {
          const v = input[campo as keyof typeof input]
          return [
            campo,
            legible(campo, /^(brand|manufacturer|family)Id$/.test(campo) ? (nombres.get(String(v)) ?? 'una nueva') : v),
          ] as const
        }),
      ...input.organizationValues.map(v => [`${v.kind}:${v.currency}`, legible(v.kind, v.amount, v.currency)] as const),
    ])
    return {
      que: actual ? ('update' as const) : ('create' as const),
      ...elDe(actual ?? input),
      valores: [...new Set([...a.keys(), ...de.keys()])]
        .map(campo => ({ campo, de: de.get(campo) ?? null, a: a.get(campo) ?? null }))
        .filter(v => v.de !== v.a),
    }
  })
  const frase = (x: (typeof articulos)[number]) => {
    if (x.que === 'retire') return `Se retira ${elArticulo(x)} del catálogo, y ya no se puede regresar.`
    if (x.que === 'update') return x.valores.length ? `${elArticulo(x)}: ${enFrase(x.valores)}.` : `${elArticulo(x)} queda igual.`
    const precios = x.valores
      .filter(v => /^(SALE_PRICE|PURCHASE_COST)/.test(v.campo))
      .map(v => `${nombreDe(v.campo).replace('el ', '')} de ${v.a}`)
    return `Se agrega ${elArticulo(x)}, con ${enLista(precios)}.`
  }
  const pocos = total <= EN_EL_MENSAJE
  const REFERENCIA: Record<string, string> = { BRAND: 'la marca', MANUFACTURER: 'el fabricante', FAMILY: 'la familia' }
  const creadas = propuestas.slice(0, 5).map(p => `${REFERENCIA[p.tipo]} «${p.nombre}»`)
  const demas = (propuestas[0]?.total ?? 0) - creadas.length
  return {
    message: juntas([
      ...(pocos ? articulos.map(frase) : []),
      !pocos && `El archivo trae ${cuantos(total, 'artículo', 'artículos')}: ${enLista(partes)}.`,
      !pocos && cuantosFaltan(total),
      !!creadas.length &&
        `También se ${creadas.length + demas === 1 ? 'crea' : 'crean'} ${enLista(demas ? [...creadas, `${demas} más`] : creadas)}.`,
      !!ligas && `El archivo pide ligar ${cuantos(ligas, 'producto', 'productos')} de sucursal: eso no se hace aquí.`,
      'Las sucursales no cambian hasta que lo publiques.',
    ]),
    changes: articulos.map(({ que, name, sku, valores }) => ({ item: name, sku, action: que, values: enDatos(valores) })),
    totalChanges: total,
    ...(propuestas.length ? { newReferences: propuestas.map(p => `${REFERENCIA[p.tipo].replace(/^(la|el) /, '')} ${p.nombre}`) } : {}),
  }
}
const elDe = ({ name, sku }: { name: string; sku: string }) => ({ name, sku })

export async function loQueImporto(organizationId: string, r: CatalogImportAppliedResult) {
  const { partes, n } = await losDelArchivo(organizationId, r.importBatchId)
  const quedaron = [
    n('CREATE') && cuantos(n('CREATE'), 'artículo nuevo', 'artículos nuevos'),
    n('UPDATE') && cuantos(n('UPDATE'), 'actualizado', 'actualizados'),
    n('RETIRE') && cuantos(n('RETIRE'), 'retirado', 'retirados'),
  ].filter(Boolean) as string[]
  return partes.length
    ? `Quedó importado en el catálogo: ${enLista(quedaron)}. Las sucursales no cambian hasta que lo publiques.`
    : undefined
}
