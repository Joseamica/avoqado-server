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
import { salidaCancelada } from '../inventory/costoDelRegreso'
import { creditosDelPeriodo, sinCreditoGuardado } from '../inventory/regresoConImporte'
import logger from '../../config/logger'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'

const DEFAULT_TZ = 'America/Mexico_City'
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export interface CogsResult {
  posted: boolean
  cogsCents: number
  /** Motivo si NO se posteó: needsFiscalSetup | missingMappings | noCogs | upToDate | concurrentGeneration. */
  reason?: string
}

type PiezaVendida = { quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }

type Suma = Array<{ total: Prisma.Decimal | null }>
type SalidasDeInsumos = Array<{ total: Prisma.Decimal | null; correccion: Prisma.Decimal | null }>

/**
 * La cuenta de siempre, para las dos lecturas: insumos (costImpact negativo → costo, redondeado una vez) + piezas (|qty| × costo,
 * redondeado por movimiento). En Decimal, a medio centavo hacia arriba: en Number, 0.5 × 2.01 × 100 = 100.4999… daba 100 (Codex D1 r1 #4).
 * Las salidas no bajan de 0 por sí solas (como siempre); lo que regresó por un reembolso se resta aparte, redondeado una vez por
 * tipo, y puede dejar el periodo en negativo: es inventario que volvió (hz:fadcb147:D30). Igual la corrección de lo vendido sin
 * existencia (hz:77bc0e80:D41): si se repuso más barato en un mes sin ventas, ese mes baja.
 */
function enCentavos(
  costImpact: Prisma.Decimal | null | undefined,
  correccion: Prisma.Decimal | null | undefined,
  piezas: PiezaVendida[],
  regresoDeInsumos: Prisma.Decimal | null | undefined,
  regresoDePiezas: Prisma.Decimal | null | undefined,
): number {
  const centavos = (d: Prisma.Decimal) => d.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  // costImpact de USAGE es negativo (salida) → lo negamos para obtener el costo positivo.
  const recipeCents = centavos(new Prisma.Decimal(costImpact ?? 0).neg())
  const quantityCents = piezas.reduce((s, m) => s + centavos(new Prisma.Decimal(m.quantity).abs().mul(m.unitCost ?? 0)), 0)
  const regresoCents = centavos(new Prisma.Decimal(regresoDeInsumos ?? 0)) + centavos(new Prisma.Decimal(regresoDePiezas ?? 0))
  return Math.max(0, recipeCents + quantityCents) + centavos(new Prisma.Decimal(correccion ?? 0).neg()) - regresoCents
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
 * 🔴 Desde hz:fadcb147:D33 ese costo lo GUARDA quien escribe el regreso (`valorDelRegreso`, `costoDelRegreso.ts`): la pieza en el
 * `unitCost` de su movimiento y el insumo en el `costImpact` de su movimiento ligado a la línea CUSTOMER_RETURN (y su lote entra a ese
 * costo). Aquí sólo se SUMA, sin la venta cancelada (sus salidas ya no cuentan, su regreso tampoco: deuda 3806, también si la
 * cancelación empezó antes del regreso, Codex D33 plan r1 #2). Lo que sigue es la lectura de D30, sólo para los regresos de
 * ANTES de D33 (sin costo guardado). Qué cuenta como regreso viejo:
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
 * nunca de más). Los de D33 ya son exactos por renglón.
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
  // Lotes con importe (hz:77bc0e80:D41, L1): UNA lectura del interruptor por lectura del costo. Prendido, los regresos de las
  // ventas nuevas suman su crédito guardado y los de antes de la carga siguen con las consultas de hoy; apagado, el SQL de hoy.
  const { prendido } = await modoDeLotesEnTx(prisma)
  const regresosDeHoy = prendido ? sinCreditoGuardado('r') : Prisma.empty
  // Las consultas en UNA foto de la base (Codex código r1 #2 de hz:7dc9092c:D5): una cancelación o un regreso que se guarda
  // entre ellas ya no deja el costo de insumos de antes con las piezas de después.
  const [rm, inv, rmDevuelto, invDevuelto, rmGuardado, invGuardado, ...rmCredito] = await prisma.$transaction(
    [
      // En cantidad 0 sólo mueve dinero: es la corrección de lo vendido sin existencia (`corregirAlPagarDeudaEnTx`).
      prisma.$queryRaw<SalidasDeInsumos>`
      SELECT SUM(rmm."costImpact") FILTER (WHERE rmm.quantity <> 0) AS total,
             SUM(rmm."costImpact") FILTER (WHERE rmm.quantity = 0) AS correccion
        FROM "RawMaterialMovement" rmm
       WHERE rmm."venueId" = ${venueId}
         AND rmm.type = 'USAGE'
         AND rmm."createdAt" >= ${utcTs(from)}
         AND rmm."createdAt" <= ${utcTs(to)}
         AND NOT (rmm.quantity < 0 AND ${salidaCancelada('rmm')})
    `,
      prisma.$queryRaw<PiezaVendida[]>`
      SELECT im.quantity, im."unitCost"
        FROM "InventoryMovement" im
        JOIN "Inventory" i ON i.id = im."inventoryId"
       WHERE i."venueId" = ${venueId}
         AND im.type = 'SALE'
         AND im."createdAt" >= ${utcTs(from)}
         AND im."createdAt" <= ${utcTs(to)}
         AND NOT (im.quantity < 0 AND ${salidaCancelada('im')})
    `,
      // Insumos que regresaron por un reembolso, agrupados por reembolso e insumo, al costo promedio con que ese insumo salió en
      // los renglones que devolvió ese reembolso (o en toda la orden; ver `liga`) y topados a lo que salió menos lo que ya regresó.
      // Y en pesos: lo que ya regresó por reembolsos anteriores se descuenta del costo de estos renglones a su costo unitario MÁS
      // ALTO. Dos reembolsos con renglones encimados (A, luego A+B) valúan con promedios distintos; sin este tope, el segundo podía
      // restar más de lo que quedaba (Codex D30 r3: −$20 en una venta devuelta completa).
      prisma.$queryRaw<Suma>`
      SELECT SUM(LEAST(
               LEAST(reg.cantidad, GREATEST(sal.cantidad - COALESCE(antes.cantidad, 0), 0)) * sal.costo / sal.cantidad,
               GREATEST(sal.costo - COALESCE(antes.cantidad, 0) * sal."maxUnitario", 0))) AS total
        FROM (
          SELECT p.id AS "pagoId", p."orderId", r."rawMaterialId",
                 SUM(r.quantity) AS cantidad, MIN(r."createdAt") AS desde, MAX(r."createdAt") AS hasta
            FROM "RawMaterialMovement" r
            JOIN "Payment" p ON p.id = r.reference AND p."venueId" = r."venueId" AND p.type = 'REFUND'
           WHERE r."venueId" = ${venueId}
             AND r.type = 'ADJUSTMENT'
             AND r.quantity > 0
             AND r."postingLineId" IS NULL
             AND r."createdAt" >= ${utcTs(from)}
             AND r."createdAt" <= ${utcTs(to)}${regresosDeHoy}
             AND NOT EXISTS (
                   SELECT 1 FROM "RawMaterialMovement" n
                    WHERE n."venueId" = r."venueId" AND n."rawMaterialId" = r."rawMaterialId" AND n.reference = r.reference
                      AND n.type = 'ADJUSTMENT' AND n."postingLineId" IS NOT NULL)
           GROUP BY p.id, p."orderId", r."rawMaterialId"
        ) reg
        -- Cómo se liga el regreso con sus salidas. «porReferencia»: la orden tiene vales por área o es anterior a los vales de
        -- inventario (sin vale de venta), y sus salidas guardan la orden o la reserva como referencia. «porRenglon»: el reembolso
        -- anotó qué renglones devolvió (vale CUSTOMER_RETURN, también los de receta) ⇒ sólo las salidas de ESOS renglones.
        CROSS JOIN LATERAL (
          SELECT l."porReferencia", l.renglones, (NOT l."porReferencia" AND l.renglones IS NOT NULL) AS "porRenglon"
            FROM (
              SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId")
                       OR NOT EXISTS (
                         SELECT 1 FROM "InventoryPosting" v
                          WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = reg."orderId" AND v."effectKind" = 'SALE')
                       AS "porReferencia",
                     (SELECT array_agg(cl."effectKey")
                        FROM "InventoryPosting" cp
                        JOIN "InventoryPostingLine" cl ON cl."postingId" = cp.id
                       WHERE cp."venueId" = ${venueId} AND cp."sourceKind" = 'REFUND_PAYMENT' AND cp."sourceId" = reg."pagoId"
                         AND cp."effectKind" = 'CUSTOMER_RETURN') AS renglones
            ) l
        ) liga
        -- Lo que ya regresó de este insumo por reembolsos ANTERIORES de la misma venta (con renglones: sólo los que comparten un
        -- renglón con éste, o los que no anotaron cuáles) y cuándo regresó lo primero.
        CROSS JOIN LATERAL (
          SELECT SUM(y.cantidad) AS cantidad, MIN(y.cuando) AS primero
            FROM (
          SELECT a.quantity AS cantidad, a."createdAt" AS cuando
            FROM "RawMaterialMovement" a
           WHERE EXISTS (
                   SELECT 1 FROM "Payment" pa
                    WHERE pa."venueId" = ${venueId} AND pa."orderId" = reg."orderId" AND pa.type = 'REFUND' AND pa.id <> reg."pagoId")
             AND a."venueId" = ${venueId}
             AND a."rawMaterialId" = reg."rawMaterialId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."postingLineId" IS NULL
             AND a."createdAt" < reg.desde
             AND a.reference IN (
                   SELECT pa.id FROM "Payment" pa
                    WHERE pa."venueId" = ${venueId} AND pa."orderId" = reg."orderId" AND pa.type = 'REFUND' AND pa.id <> reg."pagoId"
                      AND (NOT liga."porRenglon"
                           OR NOT EXISTS (
                                SELECT 1 FROM "InventoryPosting" op
                                 WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                                   AND op."effectKind" = 'CUSTOMER_RETURN')
                           OR EXISTS (
                                SELECT 1 FROM "InventoryPosting" op
                                  JOIN "InventoryPostingLine" ol ON ol."postingId" = op.id
                                 WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                                   AND op."effectKind" = 'CUSTOMER_RETURN' AND ol."effectKey" = ANY (liga.renglones))))
          UNION ALL
          -- D33: lo que ya regresó con su costo guardado, de CUALQUIER reembolso de la venta (Codex D33 código r1 #1).
          SELECT a.quantity, a."createdAt"
            FROM "InventoryPosting" ap
            JOIN "InventoryPostingLine" al ON al."postingId" = ap.id
            JOIN "RawMaterialMovement" a ON a."postingLineId" = al.id
           WHERE ap."venueId" = ${venueId}
             AND ap."orderId" = reg."orderId"
             AND ap."effectKind" = 'CUSTOMER_RETURN'
             AND (NOT liga."porRenglon" OR al."effectKey" = ANY (liga.renglones))
             AND a."rawMaterialId" = reg."rawMaterialId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."createdAt" < reg.desde
            ) y
        ) antes
        -- Lo que salió, con las salidas que ya existían al regresar lo PRIMERO: todos los regresos de la venta se valúan con la misma
        -- foto, así que entre todos nunca suman más de lo que salió (Codex D30 r2 #1).
        CROSS JOIN LATERAL (
          SELECT SUM(x.cantidad) AS cantidad, SUM(x.costo) AS costo, MAX(x.costo / x.cantidad) AS "maxUnitario"
            FROM (
              SELECT -s.quantity AS cantidad, -COALESCE(s."costImpact", 0) AS costo
                FROM "InventoryPosting" sp
                JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
               WHERE sp."venueId" = ${venueId}
                 AND sp."sourceKind" = 'ORDER'
                 AND sp."sourceId" = reg."orderId"
                 AND sp."effectKind" = 'SALE'
                 AND (NOT liga."porRenglon" OR sl."effectKey" = ANY (liga.renglones))
                 AND s."rawMaterialId" = reg."rawMaterialId"
                 AND s.type = 'USAGE'
                 AND s.quantity < 0
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND NOT ${salidaCancelada('s')}
              UNION ALL
              SELECT -s.quantity, -COALESCE(s."costImpact", 0)
                FROM "RawMaterialMovement" s
               WHERE liga."porReferencia"
                 AND s."venueId" = ${venueId}
                 AND s."rawMaterialId" = reg."rawMaterialId"
                 AND s.type = 'USAGE'
                 AND s.quantity < 0
                 AND s."postingLineId" IS NULL
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND s.reference = ANY (ARRAY[reg."orderId"] || ARRAY(
                       SELECT res.id
                         FROM "AreaTicketInventoryReservation" res
                         JOIN "AreaTicket" t ON t.id = res."areaTicketId"
                        WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId"))
            ) x
        ) sal
       WHERE sal.cantidad > 0
    `,
      // Piezas que regresaron con el vale CUSTOMER_RETURN, por renglón, al costo congelado con que salió ESE renglón (o, si la orden
      // tiene vales por área o es anterior a los vales de inventario, al promedio de esa pieza en la orden) y topadas a lo que salió
      // menos lo que ya regresó. Cada renglón se redondea a centavos, como cada salida (Codex D30 r2 #5).
      prisma.$queryRaw<Suma>`
      SELECT SUM(ROUND(LEAST(reg.cantidad, GREATEST(sal.cantidad - COALESCE(antes.cantidad, 0), 0)) * sal.costo / sal.cantidad, 2)) AS total
        FROM (
          SELECT rl.id AS "lineaId", rl."effectKey", rp."orderId", r."inventoryId",
                 SUM(r.quantity) AS cantidad, MIN(r."createdAt") AS desde, MAX(r."createdAt") AS hasta
            FROM "InventoryMovement" r
            JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
            JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
           WHERE rp."venueId" = ${venueId}
             AND r.type = 'ADJUSTMENT'
             AND r.quantity > 0
             AND r."unitCost" IS NULL
             AND r."createdAt" >= ${utcTs(from)}
             AND r."createdAt" <= ${utcTs(to)}
           GROUP BY rl.id, rl."effectKey", rp."orderId", r."inventoryId"
        ) reg
        CROSS JOIN LATERAL (
          SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId")
                   OR NOT EXISTS (
                     SELECT 1 FROM "InventoryPosting" v
                      WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = reg."orderId" AND v."effectKind" = 'SALE')
                   AS "porOrden"
        ) liga
        CROSS JOIN LATERAL (
          SELECT SUM(a.quantity) AS cantidad, MIN(a."createdAt") AS primero
            FROM "InventoryPosting" ap
            JOIN "InventoryPostingLine" al ON al."postingId" = ap.id AND al.id <> reg."lineaId"
             AND (al."effectKey" = reg."effectKey" OR liga."porOrden")
            JOIN "InventoryMovement" a ON a."postingLineId" = al.id
           WHERE ap."venueId" = ${venueId}
             AND ap."orderId" = reg."orderId"
             AND ap."effectKind" = 'CUSTOMER_RETURN'
             AND a."inventoryId" = reg."inventoryId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."createdAt" < reg.desde
        ) antes
        CROSS JOIN LATERAL (
          SELECT SUM(x.cantidad) AS cantidad, SUM(x.costo) AS costo
            FROM (
              SELECT -s.quantity AS cantidad, -s.quantity * COALESCE(s."unitCost", 0) AS costo
                FROM "InventoryPosting" sp
                JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id AND (sl."effectKey" = reg."effectKey" OR liga."porOrden")
                JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
               WHERE sp."venueId" = ${venueId}
                 AND sp."sourceKind" = 'ORDER'
                 AND sp."sourceId" = reg."orderId"
                 AND sp."effectKind" = 'SALE'
                 AND s."inventoryId" = reg."inventoryId"
                 AND s.type = 'SALE'
                 AND s.quantity < 0
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND NOT ${salidaCancelada('s')}
              UNION ALL
              -- Vales por área (con costo desde hz:7dc9092c:D20) y ventas anteriores a los vales de inventario: la salida guarda la
              -- reserva del vale o la orden.
              SELECT -s.quantity, -s.quantity * COALESCE(s."unitCost", 0)
                FROM "InventoryMovement" s
               WHERE liga."porOrden"
                 AND s."inventoryId" = reg."inventoryId"
                 AND s.type = 'SALE'
                 AND s.quantity < 0
                 AND s."postingLineId" IS NULL
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND s.reference = ANY (ARRAY[reg."orderId"] || ARRAY(
                       SELECT res.id
                         FROM "AreaTicketInventoryReservation" res
                         JOIN "AreaTicket" t ON t.id = res."areaTicketId"
                        WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId"))
            ) x
        ) sal
       WHERE sal.cantidad > 0
    `,
      // D33: insumos que regresaron con su costo guardado (ligados a su línea CUSTOMER_RETURN), sin los de un renglón cuya salida ya
      // no cuenta por cancelada: el mismo renglón y la misma regla que la salida (Codex D33 código r1 #3).
      prisma.$queryRaw<Suma>`
      SELECT SUM(r."costImpact") AS total
        FROM "RawMaterialMovement" r
        JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
       WHERE r."venueId" = ${venueId}
         AND r.type = 'ADJUSTMENT'
         AND r.quantity > 0
         AND r."createdAt" >= ${utcTs(from)}
         AND r."createdAt" <= ${utcTs(to)}${regresosDeHoy}
         AND NOT EXISTS (
               SELECT 1
                 FROM "InventoryPosting" sp
                 JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                 JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
                WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = rp."orderId" AND sp."effectKind" = 'SALE'
                  AND sl."effectKey" = rl."effectKey"
                  AND s."rawMaterialId" = r."rawMaterialId" AND s.type = 'USAGE' AND s.quantity < 0
                  AND ${salidaCancelada('s')})
    `,
      // D33: piezas que regresaron con su costo guardado, redondeadas por movimiento como cada salida.
      prisma.$queryRaw<Suma>`
      SELECT SUM(ROUND(r.quantity * r."unitCost", 2)) AS total
        FROM "InventoryMovement" r
        JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
       WHERE rp."venueId" = ${venueId}
         AND r.type = 'ADJUSTMENT'
         AND r.quantity > 0
         AND r."unitCost" IS NOT NULL
         AND r."createdAt" >= ${utcTs(from)}
         AND r."createdAt" <= ${utcTs(to)}
         AND NOT EXISTS (
               SELECT 1
                 FROM "InventoryPosting" sp
                 JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                 JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
                WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = rp."orderId" AND sp."effectKind" = 'SALE'
                  AND sl."effectKey" = rl."effectKey"
                  AND s."inventoryId" = r."inventoryId" AND s.type = 'SALE' AND s.quantity < 0
                  AND ${salidaCancelada('s')})
    `,
      // L1, prendido: el crédito guardado de los regresos de las ventas nuevas, en la misma foto.
      ...(prendido ? [creditosDelPeriodo(venueId, from, to)] : []),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  const suma = (a: Suma, b: Suma) => new Prisma.Decimal(a[0]?.total ?? 0).add(b[0]?.total ?? 0)
  // Los créditos ya vienen en centavos: se suman a los regresos de insumos de hoy y el total se redondea una sola vez, como siempre.
  const regresoDeInsumos = suma(rmDevuelto, rmGuardado).add(rmCredito[0]?.[0]?.total ?? 0)
  return enCentavos(rm[0]?.total, rm[0]?.correccion, inv, regresoDeInsumos, suma(invDevuelto, invGuardado))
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
            : `Ajuste de costo de ventas ${period} (inventario devuelto, o repuesto a otro costo)`,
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
