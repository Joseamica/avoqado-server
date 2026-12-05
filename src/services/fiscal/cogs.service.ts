// src/services/fiscal/cogs.service.ts
//
// Costo de ventas (COGS) → póliza contable. El contador pidió que el sistema "empiece a registrar el
// costo de ventas": sin él, el estado de resultados muestra INGRESOS, no utilidad bruta.
//
// Modelo v1: UNA póliza agregada por (contribuyente, periodo) que traspasa el costo del inventario
// consumido a la cuenta de costo de ventas:  DEBE Costo de ventas (501.01) · HABER Inventario (115.01).
// El costo sale de los movimientos de inventario que YA registran el costo real (FIFO):
//   · Recetas       → `RawMaterialMovement type=USAGE`  (costImpact NEGATIVO al deducir → se niega).
//   · Productos QTY → `InventoryMovement  type=SALE`     (|quantity| × unitCost; `costoDeSalidaDePieza`).
// Se excluyen SPOILAGE / ADJUSTMENT / mermas (no son costo de VENTA).
// Un pedido que se CANCELA (`reverseSalePosting` devolvió su stock) no cuenta en el costo (estado de resultados, ISR y póliza),
// igual que no cuenta como ingreso. Lo que REGRESA al almacén por un reembolso con «Reabastecer» se resta en el periodo en que
// regresa, al costo con que salió (hz:fadcb147:D30). La póliza sigue a esa misma lectura: si baja, un ajuste DEBE Inventario /
// HABER Costo de ventas; y cada sucursal cuenta sólo sus pólizas aunque comparta RFC con otra (hz:7dc9092c:D5).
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
import {
  costoDeSalidaDePieza,
  regresosGuardadosDeInsumos,
  regresosGuardadosDePiezas,
  regresosViejosDeInsumos,
  regresosViejosDePiezas,
  salidaCancelada,
} from '../inventory/costoDelRegreso'
import logger from '../../config/logger'

const DEFAULT_TZ = 'America/Mexico_City'
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export interface CogsResult {
  posted: boolean
  cogsCents: number
  /** Motivo si NO se posteó: needsFiscalSetup | missingMappings | noCogs | upToDate | concurrentGeneration. */
  reason?: string
}

/** Lo que cuesta cada salida de pieza, ya en centavos (`costoDeSalidaDePieza`). */
type PiezaVendida = { costo: Prisma.Decimal | null }

type Suma = Array<{ total: Prisma.Decimal | null }>

/**
 * La cuenta de siempre, para las dos lecturas: insumos (costImpact negativo → costo, redondeado una vez) + piezas (|qty| × costo,
 * redondeado por movimiento: `costoDeSalidaDePieza`). En Decimal, a medio centavo hacia arriba: en Number, 0.5 × 2.01 × 100 = 100.4999… daba 100 (Codex D1 r1 #4).
 * Las salidas no bajan de 0 por sí solas (como siempre); lo que regresó por un reembolso se resta aparte, redondeado una vez por
 * tipo, y puede dejar el periodo en negativo: es inventario que volvió (hz:fadcb147:D30).
 */
function enCentavos(
  costImpact: Prisma.Decimal | null | undefined,
  piezas: PiezaVendida[],
  regresoDeInsumos: Prisma.Decimal | null | undefined,
  regresoDePiezas: Prisma.Decimal | null | undefined,
): number {
  const centavos = (d: Prisma.Decimal) => d.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  // costImpact de USAGE es negativo (salida) → lo negamos para obtener el costo positivo.
  const recipeCents = centavos(new Prisma.Decimal(costImpact ?? 0).neg())
  const quantityCents = piezas.reduce((s, m) => s + centavos(new Prisma.Decimal(m.costo ?? 0)), 0)
  const regresoCents = centavos(new Prisma.Decimal(regresoDeInsumos ?? 0)) + centavos(new Prisma.Decimal(regresoDePiezas ?? 0))
  return Math.max(0, recipeCents + quantityCents) - regresoCents
}

/**
 * Costo de ventas del periodo, en centavos enteros, como lo LEEN el estado de resultados y el ISR estimado: recetas (USAGE,
 * costImpact negativo → negado) + productos QUANTITY (SALE, |qty| × unitCost), sin lo que salió por un pedido que después se
 * CANCELÓ (hz:a66e7173:D3).
 *
 * El pedido cancelado NUNCA cuenta, en el periodo en que salió: es la misma regla que ya usa el ingreso (orden cancelada →
 * sin ingreso) y el reporte de variación. La fecha de la cancelación no importa, así que una cancelación no deja ningún
 * periodo en negativo. Si un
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
 * única: a lo más uno por venta). Sólo el APLICADO: un CANCELLATION SKIPPED es «la cocina ya lo había empezado» (2b) y lo
 * descontado sigue siendo costo (el filtro vive en `salidaCancelada`).
 * ponytail: «ya existía al cancelar» se decide por hora (misma instancia, mismo reloj); una salida a medio guardar en ese
 * instante queda del lado equivocado. Se vuelve exacto cuando la devolución tome la cerca del vale de venta (hz:7dc9092c:D3).
 * ponytail: las piezas vienen una fila por movimiento, como el `findMany` de antes (mismo redondeo por movimiento); si un
 * periodo llega a pesar, se suman en SQL.
 *
 * Lo que REGRESA al almacén por un reembolso con «Reabastecer» (hz:fadcb147:D30) se resta en el periodo en que regresa, como el
 * reembolso resta ingreso en el suyo (Square acredita el costo al reabastecer; Odoo valora el regreso el día que regresa), y vale
 * lo que costó SALIR en esa venta, nunca el costo de hoy (lo que la comunidad de Odoo reporta como defecto): una venta devuelta
 * completa suma 0 entre los dos meses.
 *
 * 🔴 Desde hz:fadcb147:D37 cada regreso apunta a las salidas EXACTAS que deshace (`asignarRegreso`, `costoDelRegreso.ts`), con
 * cuánto y por cuánto: aquí se resta la suma de esas ligas, sólo de las salidas que cuentan (las que una cancelación devolvió no
 * cuentan, ni su liga: deuda 3806, sin restar dos veces). Lo que sigue es para los regresos sin liga: los de ANTES de D37 y, en
 * una venta donde ese artículo ya había regresado antes de D37, también los nuevos (siguen la regla de D33, B′):
 *   · D33: el costo guardado en el regreso (la pieza en `unitCost`, el insumo en `costImpact` ligado a su línea CUSTOMER_RETURN),
 *     sin los de un renglón con una salida cancelada (también si la cancelación empezó antes del regreso, Codex D33 plan r1 #2).
 *   · D30 (sin costo guardado), con su lectura:
 *   · piezas: el movimiento que deja el vale CUSTOMER_RETURN; su línea es el renglón de la venta ⇒ se valúa con las salidas de ESE
 *     renglón en el vale SALE de la orden. Un ajuste a mano no tiene vale y no cuenta, aunque apunte a un reembolso.
 *   · insumos: el ADJUSTMENT de `restockItem` (referencia = el reembolso, sin renglón) ⇒ las salidas de ese insumo en los renglones
 *     que el reembolso anotó en su vale CUSTOMER_RETURN (si no anotó, en toda la orden).
 *   · la orden con vales por área, o anterior a los vales de inventario (sin vale SALE): sus salidas guardan la orden o la reserva
 *     del vale ⇒ se valúa con las de toda la orden (piezas: con costo desde hz:7dc9092c:D20).
 * Topes (Codex D30 r1 y r2): se resta a lo más lo que salió menos lo que ya regresó por reembolsos anteriores (un regreso por peso
 * que repone piezas en vez de kilos, dos reembolsos que reponen lo mismo o una receta que cambió no bajan el costo de más), y todos
 * los regresos de una venta se valúan con las salidas que ya existían al regresar lo PRIMERO: una salida que llega después no
 * cambia un mes ya leído, y entre todos nunca suman más de lo que salió. Si la venta además se canceló, sus salidas ya no cuentan y
 * su regreso tampoco resta (no se resta dos veces; deuda 3806). Sin «Reabastecer» no hay regreso.
 * ponytail: un regreso viejo de insumo no tiene renglón y se valúa al promedio de ese insumo en los renglones devueltos; si un
 * reembolso anterior devolvió una parte de los mismos renglones, su regreso entero cuenta como «ya regresó» (puede restar de menos,
 * nunca de más). Los de D37 ya son exactos por salida.
 * ponytail: un ajuste de insumo a mano que apunta a un reembolso cuenta como regreso, con el mismo tope; no si ese reembolso ya
 * regresó el insumo con costo guardado (Codex D33 plan r1 #1).
 * ponytail: una salida que llega DESPUÉS del primer regreso (vale de venta atrasado que aplica el barrido) cuenta entera, como antes
 * de D30. Exacto si el regreso se reconoce en el periodo de la salida.
 * ponytail: una cancelación que llega DESPUÉS del regreso quita su resta del mes del regreso, como D3 quita la salida del mes de la
 * venta: un mes ya contabilizado se lee distinto de su póliza hasta reabrirlo (pasa sólo si se reembolsa y después se cancela).
 * ponytail: lo que ya regresó de un insumo por reembolsos ANTERIORES y las salidas de vales o ventas viejas se buscan por referencia,
 * que no tiene índice; sólo corren si la orden tiene más de un reembolso, vales o es anterior a los vales de inventario. Si llega a
 * pesar, índice (rawMaterialId, reference) / (inventoryId, reference).
 */
export async function computePeriodCogsCents(venueId: string, from: Date, to: Date): Promise<number> {
  // Las consultas en UNA foto de la base (Codex código r1 #2 de hz:7dc9092c:D5): una cancelación o un regreso que se guarda
  // entre ellas ya no deja el costo de insumos de antes con las piezas de después.
  const enElPeriodo = Prisma.sql`r."createdAt" >= ${utcTs(from)} AND r."createdAt" <= ${utcTs(to)}`
  const [rm, inv, rmDevuelto, invDevuelto, rmGuardado, invGuardado, rmLigado, invLigado] = await prisma.$transaction(
    [
      prisma.$queryRaw<Suma>`
      SELECT SUM(rmm."costImpact") AS total
        FROM "RawMaterialMovement" rmm
       WHERE rmm."venueId" = ${venueId}
         AND rmm.type = 'USAGE'
         AND rmm."createdAt" >= ${utcTs(from)}
         AND rmm."createdAt" <= ${utcTs(to)}
         AND NOT (rmm.quantity < 0 AND ${salidaCancelada('rmm')})
    `,
      prisma.$queryRaw<PiezaVendida[]>`
      SELECT ${costoDeSalidaDePieza('im')} AS costo
        FROM "InventoryMovement" im
        JOIN "Inventory" i ON i.id = im."inventoryId"
       WHERE i."venueId" = ${venueId}
         AND im.type = 'SALE'
         AND im."createdAt" >= ${utcTs(from)}
         AND im."createdAt" <= ${utcTs(to)}
         AND NOT (im.quantity < 0 AND ${salidaCancelada('im')})
    `,
      // Lo que regresó ANTES de D33 (sin costo guardado), con la lectura de D30 (`costoDelRegreso.ts`, la misma que usa el escritor
      // para no acreditarlo dos veces).
      prisma.$queryRaw<Suma>`SELECT SUM(credito) AS total FROM (${regresosViejosDeInsumos(venueId, enElPeriodo)}) q`,
      prisma.$queryRaw<Suma>`SELECT SUM(credito) AS total FROM (${regresosViejosDePiezas(venueId, enElPeriodo)}) q`,
      // D33: con su costo guardado y sin liga (también el excedente sin costo de D37), sin los de un renglón con una salida cancelada.
      prisma.$queryRaw<Suma>`SELECT SUM(credito) AS total FROM (${regresosGuardadosDeInsumos(venueId, enElPeriodo)}) q`,
      prisma.$queryRaw<Suma>`SELECT SUM(credito) AS total FROM (${regresosGuardadosDePiezas(venueId, enElPeriodo)}) q`,
      // D37: cada regreso ligado a la salida exacta que deshace, sólo si esa salida cuenta (no la devolvió una cancelación).
      prisma.$queryRaw<Suma>`
      SELECT SUM(l.amount) AS total
        FROM "RawMaterialReturnLink" l
        JOIN "RawMaterialMovement" r ON r.id = l."returnMovementId"
        JOIN "RawMaterialMovement" s ON s.id = l."sourceMovementId"
       WHERE r."venueId" = ${venueId}
         AND ${enElPeriodo}
         AND NOT ${salidaCancelada('s')}
    `,
      prisma.$queryRaw<Suma>`
      SELECT SUM(l.amount) AS total
        FROM "InventoryReturnLink" l
        JOIN "InventoryMovement" r ON r.id = l."returnMovementId"
        JOIN "Inventory" i ON i.id = r."inventoryId"
        JOIN "InventoryMovement" s ON s.id = l."sourceMovementId"
       WHERE i."venueId" = ${venueId}
         AND ${enElPeriodo}
         AND NOT ${salidaCancelada('s')}
    `,
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  const suma = (...partes: Suma[]) => partes.reduce((t, p) => t.add(p[0]?.total ?? 0), new Prisma.Decimal(0))
  return enCentavos(rm[0]?.total, inv, suma(rmDevuelto, rmGuardado, rmLigado), suma(invDevuelto, invGuardado, invLigado))
}

/**
 * COGS del periodo para un rango en formato STRING (YYYY-MM-DD), parseado en la zona horaria del local
 * (tz-safe — evita el trap de `new Date('YYYY-MM-DD')` que resuelve a medianoche del host, no del local).
 * Envuelve a `computePeriodCogsCents`. Devuelve 0 si el local no existe. El ISR general lo resta sólo a una persona
 * moral; a la física, que deduce la compra al pagarla, sólo se lo avisa (hz:7dc9092c:D18).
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
  const suyas: Prisma.JournalEntryWhereInput = {
    organizationId: scope.organizationId,
    rfc: scope.rfc,
    source: JournalEntrySource.COGS,
    period,
    idempotencyKey: { startsWith: prefijo },
  }
  let registro = false
  let totalCogsCents = 0
  // Después de cada póliza se vuelve a leer, hasta que el libro diga lo mismo que el costo (Codex código r1 #1): si otra
  // generación o una venta se cruzó entre la lectura y el registro, el libro se corrige en esta misma llamada.
  for (let vuelta = 1; ; vuelta++) {
    // Lo registrado se lee ANTES que el costo (Codex plan r1 #1): si otra generación registra entre medio, ya usó la llave
    // que vamos a usar y la nuestra no entra; la vuelta siguiente lee lo suyo.
    const { llaves, priorCents } = await registradoEnElLibro(suyas)
    totalCogsCents = await computePeriodCogsCents(venueId, from, to)
    const deltaCents = totalCogsCents - priorCents
    if (deltaCents === 0) {
      return registro
        ? { posted: true, cogsCents: totalCogsCents }
        : { posted: false, cogsCents: totalCogsCents, reason: llaves === 0 ? 'noCogs' : 'upToDate' }
    }

    // Sólo se registra hasta MAX_VUELTAS veces, y cada póliza se vuelve a leer antes de salir (Codex código r2 #1).
    if (vuelta > MAX_VUELTAS) break

    const sube = deltaCents > 0
    const monto = Math.abs(deltaCents)
    const costo = { ledgerAccountId: cogsAcct, debitCents: sube ? monto : 0, creditCents: sube ? 0 : monto, description: LINEA_COSTO }
    const inventario = {
      ledgerAccountId: invAcct,
      debitCents: sube ? 0 : monto,
      creditCents: sube ? monto : 0,
      description: LINEA_INVENTARIO,
    }
    let entry: PolizaDeCosto
    try {
      entry = await postJournalEntry(
        venueId,
        {
          date: toStr, // último día del periodo
          type: JournalEntryType.DIARIO,
          source: JournalEntrySource.COGS,
          idempotencyKey: `${prefijo}n${llaves}`,
          concept: sube
            ? `Costo de ventas ${period}`
            : `Ajuste de costo de ventas ${period} (inventario devuelto por cancelaciones o reembolsos)`,
          lines: sube ? [costo, inventario] : [inventario, costo],
        },
        { staffId: actorStaffId },
        // Si el RFC de la sucursal cambia a media generación, no se escribe en el libro del RFC nuevo lo calculado con el
        // anterior (Codex código r1 #6): la siguiente generación lo calcula con el nuevo.
        { organizationId: scope.organizationId, rfc: scope.rfc },
      )
    } catch (err) {
      // Ya se registró una en esta corrida (p. ej. otro contador cerró el mes entre medio): no se esconde (Codex código r2 #2).
      if (!registro) throw err
      logger.warn(`[cogs] La póliza de costo de ${period} quedó a medias: ${err instanceof Error ? err.message : String(err)}`)
      return { posted: true, cogsCents: totalCogsCents, reason: 'concurrentGeneration' }
    }
    // Con una llave ya usada, el registro devuelve la póliza de OTRA generación: la vuelta siguiente la lee y sigue.
    if (costoRegistrado(entry) === deltaCents) registro = true
  }
  // ponytail: si cada vuelta se cruza con otro cambio, la siguiente generación termina de cuadrar (lo registrado es la base).
  logger.warn(`[cogs] La póliza de costo de ${period} no cuadró tras ${MAX_VUELTAS} vueltas: otra generación o venta se cruzó.`)
  return { posted: registro, cogsCents: totalCogsCents, reason: 'concurrentGeneration' }
}

/**
 * Lo que las pólizas de costo de la sucursal ya registraron, sumado en la base (sin tope; Codex código r1 #4), y cuántas llaves
 * van: la llave cuenta también las canceladas (nunca se repite); lo registrado, sólo las vigentes, como lo lee el libro. Primero
 * las llaves y luego las sumas: si otra generación registra entre medio, nuestra llave choca con la suya.
 */
async function registradoEnElLibro(suyas: Prisma.JournalEntryWhereInput): Promise<{ llaves: number; priorCents: number }> {
  const llaves = await prisma.journalEntry.count({ where: suyas })
  const vigentes: Prisma.JournalEntryWhereInput = { ...suyas, status: { not: JournalEntryStatus.CANCELLED } }
  const [conRenglon, sinRenglon] = await Promise.all([
    prisma.journalLine.aggregate({
      _sum: { debitCents: true, creditCents: true },
      where: { description: LINEA_COSTO, journalEntry: vigentes },
    }),
    // Las de antes de D5 no nombran su renglón y todas fueron DEBE Costo / HABER Inventario: su costo es su total.
    prisma.journalEntry.aggregate({
      _sum: { totalDebitCents: true },
      where: { ...vigentes, lines: { none: { description: LINEA_COSTO } } },
    }),
  ])
  const priorCents = (conRenglon._sum.debitCents ?? 0) - (conRenglon._sum.creditCents ?? 0) + (sinRenglon._sum.totalDebitCents ?? 0)
  return { llaves, priorCents }
}

const LINEA_COSTO = 'Costo de ventas'
const LINEA_INVENTARIO = 'Inventario'
const MAX_VUELTAS = 4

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
