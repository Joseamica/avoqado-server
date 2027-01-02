/**
 * Las reglas del dinero de un encargo, comprobadas con SQL propio: no usa ninguna función de las que lo escriben o lo enseñan. Si una de ellas se
 * equivoca, aquí no se equivoca igual.
 */
import prisma from '@/utils/prismaClient'

/** Cada renglón es una regla rota de esa sucursal, en llano. `conDeMas`: se cobró a propósito algo que ya no se debía. */
export async function loQueNoCuadra(venueId: string, { conDeMas = false } = {}): Promise<string[]> {
  const filas = await prisma.$queryRaw<{ mal: string }[]>`
    WITH pago AS (
      SELECT p.id, p."orderId" AS cuenta, o."workOrderId" AS encargo, p.amount AS venta, p."tipAmount" AS propina, p.method::text AS forma,
        COALESCE(p."reopenedAmount", 0) AS reabrio, p.type = 'REFUND' AS sale, p."createdAt",
        p."processorData"->>'correccion' IS NOT NULL AS corrige, p."processorData"->>'debidaEn' AS debida,
        COALESCE(p."processorData"->>'corrige', CASE WHEN p."processorData"->>'correccion' IS NOT NULL THEN p."processorData"->>'originalPaymentId' END) AS origen
      FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
      WHERE o."venueId" = ${venueId} AND o."workOrderId" IS NOT NULL AND p.status = 'COMPLETED'
    ), cuenta AS (
      SELECT o.id, o."workOrderId" AS encargo, o."orderNumber" AS folio, o."paymentStatus"::text AS pago, o."remainingBalance" AS saldo,
        o.subtotal, o."discountAmount" AS perdonado, o.subtotal - o."discountAmount" AS vale, o.total - o."tipAmount" AS dice, o."payLater" AS fiada,
        o."terminalRequestedAt" IS NOT NULL AS esperando, o."invoicedOutsideAt" IS NOT NULL AS "porFuera",
        o."paymentStatus" NOT IN ('PAID', 'REFUNDED') AND o.status <> 'CANCELLED' AS abierta,
        COALESCE(s.pagado, 0) AS pagado, COALESCE(s.quedo, 0) AS quedo, COALESCE(s.regresado, 0) AS regresado,
        (SELECT COALESCE(SUM(i.total), 0) FROM "OrderItem" i WHERE i."orderId" = o.id) AS renglones
      FROM "Order" o LEFT JOIN LATERAL (
        SELECT SUM(CASE WHEN p.sale THEN 0 ELSE p.venta END) - SUM(p.reabrio) AS pagado, SUM(p.venta) AS quedo,
          SUM(-p.venta - p.reabrio) FILTER (WHERE p.sale AND p.debida IS NULL) AS regresado
        FROM pago p WHERE p.cuenta = o.id
      ) s ON true
      WHERE o."venueId" = ${venueId} AND o."workOrderId" IS NOT NULL
    ), encargo AS (
      SELECT w.id, 'E-' || lpad(w.number::text, 4, '0') AS folio, w.status::text AS estado, w."creditDueOn" AS vence,
        COALESCE(w."receivedBefore", 0) AS antes, COALESCE(q.total, 0) AS acordado, q.number AS version,
        count(*) FILTER (WHERE c.abierta) AS abiertas, COALESCE(SUM(c.quedo), 0) AS quedo, COALESCE(SUM(c.perdonado), 0) AS perdonado,
        COALESCE(SUM(c.regresado), 0) AS regresado, COALESCE(SUM(GREATEST(c.pagado - c.vale, 0)) FILTER (WHERE NOT c.abierta), 0) AS "deMas",
        CASE WHEN count(c.id) = 0 THEN GREATEST(COALESCE(q.total, 0) - COALESCE(w."receivedBefore", 0), 0)
             ELSE COALESCE(SUM(c.saldo) FILTER (WHERE c.abierta), 0) END AS falta
      FROM "WorkOrder" w LEFT JOIN "WorkOrderQuote" q ON q.id = w."acceptedQuoteId" LEFT JOIN cuenta c ON c.encargo = w.id
      WHERE w."venueId" = ${venueId} GROUP BY w.id, q.id
    ), turno AS (
      SELECT s.id, s."totalSales" AS dinero, s."totalTips" AS propinas, COALESCE(SUM(p.amount), 0) AS "suyo", COALESCE(SUM(p."tipAmount"), 0) AS "suyas"
      FROM "Shift" s LEFT JOIN "Payment" p ON p."shiftId" = s.id AND p.status = 'COMPLETED'
      WHERE s."venueId" = ${venueId} GROUP BY s.id
    ), fija AS (
      SELECT MAX("defaultRate") AS cuanto FROM "CommissionConfig" WHERE "venueId" = ${venueId} AND "calcType" = 'FIXED'
    ), caja AS (
      SELECT regexp_replace("localId", '^srv-(cash-sale|refund):', '') AS pago, CASE WHEN type = 'PAY_OUT' THEN -amount ELSE amount END AS cuanto,
        "posteriorAlCierre" AS tarde
      FROM "CashDrawerEvent" WHERE "venueId" = ${venueId} AND "localId" ~ '^srv-(cash-sale|refund):'
    ), comision AS (
      SELECT p.encargo, SUM(x.neta) AS neta FROM pago p JOIN (
        SELECT "paymentId", "netCommission" AS neta FROM "CommissionCalculation" WHERE "venueId" = ${venueId} AND status <> 'VOIDED'
        UNION ALL
        SELECT "paymentId", (payload->>'netCommission')::numeric FROM "PaymentEffect"
        WHERE "venueId" = ${venueId} AND kind = 'COMMISSION' AND status <> 'DONE'
      ) x ON x."paymentId" = p.id GROUP BY p.encargo
    )
    SELECT folio || ': tiene ' || abiertas || ' cuentas sin cerrar' AS mal FROM encargo WHERE abiertas > 1
    UNION ALL SELECT folio || ': cancelado y con una cuenta sin cerrar' FROM encargo WHERE abiertas > 0 AND estado = 'CANCELLED'
    UNION ALL SELECT format('%s: acordado %s ≠ antes %s + recibido %s + regresado %s + perdonado %s + falta %s', folio, acordado, antes, quedo, regresado, perdonado, falta)
      FROM encargo WHERE estado <> 'CANCELLED' AND acordado <> antes + quedo + regresado + perdonado + falta - "deMas"
    UNION ALL SELECT format('%s: sin cerrar, dice que falta %s y son %s - %s', folio, saldo, vale, pagado) FROM cuenta
      WHERE abierta AND (saldo <> vale - pagado OR saldo <= 0)
    UNION ALL SELECT format('%s: pagada por %s y vale %s', folio, pagado, vale) FROM cuenta WHERE pago = 'PAID' AND (pagado < vale OR (pagado > vale AND NOT ${conDeMas}))
    UNION ALL SELECT format('%s: reembolsada y el negocio se quedó con %s', folio, quedo) FROM cuenta WHERE pago = 'REFUNDED' AND quedo <> 0 AND NOT ${conDeMas}
    UNION ALL SELECT format('%s: sus renglones suman %s, dice %s y vale %s', folio, renglones, dice, vale) FROM cuenta WHERE renglones <> subtotal OR dice <> vale
    UNION ALL SELECT format('%s: por cobrar %s y el encargo está %s, vence %s', c.folio, c.fiada, e.estado, e.vence) FROM cuenta c JOIN encargo e ON e.id = c.encargo
      WHERE c.abierta AND (COALESCE(c.fiada, false) <> (e.estado = 'DELIVERED') OR (c.fiada AND e.vence IS NULL))
    UNION ALL SELECT o."orderNumber" || ': no dice que la levantó quien levantó el encargo' FROM "Order" o JOIN "WorkOrder" w ON w.id = o."workOrderId"
      WHERE o."venueId" = ${venueId} AND w."createdByStaffId" IS NOT NULL AND o."createdById" IS DISTINCT FROM w."createdByStaffId"
    UNION ALL SELECT c.folio || ': espera en la terminal sin poderse cobrar' FROM cuenta c JOIN encargo e ON e.id = c.encargo
      WHERE c.esperando AND (NOT c.abierta OR e.estado <> 'ACCEPTED')
    UNION ALL SELECT format('una corrección de %s que nadie debe', p.venta) FROM pago p WHERE p.corrige AND p.debida IS NULL AND p.reabrio <> -p.venta
    UNION ALL SELECT format('%s se regresaron dos veces: volvieron a su cuenta y al Adicional', p.venta) FROM pago p WHERE p.debida IS NOT NULL AND p.reabrio > 0
    UNION ALL SELECT c.folio || ': con factura de Avoqado y marcada por fuera' FROM cuenta c WHERE c."porFuera" AND (
      EXISTS (SELECT 1 FROM "Cfdi" f WHERE f."orderId" = c.id AND f.status IN ('STAMPING', 'STAMPED', 'CANCEL_REQUESTED'))
      OR EXISTS (SELECT 1 FROM "CfdiGlobalOrden" g JOIN "Cfdi" f ON f.id = g."cfdiId" WHERE g."orderId" = c.id AND f.status IN ('STAMPING', 'STAMPED', 'CANCEL_REQUESTED')))
    UNION ALL SELECT format('el turno dice %s y %s de propina; sus cobros suman %s y %s', dinero, propinas, "suyo", "suyas") FROM turno
      WHERE dinero <> "suyo" OR propinas <> "suyas"
    UNION ALL SELECT format('%s: su comisión fija va en %s', e.folio, COALESCE(c.neta, 0)) FROM encargo e CROSS JOIN fija f
      LEFT JOIN comision c ON c.encargo = e.id LEFT JOIN cuenta p ON p.encargo = e.id AND p.folio = e.folio
      WHERE COALESCE(c.neta, 0) NOT BETWEEN 0 AND f.cuanto
        -- La gana una vez quien cobró lo último de la principal. Con otro precio, o algo regresado, corregido o perdonado, depende de qué fue.
        OR (p.pago = 'PAID' AND e.version = 1 AND p.perdonado = 0 AND e.estado <> 'CANCELLED' AND c.neta IS DISTINCT FROM f.cuanto
            AND NOT EXISTS (SELECT 1 FROM pago x WHERE x.encargo = e.id AND (x.sale OR x.origen IS NOT NULL)))
        OR (COALESCE(p.abierta, true) AND COALESCE(c.neta, 0) <> 0)
    UNION ALL SELECT format('un movimiento de %s en %s está %s veces en la caja, por %s', venta + propina, forma, veces, cuanto) FROM (
      SELECT p.*, (SELECT count(*) FROM caja v WHERE v.pago = p.id) AS veces, (SELECT COALESCE(SUM(v.cuanto), 0) FROM caja v WHERE v.pago = p.id) AS cuanto,
        -- Una corrección va a donde entró su abono, aunque ya esté cerrada; lo demás, a la que estaba abierta. Si se cerró mientras se
        -- guardaba, entra a ésa marcado como que llegó después, sin mover su corte.
        CASE WHEN p.forma <> 'CASH' THEN false
             WHEN EXISTS (SELECT 1 FROM caja v WHERE v.pago = p.id AND v.tarde) THEN true
             WHEN p.origen IS NOT NULL THEN EXISTS (SELECT 1 FROM caja v WHERE v.pago = p.origen)
             ELSE EXISTS (SELECT 1 FROM "CashDrawerSession" s WHERE s."venueId" = ${venueId} AND s."openedAt" <= p."createdAt"
                            AND (s."closedAt" IS NULL OR s."closedAt" > p."createdAt")) END AS entra
      FROM pago p
    ) m WHERE veces <> entra::int OR cuanto <> CASE WHEN entra THEN venta + propina ELSE 0 END`
  return filas.map(f => f.mal)
}

/** Lo que dice cada venta ya cerrada de un encargo, resumido: una vez pagada no cambia nunca. */
export async function contenidoDeLasCerradas(venueId: string): Promise<Map<string, string>> {
  const filas = await prisma.$queryRaw<{ id: string; contenido: string }[]>`
    SELECT o.id, concat_ws('|', o."orderNumber", o.subtotal, o."discountAmount", o.total - o."tipAmount", o."createdAt", o."customerId", o."createdById",
      o."servedById", (SELECT string_agg(concat_ws(',', i.id, i."productName", i.quantity, i."unitPrice", i.total, i."ivaTratamiento"), ';' ORDER BY i.sequence, i.id)
        FROM "OrderItem" i WHERE i."orderId" = o.id)) AS contenido
    FROM "Order" o WHERE o."venueId" = ${venueId} AND o."workOrderId" IS NOT NULL AND o."paymentStatus" IN ('PAID', 'REFUNDED')`
  return new Map(filas.map(f => [f.id, f.contenido]))
}

/** Lo que dice la base de un encargo, en pesos. Cancelado ya no debe nada, y lo regresado es todo lo que salió. */
export async function segunLaBase(id: string) {
  const [fila] = await prisma.$queryRaw<
    [Record<'acordado' | 'antes' | 'recibido' | 'perdonado' | 'regresado' | 'falta' | 'cobros', number>]
  >`
    SELECT COALESCE(q.total, 0)::float8 AS acordado, COALESCE(w."receivedBefore", 0)::float8 AS antes, p.recibido::float8, p.cobros::int,
      c.perdonado::float8, CASE w.status WHEN 'CANCELLED' THEN p.salio ELSE p.regresado END::float8 AS regresado,
      CASE WHEN w.status = 'CANCELLED' THEN 0 WHEN c.hay = 0 THEN GREATEST(COALESCE(q.total, 0) - COALESCE(w."receivedBefore", 0), 0)
           ELSE c.debe END::float8 AS falta
    FROM "WorkOrder" w LEFT JOIN "WorkOrderQuote" q ON q.id = w."acceptedQuoteId"
    CROSS JOIN LATERAL (
      SELECT count(*) AS hay, COALESCE(SUM("discountAmount"), 0) AS perdonado,
        COALESCE(SUM("remainingBalance") FILTER (WHERE "paymentStatus" NOT IN ('PAID', 'REFUNDED') AND status <> 'CANCELLED'), 0) AS debe
      FROM "Order" WHERE "workOrderId" = w.id
    ) c
    CROSS JOIN LATERAL (
      SELECT count(*) AS cobros, COALESCE(SUM(p.amount), 0) AS recibido,
        COALESCE(SUM(-p.amount) FILTER (WHERE p.type = 'REFUND' AND p."processorData"->>'correccion' IS NULL), 0) AS salio,
        COALESCE(SUM(-p.amount - COALESCE(p."reopenedAmount", 0)) FILTER (WHERE p.type = 'REFUND' AND p."processorData"->>'debidaEn' IS NULL), 0)
          AS regresado
      FROM "Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE o."workOrderId" = w.id AND p.status = 'COMPLETED'
    ) p
    WHERE w.id = ${id}`
  return fila
}
