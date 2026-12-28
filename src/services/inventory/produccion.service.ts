/**
 * «Registrar producción» y «Deshacer producción» (hz:ddfcd1d0:D4, dirección B; el registro sin dobles es la dirección A del 7-dic). La pieza horneada es un insumo «Lo hacemos aquí» dentro de la receta del
 * producto que se vende; producir es una ENTRADA de ese insumo, nada más. Vender, reembolsar y mermar siguen el camino de receta.
 *
 * Exactamente una vez: la corrida (con su clave) se inserta en la MISMA transacción que los lotes y los incrementos. Una
 * corrida guardada con la misma clave y el mismo contenido devuelve su resultado sin escribir nada; con otro contenido, 409.
 * Dos envíos a la vez con la misma clave: el índice único hace esperar al segundo hasta que el primero confirme (y entonces
 * devuelve lo guardado) o se deshaga (y entonces se aplica). No hay estado «en curso» ni la clave vence (Codex r2 #12 de A:
 * el middleware de `Idempotency-Key` guarda la respuesta DESPUÉS del commit y, tras una caída, dejaba sumar otra vez).
 */
import { createHash } from 'crypto'
import { BatchStatus, Prisma, RawMaterialMovementType, Unit } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError, { ConflictError, NotFoundError } from '@/errors/AppError'
import { crearLoteEnTx, deductStockFIFOInTx, tomarLotesSinEsperar } from '@/services/dashboard/fifoBatch.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import type { Revisar } from '@/utils/ensayar'
import { withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { centavos } from '@/services/inventory/importeDelLote'
import { modoDeLotesEnTx } from '@/services/inventory/modoDeLotes'

export interface RenglonDeProduccion {
  rawMaterialId: string
  quantity: number
  /**
   * La última producción de este insumo que enseñaba el panel cuando se capturó el renglón (`null`: ninguna). Dirección A
   * (founder, 7-dic): si el insumo ya tiene otra, no se suma y se pregunta «¿Es otra tanda?». No entra en la huella: «Sí,
   * registrar otra» manda la misma clave con la que contestó el SERVIDOR.
   */
  lastSeenProductionRunId?: string | null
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
  /** El lote que creó la corrida: «Deshacer» saca primero de ahí y con su costo. Las corridas de antes del 7-dic no lo traen. */
  batchId?: string
  /** La última producción del insumo antes de ésta: con ella el 409 enseña TODAS las que el panel no vio (Codex r5 #2). */
  previousRunId?: string | null
}

export interface ResultadoDeProduccion {
  runId: string
  replayed: boolean
  items: RenglonProducido[]
  /** Sólo en una repetición: si alguien ya la deshizo, el panel no la da por vigente (Codex r5 #3). */
  undoneAt?: string | null
  undoneByName?: string | null
}

type Guardado = Omit<ResultadoDeProduccion, 'replayed'>

/** hz:39ee10e9:D9 · Lo que entra de cada insumo, para enseñarlo antes de confirmar y compararlo al guardar. */
export interface LoQueEntra {
  rawMaterialId: string
  name: string
  unit: Unit
  entra: number
  quedan: number
  /** Lo que se fue a cubrir ventas que lo dejaron en negativo. */
  cubre: number
  costo: number
  caduca: Date | null
}
/** Lo que sale de cada insumo al deshacer; lo que falta para lo producido ya había caducado. */
export interface LoQueSale {
  rawMaterialId: string
  name: string
  unit: Unit
  producido: number
  sale: number
  habia: number
  /** Lo que ya no estaba en su lote (se vendió, se tiró…) y se quita de otros. `null`: una producción sin lote no lo sabe. */
  yaUsado: number | null
}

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
  lastProductionRunId: string | null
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

async function repetir(
  guardada: { requestHash: string; result: Prisma.JsonValue; undoneAt?: Date | null; undoneById?: string | null },
  requestHash: string,
): Promise<ResultadoDeProduccion> {
  if (guardada.requestHash !== requestHash) {
    throw new ConflictError('Esta clave ya registró otra producción. Cierra la ventana y vuelve a registrar.', 'PRODUCTION_KEY_REUSED')
  }
  const quien = guardada.undoneById ? (await personasDe(prisma, [guardada.undoneById])).get(guardada.undoneById) : undefined
  return {
    ...(guardada.result as unknown as Guardado),
    replayed: true,
    undoneAt: guardada.undoneAt ? guardada.undoneAt.toISOString() : null,
    undoneByName: nombre(quien),
  }
}

/** La producción ya guardada con esa clave (o `null`); con otro contenido, 409 `PRODUCTION_KEY_REUSED`. El MCP la usa antes de confirmar. */
export async function produccionYaRegistrada(
  venueId: string,
  idempotencyKey: string,
  items: RenglonDeProduccion[],
): Promise<ResultadoDeProduccion | null> {
  const guardada = await leerGuardada(venueId, idempotencyKey)
  return guardada ? repetir(guardada, huellaDeProduccion(items)) : null
}

function leerGuardada(venueId: string, idempotencyKey: string) {
  return prisma.inventoryProductionRun.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: { requestHash: true, result: true, undoneAt: true, undoneById: true },
  })
}

/** A lo más cuántas producciones no vistas enseña el 409 por insumo. */
const MAX_NO_VISTAS = 10

/**
 * Las producciones que el panel no vio, por insumo: de la última hacia atrás (cada una guarda la anterior) hasta la que vio, a lo
 * más diez. Por niveles: UNA lectura por nivel para todos los insumos (≤ 10), y una corrida compartida se lee una vez. Insumo por
 * insumo eran hasta 1,100 lecturas con los insumos bloqueados en una hoja de 100 (Codex código r3 #3).
 */
async function noVistasDe(
  tx: Prisma.TransactionClient,
  venueId: string,
  pedidos: Array<{ rawMaterialId: string; ultima: string; vista: string | null }>,
) {
  const leidas = new Map<string, FilaDeCorrida | null>()
  const cadenas = pedidos.map(p => ({ ...p, filas: [] as FilaDeCorrida[], id: p.ultima as string | null }))
  const pendientes = () => cadenas.filter(c => c.id && c.id !== c.vista && c.filas.length < MAX_NO_VISTAS)
  for (let vivas = pendientes(); vivas.length; vivas = pendientes()) {
    const faltan = [...new Set(vivas.map(c => c.id!))].filter(id => !leidas.has(id))
    if (faltan.length) {
      const filas = await tx.inventoryProductionRun.findMany({
        where: { id: { in: faltan }, venueId },
        select: SELECT_CORRIDA,
        take: faltan.length, // ≤ 100: un renglón por insumo
      })
      for (const id of faltan) leidas.set(id, filas.find(f => f.id === id) ?? null)
    }
    for (const c of vivas) {
      const fila = leidas.get(c.id!)
      if (!fila) {
        c.id = null
        continue
      }
      c.filas.push(fila)
      c.id =
        ((fila.result as unknown as Partial<Guardado>)?.items ?? []).find(i => i.rawMaterialId === c.rawMaterialId)?.previousRunId ?? null
    }
  }
  return new Map(cadenas.map(c => [c.rawMaterialId, { filas: c.filas, hayMas: !!c.id && c.id !== c.vista }]))
}

export async function registrarProduccion(
  venueId: string,
  staffId: string | undefined,
  { idempotencyKey, items }: SolicitudDeProduccion,
  origen: 'DASHBOARD' | 'MCP' = 'DASHBOARD',
  /** Por el MCP: `mcpProvenance(scope)`, qué app lo pidió (evidencia si un cliente dice «yo no fui»). Va al final de los datos. */
  procedencia?: Record<string, string>,
  revisar?: Revisar<LoQueEntra[]>,
): Promise<ResultadoDeProduccion> {
  const requestHash = huellaDeProduccion(items)
  const yaGuardada = await leerGuardada(venueId, idempotencyKey)
  if (yaGuardada) return await repetir(yaGuardada, requestHash)

  // En orden de id: dos corridas sobre los mismos insumos se bloquean en el mismo orden (un cruce con una venta, que bloquea en
  // el suyo, lo repite `withDeadlockRetry` entero, corrida incluida).
  const renglones = [...items].sort((a, b) => (a.rawMaterialId < b.rawMaterialId ? -1 : 1))
  const ids = renglones.map(r => r.rawMaterialId)

  let guardado: Guardado
  try {
    guardado = await withDeadlockRetry(
      async tx => {
        // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento.
        const { prendido } = await modoDeLotesEnTx(tx)
        const run = await tx.inventoryProductionRun.create({
          data: { venueId, idempotencyKey, requestHash, result: {}, createdById: staffId ?? null },
          select: { id: true },
        })

        const filas = await tx.$queryRaw<InsumoBloqueado[]>`
          SELECT id, name, unit, active, "deletedAt", "producedInHouse", "costPerUnit", perishable, "shelfLifeDays",
                 "lastProductionRunId"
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

        // Dirección A (7-dic): con el insumo bloqueado, ¿hay una producción que el panel no vio? Compara SÓLO producciones (la
        // existencia no: la cajera vende mientras se hornea). Va después de la clave: el reintento del mismo toque ya regresó arriba.
        // Enseña TODAS las que no vio, no sólo la última: un «Sí» sobre la de otro panadero no debe esconder la suya (Codex r5 #2).
        const noVistas = renglones.filter(
          r => (porId.get(r.rawMaterialId)!.lastProductionRunId ?? null) !== (r.lastSeenProductionRunId ?? null),
        )
        if (noVistas.length) {
          const cadenas = await noVistasDe(
            tx,
            venueId,
            noVistas.map(r => ({
              rawMaterialId: r.rawMaterialId,
              ultima: porId.get(r.rawMaterialId)!.lastProductionRunId!,
              vista: r.lastSeenProductionRunId ?? null,
            })),
          )
          const personas = await personasDe(
            tx,
            [...cadenas.values()].flatMap(c => c.filas.flatMap(f => [f.createdById, f.undoneById])),
          )
          const found = []
          for (const r of noVistas) {
            const insumo = porId.get(r.rawMaterialId)!
            const { filas: corridas, hayMas } = cadenas.get(r.rawMaterialId)!
            found.push({
              rawMaterialId: insumo.id,
              name: insumo.name,
              unit: insumo.unit,
              // «Sí, registrar otra» manda ésta como la vista: acepta sólo lo que se le enseñó.
              lastProductionRunId: insumo.lastProductionRunId,
              unseen: describir(corridas, personas).map(c => ({
                runId: c.runId,
                quantity: c.items.find(i => i.rawMaterialId === insumo.id)?.quantity ?? null,
                createdAt: c.createdAt,
                createdByName: c.createdByName,
                undoneAt: c.undoneAt,
              })),
              moreUnseen: hayMas,
            })
          }
          throw new ConflictError(
            'Ya se registró una producción de este insumo que esta pantalla no había visto. ¿Es otra tanda?',
            'PRODUCTION_NEWER_EXISTS',
            { found },
          )
        }

        const producidos: RenglonProducido[] = []
        const entro: LoQueEntra[] = []
        for (const r of renglones) {
          const insumo = porId.get(r.rawMaterialId)!
          // El mismo lote que una entrada manual (`adjustStock`): al costo del insumo, con caducidad si es perecedero, y pagando
          // primero la deuda de las ventas que lo dejaron en negativo (D14, `pagarDeudaAlEntrar`).
          // E28 (definitivo): lo producido vale el costo del insumo × la cantidad, a centavos.
          const importe = prendido ? centavos(new Prisma.Decimal(insumo.costPerUnit).mul(r.quantity)) : undefined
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
              prendido,
              importe,
            },
            tx,
          )
          const actualizado = await tx.rawMaterial.update({
            where: { id: insumo.id },
            data: { currentStock: { increment: r.quantity }, lastProductionRunId: run.id },
            select: { currentStock: true },
          })
          const nuevo = new Prisma.Decimal(actualizado.currentStock)
          // Prendido, la entrada lleva su importe (I1); apagado, el de hoy, sin redondear.
          const costImpact = importe ?? new Prisma.Decimal(lote.costPerUnit).mul(r.quantity)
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
              costImpact,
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
            batchId: lote.id,
            previousRunId: insumo.lastProductionRunId,
          })
          // Sólo si alguien lo va a mirar: el panel no lo pide.
          if (revisar)
            entro.push({
              ...{ rawMaterialId: insumo.id, name: insumo.name, unit: insumo.unit, entra: r.quantity, quedan: nuevo.toNumber() },
              cubre: new Prisma.Decimal(r.quantity).sub(lote.remainingQuantity).toNumber(),
              ...{ costo: Number(costImpact), caduca: lote.expirationDate },
            })
        }

        const resultado: Guardado = { runId: run.id, items: producidos }
        await tx.inventoryProductionRun.update({
          where: { id: run.id },
          data: { result: resultado as unknown as Prisma.InputJsonValue },
        })
        revisar?.(entro)
        return resultado
      },
      { etiqueta: 'registrarProduccion' },
    )
  } catch (error) {
    // Otra petición con la misma clave confirmó primero (el índice nos hizo esperar). Si no hay corrida guardada, el choque era
    // de otra cosa y se propaga tal cual.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const ganadora = await leerGuardada(venueId, idempotencyKey)
      if (ganadora) return await repetir(ganadora, requestHash)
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

type Cliente = Pick<Prisma.TransactionClient, 'inventoryProductionRun' | 'staff'>

export interface CorridaDescrita {
  runId: string
  createdAt: string
  createdByName: string | null
  undoneAt: string | null
  undoneByName: string | null
  items: Array<{ rawMaterialId: string; name: string; unit: Unit; quantity: string }>
}

const nombre = (s?: { firstName: string; lastName: string }) => (s ? `${s.firstName} ${s.lastName}`.trim() : null)

/** Las corridas con quién las registró y quién las deshizo, para la lista, el historial y el 409 «¿Es otra tanda?». */
function describir(filas: FilaDeCorrida[], personas: Map<string, { firstName: string; lastName: string }>): CorridaDescrita[] {
  return filas.map(f => ({
    runId: f.id,
    createdAt: f.createdAt.toISOString(),
    createdByName: nombre(f.createdById ? personas.get(f.createdById) : undefined),
    undoneAt: f.undoneAt ? f.undoneAt.toISOString() : null,
    undoneByName: nombre(f.undoneById ? personas.get(f.undoneById) : undefined),
    items: ((f.result as unknown as Partial<Guardado>)?.items ?? []).map(i => ({
      rawMaterialId: i.rawMaterialId,
      name: i.name,
      unit: i.unit,
      quantity: i.quantity,
    })),
  }))
}

const SELECT_CORRIDA = { id: true, createdAt: true, createdById: true, undoneAt: true, undoneById: true, result: true } as const
type FilaDeCorrida = Prisma.InventoryProductionRunGetPayload<{ select: typeof SELECT_CORRIDA }>

async function personasDe(cliente: Cliente, ids: Array<string | null>) {
  const unicos = [...new Set(ids.filter((id): id is string => !!id))]
  if (!unicos.length) return new Map<string, { firstName: string; lastName: string }>()
  // Sólo el nombre: la ficha del personal trae PIN y credenciales.
  const filas = await cliente.staff.findMany({ where: { id: { in: unicos } }, select: { id: true, firstName: true, lastName: true } })
  return new Map(filas.map(f => [f.id, f]))
}

export async function describirCorridas(cliente: Cliente, venueId: string, ids: string[]): Promise<Map<string, CorridaDescrita>> {
  if (!ids.length) return new Map()
  const filas = await cliente.inventoryProductionRun.findMany({
    where: { venueId, id: { in: ids } },
    select: SELECT_CORRIDA,
    take: ids.length,
  })
  const personas = await personasDe(
    cliente,
    filas.flatMap(f => [f.createdById, f.undoneById]),
  )
  return new Map(describir(filas, personas).map(c => [c.runId, c]))
}

/**
 * La lista del diálogo «Registrar producción» (Codex r4 #9): sólo los «Lo hacemos aquí» activos, búsqueda en el servidor, páginas
 * de 50 (tope 100) y el total real para llegar a todos. Cada insumo trae su última producción (dirección A, 7-dic): el panel la
 * enseña junto al campo y la manda al registrar.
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
      select: { id: true, name: true, sku: true, unit: true, currentStock: true, lastProductionRunId: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: Math.min(Math.max(limit, 1), 100),
      skip: Math.max(offset, 0),
    }),
  ])
  const corridas = await describirCorridas(prisma, venueId, [
    ...new Set(filas.map(f => f.lastProductionRunId).filter((id): id is string => !!id)),
  ])
  const hasMore = offset + filas.length < total
  return {
    // El SKU distingue dos insumos con el mismo nombre (Codex código r1 #9).
    items: filas.map(f => {
      const c = f.lastProductionRunId ? corridas.get(f.lastProductionRunId) : undefined
      return {
        id: f.id,
        name: f.name,
        sku: f.sku,
        unit: f.unit,
        currentStock: new Prisma.Decimal(f.currentStock).toString(),
        lastProduction: c
          ? {
              runId: c.runId,
              quantity: c.items.find(i => i.rawMaterialId === f.id)?.quantity ?? null,
              createdAt: c.createdAt,
              createdByName: c.createdByName,
              undoneAt: c.undoneAt,
            }
          : null,
      }
    }),
    total,
    hasMore,
    nextOffset: hasMore ? offset + filas.length : null,
  }
}

/** «Últimas producciones» (historial con «Deshacer»): las más nuevas primero, 20 por página (tope 50) y el total. */
export async function listarProducciones(venueId: string, { offset = 0, limit = 20 }: { offset?: number; limit?: number }) {
  const [total, filas] = await Promise.all([
    prisma.inventoryProductionRun.count({ where: { venueId } }),
    prisma.inventoryProductionRun.findMany({
      where: { venueId },
      select: SELECT_CORRIDA,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(limit, 1), 50),
      skip: Math.max(offset, 0),
    }),
  ])
  const personas = await personasDe(
    prisma,
    filas.flatMap(f => [f.createdById, f.undoneById]),
  )
  const hasMore = offset + filas.length < total
  return { items: describir(filas, personas), total, hasMore, nextOffset: hasMore ? offset + filas.length : null }
}

export interface ResultadoDeDeshacer {
  runId: string
  /** Ya estaba deshecha (doble toque, otra pestaña o un reintento): no se escribió nada. */
  alreadyUndone: boolean
  undoneAt: string
  /** `alreadyExpired`: lo que de esta tanda ya había salido como caducado (no se vuelve a quitar). */
  items: Array<{ rawMaterialId: string; name: string; unit: Unit; quantity: string; newStock?: string; alreadyExpired?: string }>
}

/**
 * «Deshacer producción» (founder, 7-dic). La corrida no se borra: queda marcada con quién y cuándo, y una corrida deshecha no se
 * deshace otra vez (candado de su fila; el segundo toque devuelve «ya estaba deshecha» sin escribir). Por insumo, en orden de id
 * (como al registrar), sale lo producido: primero del lote de la corrida y luego FIFO; lo que los lotes ya no tienen (se vendió)
 * deja el saldo en negativo, la deuda que paga la siguiente entrada (D14). Cada pieza sale al costo de su lote, y lo que queda en
 * negativo al costo con que entró la corrida, no al de hoy. Producir no restó ingredientes, así que deshacer no regresa ninguno.
 * Mismo permiso y plan que el ajuste de existencias. El cuerpo se repite entero ante un choque con una venta (que toma los lotes
 * antes que el insumo): todo lo del intento se deshizo.
 */
export async function deshacerProduccion(
  venueId: string,
  staffId: string | undefined,
  runId: string,
  origen: 'DASHBOARD' | 'MCP' = 'DASHBOARD',
  procedencia?: Record<string, string>,
  revisar?: Revisar<LoQueSale[]>,
): Promise<ResultadoDeDeshacer> {
  const r = await withSerializableRetry(
    async tx => {
      const [run] = await tx.$queryRaw<Array<{ id: string; undoneAt: Date | null; result: Prisma.JsonValue }>>`
        SELECT id, "undoneAt", result
          FROM "InventoryProductionRun"
         WHERE id = ${runId} AND "venueId" = ${venueId}
           FOR UPDATE`
      if (!run) throw new NotFoundError('No encontré esa producción en esta sucursal.', 'PRODUCTION_RUN_NOT_FOUND')
      const guardado = run.result as unknown as Guardado
      const renglones = [...(guardado.items ?? [])].sort((a, b) => (a.rawMaterialId < b.rawMaterialId ? -1 : 1))
      if (run.undoneAt) {
        // El comprobante de la primera vez (con lo que ya había caducado), si se guardó: una respuesta perdida no lo borra (Codex
        // código r3 #6).
        const deshecha = (run.result as unknown as { deshecha?: ResultadoDeDeshacer['items'] }).deshecha
        return {
          runId,
          alreadyUndone: true,
          undoneAt: run.undoneAt.toISOString(),
          items: deshecha ?? renglones.map(({ rawMaterialId, name, unit, quantity }) => ({ rawMaterialId, name, unit, quantity })),
        }
      }

      const ids = renglones.map(i => i.rawMaterialId)
      const filas = await tx.$queryRaw<
        Array<{
          id: string
          name: string
          active: boolean
          deletedAt: Date | null
          costPerUnit: Prisma.Decimal
          currentStock: Prisma.Decimal
        }>
      >`
        SELECT id, name, active, "deletedAt", "costPerUnit", "currentStock"
          FROM "RawMaterial"
         WHERE "venueId" = ${venueId} AND id IN (${Prisma.join(ids)})
         ORDER BY id
           FOR UPDATE`
      const porId = new Map(filas.map(f => [f.id, f]))
      for (const i of renglones) {
        const insumo = porId.get(i.rawMaterialId)
        if (!insumo || !insumo.active || insumo.deletedAt) {
          throw new ConflictError(
            `«${insumo?.name ?? i.name}» está inactivo o eliminado: no se puede deshacer esta producción.`,
            'RAW_MATERIAL_INACTIVE',
          )
        }
      }

      // El lote de la corrida, leído con el insumo ya bloqueado (la caducidad y la retención también lo bloquean para bajar su saldo).
      // 🔴 Lo que el lote todavía guarda es lo único que hay que mirar (hz:77bc0e80:D41, Codex código r2): lo que ya no está se usó, y salió
      // por lo que valió la corrida, más lo que le cambiaron al costo de lo que quedaba, menos lo que el lote guarda. Vale igual si lo
      // retuvieron y lo liberaron, si le regresó un pedido cancelado o si caducó con piezas adentro: sumar esas salidas una por una dejaba
      // siempre una fuera. `caducado`: lo que sigue en un lote caducado ya no está en la existencia; no se vuelve a quitar ni se debe.
      type DeLaCorrida = { caducado: Prisma.Decimal; loUsado?: { cantidad: Prisma.Decimal; valor: Prisma.Decimal } }
      const lotes = new Map<string, DeLaCorrida>()
      // 🔴 También el agotado o caducado, que el FIFO no toma: una cancelación que ya iba a regresarle su pieza termina antes, o ve esta
      // producción deshecha (Codex código r4 #1). Ocupado, la transacción se repite completa.
      await tomarLotesSinEsperar(
        tx,
        venueId,
        renglones.flatMap(i => i.batchId ?? []),
      )
      for (const i of renglones) {
        const lote = i.batchId
          ? await tx.stockBatch.findUnique({
              where: { id: i.batchId },
              select: { costPerUnit: true, status: true, remainingQuantity: true, remainingValue: true },
            })
          : null
        // Retenidas: su saldo ya salió, pero «Liberar» las regresaría después de deshacer (Codex r5 #5). Primero se libera.
        if (lote?.status === BatchStatus.QUARANTINED) {
          throw new ConflictError(
            `Las piezas de «${i.name}» de esta producción están retenidas. Libera la retención y luego deshazla.`,
            'PRODUCTION_BATCH_QUARANTINED',
          )
        }
        if (!lote) continue
        const cantidad = Prisma.Decimal.max(0, new Prisma.Decimal(i.quantity).sub(lote.remainingQuantity))
        let valor = cantidad.mul(lote.costPerUnit)
        if (lote.remainingValue) {
          const { _sum } = await tx.rawMaterialMovement.aggregate({
            where: {
              batchId: i.batchId,
              OR: [
                { reference: `produccion:${runId}`, quantity: { gt: 0 } },
                { type: RawMaterialMovementType.ADJUSTMENT, quantity: 0 }, // «Corrección de costo: lo que había…»
              ],
            },
            _sum: { costImpact: true },
          })
          valor = Prisma.Decimal.max(0, new Prisma.Decimal(_sum.costImpact ?? 0).sub(lote.remainingValue))
        }
        lotes.set(i.rawMaterialId, {
          caducado: lote.status === BatchStatus.EXPIRED ? Prisma.Decimal.min(lote.remainingQuantity, i.quantity) : new Prisma.Decimal(0),
          loUsado: cantidad.isZero() ? undefined : { cantidad, valor },
        })
      }

      const items: ResultadoDeDeshacer['items'] = []
      const salio: LoQueSale[] = []
      for (const i of renglones) {
        // Sin lote (corridas de antes del 7-dic), lo que falte se debe al costo de hoy.
        const lote = lotes.get(i.rawMaterialId)
        // Lo que ya salió como caducado no se vuelve a quitar; sólo lo que se usó o sigue en existencia (Codex r5 #5).
        const caducado = lote?.caducado ?? new Prisma.Decimal(0)
        const aQuitar = new Prisma.Decimal(i.quantity).sub(caducado)
        salio.push({
          ...{ rawMaterialId: i.rawMaterialId, name: i.name, unit: i.unit, producido: Number(i.quantity), sale: aQuitar.toNumber() },
          habia: Number(porId.get(i.rawMaterialId)!.currentStock),
          yaUsado: lote ? (lote.loUsado?.cantidad.toNumber() ?? 0) : null,
        })
        const yaCaducado = caducado.greaterThan(0) ? { alreadyExpired: caducado.toString() } : {}
        if (aQuitar.lessThanOrEqualTo(0)) {
          items.push({ rawMaterialId: i.rawMaterialId, name: i.name, unit: i.unit, quantity: i.quantity, ...yaCaducado })
          continue
        }
        const movimientos = await deductStockFIFOInTx(tx, venueId, i.rawMaterialId, aQuitar, RawMaterialMovementType.ADJUSTMENT, {
          reason: 'Producción deshecha',
          // No es el id de un reembolso: el costo de ventas no la toma (`cogs.service.ts`), igual que la producción.
          reference: `deshacer-produccion:${runId}`,
          createdBy: staffId,
          faltanteEnNegativo: true,
          primeroElLote: i.batchId,
          loUsado: lote?.loUsado,
        })
        const ultimo = movimientos[movimientos.length - 1]
        items.push({
          rawMaterialId: i.rawMaterialId,
          name: i.name,
          unit: i.unit,
          quantity: i.quantity,
          newStock: ultimo ? new Prisma.Decimal(ultimo.newStock).toString() : undefined,
          ...yaCaducado,
        })
      }

      const undoneAt = new Date()
      await tx.inventoryProductionRun.update({
        where: { id: runId },
        data: { undoneAt, undoneById: staffId ?? null, result: { ...guardado, deshecha: items } as unknown as Prisma.InputJsonValue },
      })
      revisar?.(salio)
      return { runId, alreadyUndone: false, undoneAt: undoneAt.toISOString(), items }
    },
    { reintentarInterbloqueo: true, etiqueta: 'deshacerProduccion' },
  )

  if (!r.alreadyUndone) {
    void logAction({
      staffId,
      venueId,
      action: 'INVENTORY_PRODUCTION_UNDONE',
      entity: 'InventoryProductionRun',
      entityId: runId,
      data: { origen, items: r.items.map(i => ({ rawMaterialId: i.rawMaterialId, name: i.name, quantity: i.quantity })), ...procedencia },
    })
  }
  return r
}
