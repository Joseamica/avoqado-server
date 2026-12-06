/**
 * «Registrar producción» (hz:ddfcd1d0:D4, dirección B). La pieza horneada es un insumo «Lo hacemos aquí» dentro de la receta del
 * producto que se vende; producir es una ENTRADA de ese insumo, nada más. Vender, reembolsar y mermar siguen el camino de receta.
 *
 * Exactamente una vez: la corrida (con su clave) se inserta en la MISMA transacción que los lotes y los incrementos. Una
 * corrida guardada con la misma clave y el mismo contenido devuelve su resultado sin escribir nada; con otro contenido, 409.
 * Dos envíos a la vez con la misma clave: el índice único hace esperar al segundo hasta que el primero confirme (y entonces
 * devuelve lo guardado) o se deshaga (y entonces se aplica). No hay estado «en curso» ni la clave vence (Codex r2 #12 de A:
 * el middleware de `Idempotency-Key` guarda la respuesta DESPUÉS del commit y, tras una caída, dejaba sumar otra vez).
 */
import { createHash } from 'crypto'
import { Prisma, RawMaterialMovementType, Unit } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError, { ConflictError, NotFoundError } from '@/errors/AppError'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'

export interface RenglonDeProduccion {
  rawMaterialId: string
  quantity: number
}

export interface SolicitudDeProduccion {
  idempotencyKey: string
  items: RenglonDeProduccion[]
}

export interface RenglonProducido {
  rawMaterialId: string
  name: string
  unit: Unit
  quantity: string
  newStock: string
}

export interface ResultadoDeProduccion {
  runId: string
  replayed: boolean
  items: RenglonProducido[]
}

type Guardado = Omit<ResultadoDeProduccion, 'replayed'>

type InsumoBloqueado = {
  id: string
  name: string
  unit: Unit
  active: boolean
  deletedAt: Date | null
  producedInHouse: boolean
  costPerUnit: Prisma.Decimal
  perishable: boolean
  shelfLifeDays: number | null
}

/** Mismo tope que la entrada manual de insumo (`adjustStock`): un renglón de un millón o más casi siempre trae ceros de más. */
const TOPE_DE_COSTO = new Prisma.Decimal(1_000_000)

/** Huella del contenido: renglones ordenados por insumo y cantidad a 3 decimales (40 y 40.000 son lo mismo). */
export function huellaDeProduccion(items: RenglonDeProduccion[]): string {
  const normal = [...items]
    .sort((a, b) => (a.rawMaterialId < b.rawMaterialId ? -1 : a.rawMaterialId > b.rawMaterialId ? 1 : 0))
    .map(i => `${i.rawMaterialId}:${new Prisma.Decimal(i.quantity).toFixed(3)}`)
  return createHash('sha256').update(normal.join('|')).digest('hex')
}

function repetir(guardada: { requestHash: string; result: Prisma.JsonValue }, requestHash: string): ResultadoDeProduccion {
  if (guardada.requestHash !== requestHash) {
    throw new ConflictError('Esta clave ya registró otra producción. Cierra la ventana y vuelve a registrar.', 'PRODUCTION_KEY_REUSED')
  }
  return { ...(guardada.result as unknown as Guardado), replayed: true }
}

function leerGuardada(venueId: string, idempotencyKey: string) {
  return prisma.inventoryProductionRun.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: { requestHash: true, result: true },
  })
}

export async function registrarProduccion(
  venueId: string,
  staffId: string | undefined,
  { idempotencyKey, items }: SolicitudDeProduccion,
  origen: 'DASHBOARD' | 'MCP' = 'DASHBOARD',
  /** Por el MCP: `mcpProvenance(scope)`, qué app lo pidió (evidencia si un cliente dice «yo no fui»). Va al final de los datos. */
  procedencia?: Record<string, string>,
): Promise<ResultadoDeProduccion> {
  const requestHash = huellaDeProduccion(items)
  const yaGuardada = await leerGuardada(venueId, idempotencyKey)
  if (yaGuardada) return repetir(yaGuardada, requestHash)

  // En orden de id: dos corridas sobre los mismos insumos se bloquean en el mismo orden (un cruce con una venta, que bloquea en
  // el suyo, lo repite `withDeadlockRetry` entero, corrida incluida).
  const renglones = [...items].sort((a, b) => (a.rawMaterialId < b.rawMaterialId ? -1 : 1))
  const ids = renglones.map(r => r.rawMaterialId)

  let guardado: Guardado
  try {
    guardado = await withDeadlockRetry(
      async tx => {
        const run = await tx.inventoryProductionRun.create({
          data: { venueId, idempotencyKey, requestHash, result: {}, createdById: staffId ?? null },
          select: { id: true },
        })

        const filas = await tx.$queryRaw<InsumoBloqueado[]>`
          SELECT id, name, unit, active, "deletedAt", "producedInHouse", "costPerUnit", perishable, "shelfLifeDays"
            FROM "RawMaterial"
           WHERE "venueId" = ${venueId} AND id IN (${Prisma.join(ids)})
           ORDER BY id
             FOR UPDATE`
        const porId = new Map(filas.map(f => [f.id, f]))

        for (const r of renglones) {
          const insumo = porId.get(r.rawMaterialId)
          // Cada rechazo lleva su código: el panel sólo da por «no se aplicó» uno identificado (Codex código r1 #4).
          if (!insumo) throw new NotFoundError('Insumo no encontrado', 'RAW_MATERIAL_NOT_FOUND')
          if (!insumo.active || insumo.deletedAt) {
            throw new ConflictError(`«${insumo.name}» está inactivo o eliminado.`, 'RAW_MATERIAL_INACTIVE')
          }
          if (!insumo.producedInHouse) {
            throw new ConflictError(`Marca «Lo hacemos aquí» en «${insumo.name}» para registrar su producción.`, 'NOT_PRODUCED_IN_HOUSE')
          }
          if (new Prisma.Decimal(insumo.costPerUnit).mul(r.quantity).greaterThanOrEqualTo(TOPE_DE_COSTO)) {
            throw new AppError(
              `La cantidad de «${insumo.name}» (${r.quantity}) vale un millón de pesos o más. Revisa si tiene ceros de más.`,
              400,
              true,
              'PRODUCTION_COST_TOO_HIGH',
            )
          }
        }

        const producidos: RenglonProducido[] = []
        for (const r of renglones) {
          const insumo = porId.get(r.rawMaterialId)!
          // El mismo lote que una entrada manual (`adjustStock`): al costo del insumo, con caducidad si es perecedero, y pagando
          // primero la deuda de las ventas que lo dejaron en negativo (D14, `pagarDeudaAlEntrar`).
          const lote = await crearLoteEnTx(
            venueId,
            insumo.id,
            {
              quantity: r.quantity,
              unit: insumo.unit,
              costPerUnit: new Prisma.Decimal(insumo.costPerUnit).toNumber(),
              receivedDate: new Date(),
              expirationDate:
                insumo.perishable && insumo.shelfLifeDays ? new Date(Date.now() + insumo.shelfLifeDays * 24 * 60 * 60 * 1000) : undefined,
            },
            tx,
          )
          const actualizado = await tx.rawMaterial.update({
            where: { id: insumo.id },
            data: { currentStock: { increment: r.quantity } },
            select: { currentStock: true },
          })
          const nuevo = new Prisma.Decimal(actualizado.currentStock)
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialId: insumo.id,
              venueId,
              batchId: lote.id,
              type: RawMaterialMovementType.ADJUSTMENT,
              quantity: r.quantity,
              unit: insumo.unit,
              previousStock: nuevo.sub(r.quantity),
              newStock: nuevo,
              costImpact: new Prisma.Decimal(lote.costPerUnit).mul(r.quantity),
              reason: 'Producción',
              // No es el id de un reembolso: el costo de ventas no la toma por un regreso (`cogs.service.ts`).
              reference: `produccion:${run.id}`,
              createdBy: staffId,
            },
          })
          producidos.push({
            rawMaterialId: insumo.id,
            name: insumo.name,
            unit: insumo.unit,
            quantity: new Prisma.Decimal(r.quantity).toString(),
            newStock: nuevo.toString(),
          })
        }

        const resultado: Guardado = { runId: run.id, items: producidos }
        await tx.inventoryProductionRun.update({
          where: { id: run.id },
          data: { result: resultado as unknown as Prisma.InputJsonValue },
        })
        return resultado
      },
      { etiqueta: 'registrarProduccion' },
    )
  } catch (error) {
    // Otra petición con la misma clave confirmó primero (el índice nos hizo esperar). Si no hay corrida guardada, el choque era
    // de otra cosa y se propaga tal cual.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const ganadora = await leerGuardada(venueId, idempotencyKey)
      if (ganadora) return repetir(ganadora, requestHash)
    }
    throw error
  }

  void logAction({
    staffId,
    venueId,
    action: 'INVENTORY_PRODUCTION_REGISTERED',
    entity: 'InventoryProductionRun',
    entityId: guardado.runId,
    data: {
      origen,
      items: guardado.items.map(i => ({ rawMaterialId: i.rawMaterialId, name: i.name, quantity: i.quantity })),
      ...procedencia,
    },
  })

  return { ...guardado, replayed: false }
}

/**
 * La lista del diálogo «Registrar producción» (Codex r4 #9): sólo los «Lo hacemos aquí» activos, búsqueda en el servidor, páginas
 * de 50 (tope 100) y el total real para llegar a todos.
 */
export async function listarInsumosHechosAqui(
  venueId: string,
  { search, offset = 0, limit = 50 }: { search?: string; offset?: number; limit?: number },
) {
  const where = {
    venueId,
    producedInHouse: true,
    active: true,
    deletedAt: null,
    ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}),
  }
  const [total, filas] = await Promise.all([
    prisma.rawMaterial.count({ where }),
    prisma.rawMaterial.findMany({
      where,
      select: { id: true, name: true, sku: true, unit: true, currentStock: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: Math.min(Math.max(limit, 1), 100),
      skip: Math.max(offset, 0),
    }),
  ])
  const hasMore = offset + filas.length < total
  return {
    // El SKU distingue dos insumos con el mismo nombre (Codex código r1 #9).
    items: filas.map(f => ({
      id: f.id,
      name: f.name,
      sku: f.sku,
      unit: f.unit,
      currentStock: new Prisma.Decimal(f.currentStock).toString(),
    })),
    total,
    hasMore,
    nextOffset: hasMore ? offset + filas.length : null,
  }
}
