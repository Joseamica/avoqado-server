import { type Prisma, type RawMaterialPresentation, UnitType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import AppError, { ConflictError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { type PresentationSet, assertValidPresentations } from '../../utils/productPresentations'
import { getUnitType } from '../../utils/unitConversion'
import { withDeadlockRetry } from '../../utils/serializableRetry'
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
   * El nombre con que estaba guardada, si la renombraron (hz:2f62da98:D2). La factura y lo aprendido del proveedor guardan el NOMBRE de la
   * presentación: con esto toman el nuevo en la misma transacción. Sin él (una pestaña vieja, el MCP), como siempre.
   */
  previousName?: string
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
 * Reemplaza el conjunto completo de presentaciones de un insumo (patrón
 * replace-all, como el editor de horarios de staff): valida TODO antes de
 * borrar, así un input inválido nunca deja al insumo sin configuración.
 */
export async function setPresentations(
  venueId: string,
  rawMaterialId: string,
  presentations: PresentationInput[],
  staffId?: string,
): Promise<RawMaterialPresentation[]> {
  const rawMaterial = await assertRawMaterialInVenue(venueId, rawMaterialId)

  // Validar ANTES de tocar la base (nombres únicos, sin chocar con la unidad
  // base, factores finitos > 0). Los mensajes salen en español al usuario.
  try {
    assertValidPresentations({
      baseUnit: rawMaterial.unit,
      presentations: presentations.map(p => ({ name: p.name.trim(), factorToBase: p.factorToBase })),
    })
  } catch (error) {
    throw new AppError(error instanceof Error ? error.message : 'Presentaciones inválidas', 400)
  }

  const conEmpaque = presentations.filter(p => p.tareWeight != null)
  if (conEmpaque.length > 0 && getUnitType(rawMaterial.unit) !== UnitType.WEIGHT) {
    throw new AppError('El empaque vacío sólo aplica a insumos que se miden por peso (kilos, gramos…)', 400)
  }
  for (const p of conEmpaque) {
    const tara = new Decimal(p.tareWeight!)
    if (!tara.isFinite() || tara.isNegative()) throw new AppError(`El empaque vacío de «${p.name.trim()}» debe ser 0 o más`, 400)
  }

  const onePurchase = presentations.filter(p => p.isPurchase).length
  if (onePurchase > 1) throw new AppError('Sólo una presentación puede ser la unidad de compra', 400)
  const oneDefaultOut = presentations.filter(p => p.isDefaultOut).length
  if (oneDefaultOut > 1) throw new AppError('Sólo una presentación puede ser la unidad de salida por defecto', 400)

  const renombradas = presentations
    .map(p => ({ antes: p.previousName?.trim() ?? '', ahora: p.name.trim() }))
    .filter(r => r.antes && r.antes !== r.ahora)
  const nombresDeAntes = renombradas.map(r => r.antes)
  if (new Set(nombresDeAntes).size !== nombresDeAntes.length) {
    throw new AppError('Dos presentaciones no pueden venir de la misma. Vuelve a abrir el insumo e inténtalo otra vez.', 400)
  }

  // Repite sola si choca con «preparar», que también escribe los códigos aprendidos del proveedor (40P01).
  const { saved, aplicadas } = await withDeadlockRetry(
    async tx => {
      // Las facturas sin preparar que usan el nombre viejo se bloquean PRIMERO (factura → insumo, como al identificar y al preparar): si
      // alguien está preparando una, se espera y, ya preparada, sale sola de la lista; su orden conserva el nombre con que nació.
      const facturas = renombradas.length
        ? await tx.$queryRaw<{ id: string }[]>`
          SELECT f.id FROM "PurchaseOrderInvoice" f
          WHERE f."venueId" = ${venueId} AND f."inventoryPreparedAt" IS NULL AND f."inventoryReceivedAt" IS NULL
            AND EXISTS (
              SELECT 1 FROM "PurchaseOrderInvoiceLine" l
              WHERE l."invoiceId" = f.id AND l."rawMaterialId" = ${rawMaterialId} AND l."presentationName" = ANY(${nombresDeAntes}::text[])
            )
          ORDER BY f.id FOR UPDATE`
        : []

      // Candado de fila sobre el insumo padre ANTES de borrar. Sin esto, dos
      // guardados simultáneos del MISMO insumo se intercalan en READ COMMITTED:
      // cada uno borra lo que alcanza a ver y luego inserta lo suyo, y el
      // resultado es la UNIÓN de ambos en vez del reemplazo que el usuario pidió
      // (una presentación borrada "revive"). Con nombres repetidos, además,
      // reventaba con P2002 en `createMany`. El lock serializa los replace-all
      // del mismo insumo; insumos distintos siguen en paralelo.
      await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${rawMaterialId} FOR UPDATE`

      // El empaque vacío que ya tenía cada presentación, por nombre, para conservarlo si la petición no lo trae (ya bajo el candado).
      const antes = await tx.rawMaterialPresentation.findMany({
        where: { rawMaterialId, venueId },
        select: { name: true, tareWeight: true, factorToBase: true },
        take: 100,
      })
      const taraDe = (p: PresentationInput) =>
        p.tareWeight === undefined
          ? (antes.find(a => a.name === (p.previousName?.trim() || p.name.trim()))?.tareWeight?.toString() ?? null)
          : p.tareWeight === null
            ? null
            : p.tareWeight.toString()

      await tx.rawMaterialPresentation.deleteMany({ where: { rawMaterialId, venueId } })
      if (presentations.length === 0) return { saved: [], aplicadas: [] }
      await tx.rawMaterialPresentation.createMany({
        data: presentations.map(p => ({
          rawMaterialId,
          venueId,
          name: p.name.trim(),
          factorToBase: p.factorToBase.toString(),
          tareWeight: taraDe(p),
          isPurchase: p.isPurchase ?? false,
          isDefaultOut: p.isDefaultOut ?? false,
        })),
      })
      // El panel reenvía solo el guardado si se pierde la respuesta: si el insumo ya está como se pide, esto ya se aplicó. Sin esto, repetir
      // un intercambio de nombres lo deshacía en las facturas (Codex r1 #1).
      const yaEstaba =
        renombradas.length > 0 &&
        presentations.every(p => antes.some(a => a.name === p.name.trim() && a.factorToBase.equals(p.factorToBase)))
      if (renombradas.length > 0 && !yaEstaba) {
        // Con el insumo bloqueado nadie más identifica. Una factura que tomó el nombre viejo justo antes no está en la lista de arriba, y
        // bloquearla ahora sería al revés de «preparar»: se pide guardar otra vez (Codex r1 #2).
        const sinBloquear = await tx.purchaseOrderInvoiceLine.count({
          where: {
            rawMaterialId,
            presentationName: { in: nombresDeAntes },
            invoice: { venueId, inventoryPreparedAt: null, inventoryReceivedAt: null, id: { notIn: facturas.map(f => f.id) } },
          },
        })
        if (sinBloquear > 0) {
          throw new ConflictError('Alguien usó esta presentación en una factura mientras guardabas. Vuelve a guardar.')
        }
        // Un solo UPDATE por tabla: intercambiar dos nombres no los mezcla.
        const nuevos = renombradas.map(r => r.ahora)
        await tx.$executeRaw`
        UPDATE "PurchaseOrderInvoiceLine" l SET "presentationName" = r.ahora
        FROM unnest(${nombresDeAntes}::text[], ${nuevos}::text[]) AS r(antes, ahora)
        WHERE l."invoiceId" = ANY(${facturas.map(f => f.id)}::text[]) AND l."rawMaterialId" = ${rawMaterialId} AND l."presentationName" = r.antes`
        await tx.$executeRaw`
        UPDATE "SupplierItemCode" c SET "presentationName" = r.ahora, "updatedAt" = (now() AT TIME ZONE 'UTC')
        FROM unnest(${nombresDeAntes}::text[], ${nuevos}::text[]) AS r(antes, ahora)
        WHERE c."venueId" = ${venueId} AND c."rawMaterialId" = ${rawMaterialId} AND c."presentationName" = r.antes`
      }
      const saved = await tx.rawMaterialPresentation.findMany({
        where: { rawMaterialId, venueId },
        orderBy: [{ isPurchase: 'desc' }, { factorToBase: 'desc' }],
      })
      return { saved, aplicadas: yaEstaba ? [] : renombradas }
    },
    { etiqueta: 'setPresentations' },
  )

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
      })),
      ...(aplicadas.length > 0 ? { renombradas: aplicadas } : {}),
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
