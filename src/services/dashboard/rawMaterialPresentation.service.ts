import { type Prisma, type RawMaterialPresentation, type Unit, UnitType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import AppError from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { type PresentationSet, assertValidPresentations } from '../../utils/productPresentations'
import { getUnitType } from '../../utils/unitConversion'
import { logAction } from './activity-log.service'

/**
 * Presentaciones de compra/salida por insumo (CEDIS): "compro en caja, remisiono
 * en cono o kilos". Esta capa SÓLO lee/escribe la configuración; la aritmética
 * vive en `src/utils/productPresentations.ts` (puro, testeable).
 *
 * Invariante: el stock SIEMPRE se contabiliza en la unidad base del insumo
 * (`RawMaterial.unit`). Las presentaciones son un tema de ENTRADA/SALIDA — se
 * convierte a base antes de tocar `currentStock` o `StockBatch`. Un insumo sin
 * presentaciones se comporta byte-idéntico a hoy.
 */

export interface PresentationInput {
  name: string
  factorToBase: number | string
  isPurchase?: boolean
  isDefaultOut?: boolean
  /**
   * «Empaque vacío» (CEDIS, hz:8c61d087:D1): lo que pesa el empaque solo, en la unidad base. Sólo insumos que se miden por peso.
   * `undefined` CONSERVA el que ya tenía esa presentación (una pestaña vieja del panel o el MCP mandan la lista sin el dato, y el
   * reemplazo lo borraría en silencio); `null` lo quita.
   */
  tareWeight?: number | string | null
  /**
   * «Precio de surtido» (CEDIS fase 2, hz:5e629f81:D4): lo que dice la remisión por cada una, en pesos con IVA. No toca el costo.
   * Misma regla que el empaque vacío: `undefined` lo CONSERVA, `null` lo quita.
   */
  transferPrice?: number | string | null
}

type Client = Prisma.TransactionClient | typeof prisma

/**
 * Carga el `PresentationSet` de un insumo para alimentar al resolver puro.
 * Devuelve `null` si el insumo no tiene presentaciones configuradas — el caller
 * debe entonces seguir el camino de hoy (`convertUnit`), sin cambio de conducta.
 */
export async function getPresentationSet(rawMaterialId: string, client: Client = prisma): Promise<PresentationSet | null> {
  const rawMaterial = await client.rawMaterial.findUnique({
    where: { id: rawMaterialId },
    select: { unit: true, presentations: { select: { name: true, factorToBase: true } } },
  })
  if (!rawMaterial || rawMaterial.presentations.length === 0) return null
  return {
    baseUnit: rawMaterial.unit,
    presentations: rawMaterial.presentations.map(p => ({ name: p.name, factorToBase: p.factorToBase })),
  }
}

/** Lista las presentaciones de un insumo (para pantallas de configuración). */
export async function listPresentations(venueId: string, rawMaterialId: string): Promise<RawMaterialPresentation[]> {
  await assertRawMaterialInVenue(venueId, rawMaterialId)
  return prisma.rawMaterialPresentation.findMany({
    where: { rawMaterialId, venueId },
    orderBy: [{ isPurchase: 'desc' }, { factorToBase: 'desc' }],
  })
}

/**
 * Una lista de presentaciones, comparable sin importar el orden ni si el número viene de la base o de la petición: los dos con los 6
 * decimales que guarda la columna, o repetir un guardado tecleado con más parecería el cambio de otra persona.
 */
type Comparable = {
  name: string
  factorToBase: unknown
  tareWeight?: unknown
  transferPrice?: unknown
  isPurchase?: boolean
  isDefaultOut?: boolean
}
const foto = (lista: Comparable[]) => {
  const numero = (v: unknown) => (v == null ? null : new Decimal(v as Decimal.Value).toFixed(6))
  return lista
    .map(p => [p.name.trim(), numero(p.factorToBase), numero(p.tareWeight), numero(p.transferPrice), !!p.isPurchase, !!p.isDefaultOut])
    .map(p => JSON.stringify(p))
    .sort()
    .join()
}

export function exigirPresentacionesValidas(unidad: Unit, presentations: PresentationInput[]): void {
  // Validar ANTES de tocar la base (nombres únicos, sin chocar con la unidad
  // base, factores finitos > 0). Los mensajes salen en español al usuario.
  try {
    assertValidPresentations({
      baseUnit: unidad,
      presentations: presentations.map(p => ({ name: p.name.trim(), factorToBase: p.factorToBase })),
    })
  } catch (error) {
    throw new AppError(error instanceof Error ? error.message : 'Presentaciones inválidas', 400)
  }

  const conEmpaque = presentations.filter(p => p.tareWeight != null)
  if (conEmpaque.length > 0 && getUnitType(unidad) !== UnitType.WEIGHT) {
    throw new AppError('El empaque vacío sólo aplica a insumos que se miden por peso (kilos, gramos…)', 400)
  }
  for (const p of conEmpaque) {
    const tara = new Decimal(p.tareWeight!)
    if (!tara.isFinite() || tara.isNegative()) throw new AppError(`El empaque vacío de «${p.name.trim()}» debe ser 0 o más`, 400)
  }

  for (const p of presentations.filter(p => p.transferPrice != null)) {
    const precio = new Decimal(p.transferPrice!)
    if (!precio.isFinite() || precio.isNegative()) throw new AppError(`El precio de surtido de «${p.name.trim()}» debe ser 0 o más`, 400)
  }

  const onePurchase = presentations.filter(p => p.isPurchase).length
  if (onePurchase > 1) throw new AppError('Sólo una presentación puede ser la unidad de compra', 400)
  const oneDefaultOut = presentations.filter(p => p.isDefaultOut).length
  if (oneDefaultOut > 1) throw new AppError('Sólo una presentación puede ser la unidad de salida por defecto', 400)
}

/**
 * Reemplaza el conjunto completo de presentaciones de un insumo (patrón
 * replace-all, como el editor de horarios de staff): valida TODO antes de
 * borrar, así un input inválido nunca deja al insumo sin configuración.
 *
 * `lasQueVio`: las que tenía a la vista quien guarda (el panel). Sin eso (pestaña vieja o MCP) no se compara.
 */
export async function setPresentations(
  venueId: string,
  rawMaterialId: string,
  presentations: PresentationInput[],
  staffId?: string,
  lasQueVio?: PresentationInput[],
): Promise<RawMaterialPresentation[]> {
  const rawMaterial = await assertRawMaterialInVenue(venueId, rawMaterialId)

  exigirPresentacionesValidas(rawMaterial.unit, presentations)

  const saved = await prisma.$transaction(async tx => {
    // Candado de fila sobre el insumo padre ANTES de borrar. Sin esto, dos
    // guardados simultáneos del MISMO insumo se intercalan en READ COMMITTED:
    // cada uno borra lo que alcanza a ver y luego inserta lo suyo, y el
    // resultado es la UNIÓN de ambos en vez del reemplazo que el usuario pidió
    // (una presentación borrada "revive"). Con nombres repetidos, además,
    // reventaba con P2002 en `createMany`. El lock serializa los replace-all
    // del mismo insumo; insumos distintos siguen en paralelo.
    await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${rawMaterialId} FOR UPDATE`

    // Lo que ya tenía cada presentación, por nombre, para conservarlo si la petición no lo trae (ya bajo el candado).
    const antes = await tx.rawMaterialPresentation.findMany({
      where: { rawMaterialId, venueId },
      select: { name: true, factorToBase: true, tareWeight: true, transferPrice: true, isPurchase: true, isDefaultOut: true },
      take: 100,
    })
    // Se reemplaza el conjunto COMPLETO: guardar sobre una lista que ya cambió borraría en silencio lo que otra persona acaba de poner (un
    // precio, un empaque, una presentación entera). Si ya está como se pide, es el mismo guardado que se repite tras perder la respuesta.
    if (lasQueVio && foto(antes) !== foto(lasQueVio) && foto(antes) !== foto(presentations))
      throw new AppError(
        'Alguien cambió las presentaciones mientras las editabas. No se guardó nada: revisa cómo quedaron y vuelve a hacer tu cambio.',
        409,
        true,
        'PRESENTATIONS_CHANGED',
      )
    // Con el mismo nombre, lo que no viene se conserva, como el empaque vacío. Una pestaña abierta antes de que existiera el precio nunca
    // lo manda: si ahí se cambia un nombre, el precio se perdería sin que nadie lo vea. Sólo quitar una es a propósito.
    const seVaConPrecio = antes.find(a => a.transferPrice != null && !presentations.some(p => p.name.trim() === a.name))
    const nadieDiceSuPrecio = !lasQueVio && presentations.every(p => p.transferPrice === undefined)
    if (seVaConPrecio && nadieDiceSuPrecio && presentations.some(p => !antes.some(a => a.name === p.name.trim())))
      throw new AppError(
        `«${seVaConPrecio.name}» tiene precio de surtido y se perdería con este cambio. Recarga la página y vuelve a hacerlo, o quita primero «${seVaConPrecio.name}» y luego agrega la otra.`,
        409,
      )
    const loGuardado = (p: PresentationInput, campo: 'tareWeight' | 'transferPrice') =>
      (p[campo] === undefined ? antes.find(a => a.name === p.name.trim())?.[campo] : p[campo])?.toString() ?? null

    await tx.rawMaterialPresentation.deleteMany({ where: { rawMaterialId, venueId } })
    if (presentations.length === 0) return []
    await tx.rawMaterialPresentation.createMany({
      data: presentations.map(p => ({
        rawMaterialId,
        venueId,
        name: p.name.trim(),
        factorToBase: p.factorToBase.toString(),
        tareWeight: loGuardado(p, 'tareWeight'),
        transferPrice: loGuardado(p, 'transferPrice'),
        isPurchase: p.isPurchase ?? false,
        isDefaultOut: p.isDefaultOut ?? false,
      })),
    })
    return tx.rawMaterialPresentation.findMany({
      where: { rawMaterialId, venueId },
      orderBy: [{ isPurchase: 'desc' }, { factorToBase: 'desc' }],
    })
  })

  // Fire-and-forget FUERA de la tx: una falla de auditoría no puede tumbar la
  // configuración recién guardada.
  void logAction({
    staffId,
    venueId,
    action: 'RAW_MATERIAL_PRESENTATIONS_UPDATED',
    entity: 'RawMaterial',
    entityId: rawMaterialId,
    data: {
      baseUnit: rawMaterial.unit,
      presentations: saved.map(p => ({
        name: p.name,
        factorToBase: p.factorToBase.toString(),
        tareWeight: p.tareWeight?.toString() ?? null,
        transferPrice: p.transferPrice?.toString() ?? null,
      })),
    },
  })

  return saved
}

/** Tenant isolation: el insumo DEBE pertenecer al venue del request. */
async function assertRawMaterialInVenue(venueId: string, rawMaterialId: string) {
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId },
    select: { id: true, unit: true },
  })
  if (!rawMaterial) throw new AppError('Insumo no encontrado', 404)
  return rawMaterial
}
