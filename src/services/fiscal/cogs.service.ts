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
// Un pedido que se CANCELA (`reverseSalePosting` devolvió su stock) no cuenta en el costo (estado de resultados, ISR y póliza),
// igual que no cuenta como ingreso. La póliza sigue a esa misma lectura: si baja, un ajuste DEBE Inventario / HABER Costo de
// ventas; y cada sucursal cuenta sólo sus pólizas aunque comparta RFC con otra (hz:7dc9092c:D5).
//
// Limitación conocida: es agregado por consumo físico, no ligado al alcance fiscal por pago (efectivo/
// merchant excluido). El inventario salió de todas formas, así que la cuenta de inventario queda exacta.
// Idempotente: sin cambios no registra nada; conviene generarlo al cierre para que refleje todo el mes.

import prisma from '../../utils/prismaClient'
import { JournalEntrySource, JournalEntryStatus, JournalEntryType, Prisma } from '@prisma/client'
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
  /** Motivo si NO se posteó: needsFiscalSetup | missingMappings | noCogs | upToDate | concurrentGeneration. */
  reason?: string
}

type PiezaVendida = { quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }

/** La cuenta de siempre, para las dos lecturas: insumos (costImpact negativo → costo, redondeado una vez) + piezas (|qty| × costo). */
function enCentavos(costImpact: Prisma.Decimal | null | undefined, piezas: PiezaVendida[]): number {
  // costImpact de USAGE es negativo (salida) → lo negamos para obtener el costo positivo.
  const recipeCents = Math.round(-Number(costImpact ?? 0) * 100)
  const quantityCents = piezas.reduce((s, m) => s + Math.round(Math.abs(Number(m.quantity)) * Number(m.unitCost ?? 0) * 100), 0)
  return Math.max(0, recipeCents + quantityCents)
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
 * cancelaciones da lo mismo que «todo lo que salió».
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
 * Genera (idempotente) la póliza de costo de ventas del periodo de UNA sucursal: registra la diferencia, con signo, entre el
 * costo que se lee y lo que sus pólizas de costo ya registraron. Best-effort: si falta el mapeo de `COST_OF_GOODS_SOLD` o
 * `INVENTORY`, o si no hubo consumo, no postea y lo reporta (no bloquea al resto). Un mes cerrado lanza el error del registro.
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

  // La llave siempre llevó la sucursal: sólo cuentan SUS pólizas, aunque otra sucursal comparta RFC y cuentas (hz:7dc9092c:D5).
  const prefijo = `cogs:${venueId}:${period}:`
  for (let vuelta = 1; ; vuelta++) {
    // Lo registrado se lee ANTES que el costo (Codex plan r1 #1): si otra generación registra entre medio, ya usó la llave
    // que vamos a usar y la nuestra no entra; la vuelta siguiente lee lo suyo.
    const propias = await prisma.journalEntry.findMany({
      where: {
        organizationId: scope.organizationId,
        rfc: scope.rfc,
        source: JournalEntrySource.COGS,
        period,
        idempotencyKey: { startsWith: prefijo },
      },
      select: { status: true, totalDebitCents: true, lines: { select: { debitCents: true, creditCents: true, description: true } } },
      take: TOPE_DE_POLIZAS + 1,
    })
    // ponytail: una generación por clic; si una sucursal llegara a TOPE en un mes, la suma estaría incompleta: se detiene.
    if (propias.length > TOPE_DE_POLIZAS) throw new Error(`La sucursal tiene más de ${TOPE_DE_POLIZAS} pólizas de costo en ${period}.`)
    // La llave cuenta todas (nunca se repite); lo registrado, sólo las vigentes, como lo lee el libro.
    const priorCents = propias.filter(e => e.status !== JournalEntryStatus.CANCELLED).reduce((s, e) => s + costoRegistrado(e), 0)
    const totalCogsCents = await computePeriodCogsCents(venueId, from, to)
    const deltaCents = totalCogsCents - priorCents
    if (deltaCents === 0) return { posted: false, cogsCents: totalCogsCents, reason: propias.length === 0 ? 'noCogs' : 'upToDate' }

    const sube = deltaCents > 0
    const monto = Math.abs(deltaCents)
    const costo = { ledgerAccountId: cogsAcct, debitCents: sube ? monto : 0, creditCents: sube ? 0 : monto, description: LINEA_COSTO }
    const inventario = {
      ledgerAccountId: invAcct,
      debitCents: sube ? 0 : monto,
      creditCents: sube ? monto : 0,
      description: LINEA_INVENTARIO,
    }
    const entry = await postJournalEntry(
      venueId,
      {
        date: toStr, // último día del periodo
        type: JournalEntryType.DIARIO,
        source: JournalEntrySource.COGS,
        idempotencyKey: `${prefijo}n${propias.length}`,
        concept: sube ? `Costo de ventas ${period}` : `Ajuste de costo de ventas ${period} (inventario devuelto por pedidos cancelados)`,
        lines: sube ? [costo, inventario] : [inventario, costo],
      },
      { staffId: actorStaffId },
    )
    // Con una llave ya usada, el registro devuelve la póliza de OTRA generación: si no es nuestro importe, se vuelve a leer.
    if (costoRegistrado(entry) === deltaCents) return { posted: true, cogsCents: totalCogsCents }
    if (vuelta === MAX_VUELTAS) return { posted: false, cogsCents: totalCogsCents, reason: 'concurrentGeneration' }
  }
}

const LINEA_COSTO = 'Costo de ventas'
const LINEA_INVENTARIO = 'Inventario'
const MAX_VUELTAS = 3
const TOPE_DE_POLIZAS = 500

type PolizaDeCosto = {
  totalDebitCents: number
  lines: Array<{ debitCents: number; creditCents: number; description: string | null }>
}

/**
 * Cuánto costo de ventas movió una póliza de costo, con signo, sin depender de la cuenta del mapeo de hoy (Codex plan r1 #2):
 * en las de D5, su renglón «Costo de ventas»; las de antes no traían descripción y todas eran DEBE Costo / HABER Inventario.
 */
function costoRegistrado(e: PolizaDeCosto): number {
  const renglon = e.lines.find(l => l.description === LINEA_COSTO)
  return renglon ? renglon.debitCents - renglon.creditCents : e.totalDebitCents
}
