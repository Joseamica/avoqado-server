// src/services/fiscal/cogs.service.ts
//
// Costo de ventas (COGS) → póliza contable. El contador pidió que el sistema "empiece a registrar el
// costo de ventas": sin él, el estado de resultados muestra INGRESOS, no utilidad bruta.
//
// Modelo v1: UNA póliza agregada por (contribuyente, periodo) que traspasa el costo del inventario
// consumido a la cuenta de costo de ventas:  DEBE Costo de ventas (501.01) · HABER Inventario (115.01).
// El costo sale de los movimientos de inventario que YA registran el costo real (FIFO):
//   · Recetas       → `RawMaterialMovement type=USAGE`  (costImpact NEGATIVO al deducir → se niega).
//   · Productos QTY → `InventoryMovement  type=SALE`     (|quantity| × unitCost).
// Se excluyen SPOILAGE / ADJUSTMENT / mermas (no son costo de VENTA).
// Un pedido que se CANCELA (`reverseSalePosting` devolvió su stock) no cuenta en el costo que se LEE (estado de resultados,
// ISR), igual que no cuenta como ingreso. La PÓLIZA sigue saliendo de todo lo que salió (hz:7dc9092c:D5).
//
// Limitación conocida: es agregado por consumo físico, no ligado al alcance fiscal por pago (efectivo/
// merchant excluido). El inventario salió de todas formas, así que la cuenta de inventario queda exacta.
// Idempotente por periodo: conviene generarlo al cierre para que refleje todo el mes.

import prisma from '../../utils/prismaClient'
import { JournalEntrySource, JournalEntryType, Prisma } from '@prisma/client'
import { postJournalEntry } from './journalEntry.service'
import { getMappings } from './accountMapping.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'
import { parseDbDateRange } from '../../utils/datetime'
import { utcTs } from '../../utils/sqlDates'

const DEFAULT_TZ = 'America/Mexico_City'
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export interface CogsResult {
  posted: boolean
  cogsCents: number
  /** Motivo si NO se posteó: needsFiscalSetup | missingMappings | noCogs | alreadyPosted. */
  reason?: string
}

type PiezaVendida = { quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }

/**
 * La cuenta de siempre, para las dos lecturas: insumos (costImpact negativo → costo, redondeado una vez) + piezas (|qty| × costo,
 * redondeado por movimiento). En Decimal, a medio centavo hacia arriba: en Number, 0.5 × 2.01 × 100 = 100.4999… daba 100 (Codex D1 r1 #4).
 */
function enCentavos(costImpact: Prisma.Decimal | null | undefined, piezas: PiezaVendida[]): number {
  const centavos = (d: Prisma.Decimal) => d.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  // costImpact de USAGE es negativo (salida) → lo negamos para obtener el costo positivo.
  const recipeCents = centavos(new Prisma.Decimal(costImpact ?? 0).neg())
  const quantityCents = piezas.reduce((s, m) => s + centavos(new Prisma.Decimal(m.quantity).abs().mul(m.unitCost ?? 0)), 0)
  return Math.max(0, recipeCents + quantityCents)
}

/**
 * Costo de TODO lo que salió por ventas en el periodo, también lo de un pedido que después se canceló: la cuenta de antes de
 * hz:a66e7173:D3, sin cambios. Es la base de la PÓLIZA, cuya llave va por total acumulado y cuyo delta supone que el total sólo
 * crece: con la lectura sin cancelados, un ajuste manual del contador más una venta nueva la dejaban corta (Codex r3 #3). Que
 * la póliza siga a las cancelaciones es hz:7dc9092c:D5.
 */
async function computePeriodIssuedCostCents(venueId: string, from: Date, to: Date): Promise<number> {
  const [rm, inv] = await Promise.all([
    prisma.rawMaterialMovement.aggregate({
      where: { venueId, type: 'USAGE', createdAt: { gte: from, lte: to } },
      _sum: { costImpact: true },
    }),
    prisma.inventoryMovement.findMany({
      where: { type: 'SALE', createdAt: { gte: from, lte: to }, inventory: { venueId } },
      select: { quantity: true, unitCost: true },
    }),
  ])
  return enCentavos(rm._sum.costImpact, inv)
}

/**
 * Costo de ventas del periodo, en centavos enteros, como lo LEEN el estado de resultados y el ISR estimado: recetas (USAGE,
 * costImpact negativo → negado) + productos QUANTITY (SALE, |qty| × unitCost), sin lo que salió por un pedido que después se
 * CANCELÓ (hz:a66e7173:D3).
 *
 * El pedido cancelado NUNCA cuenta, en el periodo en que salió: es la misma regla que ya usa el ingreso (orden cancelada →
 * sin ingreso) y el reporte de variación. La fecha de la cancelación no importa, así que ningún periodo sale negativo. Si un
 * pedido sale un mes y se cancela ya en el siguiente, el costo del mes anterior baja, igual que ya baja su ingreso; el ISR
 * estimado recalcula con eso sus «pagos provisionales previos» (Codex r3 #4, límite declarado en la promesa).
 *
 * Cada consulta suma SÓLO las salidas válidas, en una sola sentencia (una sola foto de la base). No hay «bruto − cancelado»
 * entre dos lecturas: nunca se resta algo que no se sumó ni se pierde un centavo en la resta (Codex r3 #1 y #2). Sin
 * cancelaciones da lo mismo que `computePeriodIssuedCostCents`.
 *
 * Sólo deja de contar lo que la cancelación DEVOLVIÓ: las salidas que ya existían cuando se canceló. Si el vale de venta se
 * seguía aplicando y descontó algo después (carrera entre cancelar y aplicar, hz:7dc9092c:D3), eso no regresó al almacén y
 * sigue siendo costo. El vale CANCELLATION comparte (venueId, sourceKind, sourceId) con el vale SALE que revirtió (llave
 * única: a lo más uno por venta).
 * ponytail: «ya existía al cancelar» se decide por hora (misma instancia, mismo reloj); una salida a medio guardar en ese
 * instante queda del lado equivocado. Se vuelve exacto cuando la devolución tome la cerca del vale de venta (hz:7dc9092c:D3).
 * ponytail: las piezas vienen una fila por movimiento, como el `findMany` de antes (mismo redondeo por movimiento); si un
 * periodo llega a pesar, se suman en SQL.
 */
export async function computePeriodCogsCents(venueId: string, from: Date, to: Date): Promise<number> {
  const [rm, inv] = await Promise.all([
    prisma.$queryRaw<Array<{ total: Prisma.Decimal | null }>>`
      SELECT SUM(rmm."costImpact") AS total
        FROM "RawMaterialMovement" rmm
       WHERE rmm."venueId" = ${venueId}
         AND rmm.type = 'USAGE'
         AND rmm."createdAt" >= ${utcTs(from)}
         AND rmm."createdAt" <= ${utcTs(to)}
         AND NOT (rmm.quantity < 0 AND EXISTS (
               SELECT 1
                 FROM "InventoryPostingLine" l
                 JOIN "InventoryPosting" s ON s.id = l."postingId" AND s."effectKind" = 'SALE'
                 JOIN "InventoryPosting" c
                   ON c."venueId" = s."venueId" AND c."sourceKind" = s."sourceKind" AND c."sourceId" = s."sourceId" AND c."effectKind" = 'CANCELLATION'
                WHERE l.id = rmm."postingLineId" AND rmm."createdAt" <= c."createdAt"))
    `,
    prisma.$queryRaw<PiezaVendida[]>`
      SELECT im.quantity, im."unitCost"
        FROM "InventoryMovement" im
        JOIN "Inventory" i ON i.id = im."inventoryId"
       WHERE i."venueId" = ${venueId}
         AND im.type = 'SALE'
         AND im."createdAt" >= ${utcTs(from)}
         AND im."createdAt" <= ${utcTs(to)}
         AND NOT (im.quantity < 0 AND EXISTS (
               SELECT 1
                 FROM "InventoryPostingLine" l
                 JOIN "InventoryPosting" s ON s.id = l."postingId" AND s."effectKind" = 'SALE'
                 JOIN "InventoryPosting" c
                   ON c."venueId" = s."venueId" AND c."sourceKind" = s."sourceKind" AND c."sourceId" = s."sourceId" AND c."effectKind" = 'CANCELLATION'
                WHERE l.id = im."postingLineId" AND im."createdAt" <= c."createdAt"))
    `,
  ])
  return enCentavos(rm[0]?.total, inv)
}

/**
 * COGS del periodo para un rango en formato STRING (YYYY-MM-DD), parseado en la zona horaria del local
 * (tz-safe — evita el trap de `new Date('YYYY-MM-DD')` que resuelve a medianoche del host, no del local).
 * Envuelve a `computePeriodCogsCents`. Devuelve 0 si el local no existe. Lo usa el ISR general para restar
 * el costo de ventas acumulado del ejercicio a la utilidad fiscal estimada.
 */
export async function computePeriodCogsCentsRange(venueId: string, fromStr: string, toStr: string): Promise<number> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) return 0
  const tz = venue.timezone || DEFAULT_TZ
  const { from, to } = parseDbDateRange(fromStr, toStr, tz)
  return computePeriodCogsCents(venueId, from, to)
}

/**
 * Genera (idempotente) la póliza de costo de ventas del periodo. Best-effort: si falta el mapeo de
 * `COST_OF_GOODS_SOLD` o `INVENTORY`, o si no hubo consumo, no postea y lo reporta (no bloquea al resto).
 */
export async function generateCogsPolicyForVenue(venueId: string, period: string, actorStaffId: string | null = null): Promise<CogsResult> {
  if (!PERIOD_RE.test(period)) throw new Error('Periodo inválido (AAAA-MM)')
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { posted: false, cogsCents: 0, reason: 'needsFiscalSetup' }

  const mapResult = await getMappings(venueId)
  const byMovement = new Map<string, string>()
  for (const m of mapResult.mappings) if (m.account) byMovement.set(m.movementType, m.account.id)
  const cogsAcct = byMovement.get('COST_OF_GOODS_SOLD')
  const invAcct = byMovement.get('INVENTORY')
  if (!cogsAcct || !invAcct) return { posted: false, cogsCents: 0, reason: 'missingMappings' }

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const tz = venue?.timezone || DEFAULT_TZ
  const [y, m] = period.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const toStr = `${period}-${String(lastDay).padStart(2, '0')}`
  const { from, to } = parseDbDateRange(`${period}-01`, toStr, tz)

  // La póliza sale de lo que SALIÓ, no de la lectura sin cancelados (ver `computePeriodIssuedCostCents`).
  const totalCogsCents = await computePeriodIssuedCostCents(venueId, from, to)
  if (totalCogsCents <= 0) return { posted: false, cogsCents: 0, reason: 'noCogs' }

  // Clave por TARGET acumulado del periodo: si ya se posteó COGS hasta este total exacto, no re-postea
  // (idempotente). Si el consumo del mes CRECIÓ desde la última generación, la clave es nueva y se postea
  // solo el DELTA — así el COGS no se "congela" al generarlo a mitad de mes.
  const idempotencyKey = `cogs:${venueId}:${period}:t${totalCogsCents}`
  const already = await prisma.journalEntry.findUnique({
    where: { organizationId_rfc_idempotencyKey: { organizationId: scope.organizationId, rfc: scope.rfc, idempotencyKey } },
    select: { id: true },
  })
  if (already) return { posted: false, cogsCents: totalCogsCents, reason: 'upToDate' }

  // COGS ya posteado del periodo (neto de reversas): cargos − abonos en la cuenta de costo de ventas
  // de las pólizas COGS de este periodo. El delta es lo que falta por reconocer.
  const prior = await prisma.journalLine.aggregate({
    where: {
      ledgerAccountId: cogsAcct,
      journalEntry: { source: JournalEntrySource.COGS, period, organizationId: scope.organizationId, rfc: scope.rfc },
    },
    _sum: { debitCents: true, creditCents: true },
  })
  const priorCents = (prior._sum.debitCents ?? 0) - (prior._sum.creditCents ?? 0)
  const deltaCents = totalCogsCents - priorCents
  // deltaCents === 0 no debería ocurrir (el mismo total ya tendría su clave), pero es seguro; < 0 (el
  // consumo bajó por una reversa rara) se deja al ajuste manual del contador — no revertimos automático.
  if (deltaCents <= 0) return { posted: false, cogsCents: totalCogsCents, reason: deltaCents === 0 ? 'upToDate' : 'cogsDecreased' }

  await postJournalEntry(
    venueId,
    {
      date: toStr, // último día del periodo
      type: JournalEntryType.DIARIO,
      source: JournalEntrySource.COGS,
      idempotencyKey,
      concept: `Costo de ventas ${period}`,
      lines: [
        { ledgerAccountId: cogsAcct, debitCents: deltaCents, creditCents: 0 },
        { ledgerAccountId: invAcct, debitCents: 0, creditCents: deltaCents },
      ],
    },
    { staffId: actorStaffId },
  )
  return { posted: true, cogsCents: totalCogsCents }
}
