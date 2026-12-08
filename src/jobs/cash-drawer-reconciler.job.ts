import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import type { CronJob } from 'cron'
import logger from '../config/logger'
import { logAction } from '../services/dashboard/activity-log.service'
import { scheduleJob } from '../observability/jobContext'
import {
  cajonQueAdoptaElCobro,
  notaAntesDeAbrirDelNegocio,
  postCashRefundToDrawer,
  postCashSaleToDrawer,
  cashRefundDrawerLocalId,
  cashSaleDrawerLocalId,
  NOTA_ANTES_DE_ABRIR,
  type PagoParaElCajon,
  SQL_REEMBOLSO_QUE_APARTA,
} from '../services/shared/cashDrawerPosting'
import { cajaDeLaVentaCerradaDe, cajaDeLaVentaDe, esVentaDeCajaCerrada, esVentaDeTurnoCerrado } from '../services/shared/paymentShiftClaim'
import { cajaDelPago } from '../services/shared/cajaDelAparato'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '../services/shared/tenderSemantics'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'
import { DEFAULT_TIMEZONE } from '../utils/datetime'
import { BUSINESS_DAY_START_HOUR } from '../services/shared/cashDrawerAutoClose'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'
import { EXCHANGE_REFUND_ROLE } from '../services/exchanges/exchangeMarks'

/**
 * Cash drawer reconciler — fase 3 de la unificación de caja: NINGUNA venta en efectivo se
 * queda sin anotar en el cajón.
 *
 * `postCashSaleToDrawer` corre DESPUÉS del commit del cobro y falla abierto (nunca lanza).
 * Si el proceso muere entre el commit y el posting, o la escritura truena, el Payment existe
 * y el cajón no se entera — para siempre. Es el riesgo P0 #1 de la auditoría del 27-ago:
 * un faltante inventado que el cierre le cobra al cajero.
 *
 * No hay tabla nueva ni outbox: el `Payment` YA es la fuente de verdad y el `localId` del
 * evento ya es determinista (`srv-cash-sale:<paymentId>`), así que "reponer" es llamar al
 * mismo helper, que es idempotente por índice único. Barrer dos veces no duplica.
 *
 * 🔴 LA REGLA QUE PROTEGE LOS CIERRES YA FIRMADOS: una venta se repone en la sesión de SU caja cuya
 * ventana [openedAt, closedAt] cubre su LLEGADA (`targetSessionId`, regla 1) y nunca en un cierre
 * ajeno. Task 7 (hz:de3ca3e4:D1, regla 2): lo cobrado en un aparato ANTES de abrir (`horaDelCobro`
 * anterior a la apertura), el mismo día de negocio y después del último cierre de esa caja, va a la
 * sesión que se abrió después y que seguía abierta cuando llegó el pago, con la nota «Antes de abrir
 * la caja · HH:mm» (`cajonQueAdoptaElCobro`). Si esa sesión ya cerró, entra igual (llegó antes del
 * cierre) y su diferencia se recalcula con registro, como cualquier reposición tardía. Lo demás
 * (sin hora, de otro día, antes de un cierre, llegado después del cierre) se cuenta como
 * `outsideDrawer` y se reporta: «Sin caja» — no se esconde.
 *
 * Compatibilidad con apps viejas: no depende de ellas. El servidor ya es dueño del CASH_SALE
 * (`syncEvents` descarta el del cliente), así que una app sin actualizar que siga empujando su
 * venta no produce doble conteo ni con el posting inline ni con este barrido.
 */

/** No pisar el posting inline, que corre segundos después del commit del cobro. */
const GRACE_MS = 3 * 60 * 1000
/** Ventana de búsqueda hacia atrás: más allá de esto, un cierre ya se dio por bueno. */
const LOOKBACK_DAYS = 7
const BATCH_LIMIT = 200

type CronHandle = Pick<CronJob, 'start' | 'stop'>

export interface UnpostedCashPayment {
  id: string
  venueId: string
  orderId: string | null
  /** El turno al que el cobro quedó atado al nacer: la liga EXACTA con su caja (`CashDrawerSession.shiftId`). */
  shiftId?: string | null
  /** S3: la caja que el POS capturó al cobrar sin red (marca `cajaDeLaVenta` de `Payment.posRawData`, la escribe el servidor). */
  cajaDeLaVenta?: string | null
  /**
   * hz:de3ca3e4:D1 (#3): venta APARTADA (turno o caja ya cerrados) cuya caja capturada la cerró el sistema SIN conteo. Sólo va a ESA
   * caja y sólo si sigue sin conteo bajo su candado; nunca a otra por la hora.
   */
  apartada?: boolean
  status: string
  type: string | null
  method: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  amount: unknown
  tipAmount: unknown
  /** Rappi 2b: lo cobrado por cuenta de un tercero; su PAY_IN va a la misma sesión que la venta. */
  thirdPartyCashAmount?: unknown
  /** Redondeo de efectivo: lo que la cajera cobró de más o de menos; el CASH_SALE repuesto lo suma (como al cobrar). */
  cashRoundingAmount?: unknown
  processedById: string | null
  createdAt: Date
  /** Cambio: la elección durable manda sobre cualquier ventana/turno inferido, incluso si fue «sin caja». */
  exchangeId?: string | null
  cashDrawerSessionId?: string | null
  /** Varias cajas (Task 5): la caja guardada en el pago; sólo una gaveta de ESA caja lo repone. */
  cashRegisterId?: string | null
  sinCaja?: boolean | null
  /** Task 7: la hora segura del aparato (Task 3). `null` = desconocida: nunca se adopta de antes de abrir. */
  horaDelCobro?: Date | null
  /** Task 7: la venta tiene un reembolso en efectivo sin hora (panel, MCP) o de un aparato «Ninguna»: no se adopta de antes de abrir. */
  reembolsoQueAparta?: boolean
  /**
   * Codex vc-codigo-r2 #2: el reembolso de una venta que una apertura sumó «antes de abrir», hecho ANTES de esa apertura (se cruzó con
   * ella y salió sin movimiento): la sesión de su venta. Venta y devolución van juntas.
   */
  sesionDeSuVenta?: string | null
}

export interface SessionWindow {
  id: string
  venueId: string
  openedAt: Date
  closedAt: Date | null
  /** Turno ligado a esta caja (null en cajas anteriores a la apertura unificada). */
  shiftId?: string | null
}

export interface ReconcilerResult {
  scanned: number
  reposted: number
  alreadyPosted: number
  outsideDrawer: number
  notDrawerCash: number
  /** Más de una caja cubría el instante y ninguna es la LIGADA al cobro: no se adivina, se reporta. */
  ambiguous: number
  errors: number
  skipped: number
}

/**
 * 🔴 A QUÉ CAJA se repone un cobro (revisión del 5-sep-2026). Antes se tomaba «la más nueva cuya
 * ventana cubre el instante» — con la hora REAL del aparato (N1) dos cajas del mismo venue pueden
 * traslaparse (cierre a mano a las 15:00, reapertura a las 15:05 con `openedAt` 14:00), y elegir
 * la más nueva movía dinero histórico a un cierre ajeno. El resolutor del dashboard
 * (`resolveShiftCashDrawer`) trata ese caso como AMBIGUO y no firma; aquí se hace lo mismo.
 *
 * Regla, en orden:
 *   1. si el cobro trae `shiftId` y alguna caja que cubre el instante está LIGADA a ese turno, ésa;
 *   2. si sólo hay una caja que cubre el instante, ésa — salvo que esté ligada a OTRO turno que el
 *      del cobro (entonces es contradicción, no coincidencia);
 *   3. si hay varias y ninguna es la ligada, AMBIGUO: no se repone y se cuenta;
 *   4. si no hay ninguna, FUERA DE CAJA (regla original).
 */
export type DrawerChoice =
  /** `fueraDeSuVentana`: la caja capturada, que cerró antes de que subiera la venta; sólo se anota si nadie la contó. */
  | { kind: 'SESSION'; id: string; fueraDeSuVentana?: true; antesDeAbrir?: true }
  | { kind: 'OUTSIDE' }
  | { kind: 'AMBIGUOUS'; candidates: string[] }

export function elegirCajaParaReponer(
  p: Pick<UnpostedCashPayment, 'shiftId' | 'cajaDeLaVenta' | 'apartada'>,
  windows: SessionWindow[],
): DrawerChoice {
  // hz:de3ca3e4:D1 (#3): la venta apartada sólo a SU caja y siempre por el camino estricto (abierta, o cerrada sin conteo bajo su candado):
  // dentro de su ventana una caja CONTADA también la cubre, y ahí no se toca un corte firmado.
  if (p.apartada) return p.cajaDeLaVenta ? { kind: 'SESSION', id: p.cajaDeLaVenta, fueraDeSuVentana: true } : { kind: 'OUTSIDE' }
  // 🔴 S3 (Codex r6 código #1): la caja que el POS capturó al cobrar manda sobre la hora. Si la cerró el sistema antes de que la venta
  // subiera, su ventana ya no cubre el cobro y la única que lo cubre es la que se abrió después: ahí no va. Dentro de su ventana, como
  // cualquier reposición; fuera, sólo si nadie la contó (el posting lo comprueba bajo el candado de la caja).
  if (p.cajaDeLaVenta) {
    return windows.some(w => w.id === p.cajaDeLaVenta)
      ? { kind: 'SESSION', id: p.cajaDeLaVenta }
      : { kind: 'SESSION', id: p.cajaDeLaVenta, fueraDeSuVentana: true }
  }
  if (windows.length === 0) return { kind: 'OUTSIDE' }
  if (p.shiftId) {
    const ligada = windows.find(w => w.shiftId === p.shiftId)
    if (ligada) return { kind: 'SESSION', id: ligada.id }
  }
  if (windows.length === 1) {
    const unica = windows[0]
    // Una caja ligada a OTRO turno no es «la única candidata»: es la contradicción que la liga
    // existe para detectar.
    if (p.shiftId && unica.shiftId && unica.shiftId !== p.shiftId) return { kind: 'AMBIGUOUS', candidates: [unica.id] }
    return { kind: 'SESSION', id: unica.id }
  }
  return { kind: 'AMBIGUOUS', candidates: windows.map(w => w.id) }
}

interface Dependencies {
  cron?: CronHandle
  now: () => Date
  retryEntry: typeof retry
  findUnpostedCashPayments: (since: Date, until: Date, limit: number) => Promise<UnpostedCashPayment[]>
  findUnpostedCashRefunds: (since: Date, until: Date, limit: number) => Promise<UnpostedCashPayment[]>
  /** Varias cajas: sólo las gavetas de la caja `cashRegisterId` (null = la principal). */
  findSessionsCovering: (venueId: string, at: Date, cashRegisterId: string | null) => Promise<SessionWindow[]>
  /** Rappi 2b: la sesión donde YA quedó la venta de este cobro (`srv-cash-sale:`), o null. */
  findCashSaleSession: (venueId: string, paymentId: string) => Promise<string | null>
  /** Task 7: la decisión de la regla 2 (`cajonQueAdoptaElCobro`) para un cobro con hora del aparato. */
  adoptaElCobro: (p: UnpostedCashPayment) => Promise<{ sesionId: string; antesDeAbrir: boolean } | null>
  postSale: (p: UnpostedCashPayment, sessionId: string, fueraDeSuVentana?: boolean, antesDeAbrir?: boolean) => Promise<string>
  postRefund: (p: UnpostedCashPayment, sessionId: string) => Promise<string>
}

/**
 * Pagos COMPLETED (no reembolso) que NO tienen su evento `srv-cash-sale:<id>`. El filtro
 * semántico fino (`paymentCountsAsDrawerCash`) se aplica en memoria porque su precedencia
 * (fundsFlow → snapshot → legacy) no cabe en un `where`; el SQL sólo acota candidatos.
 */
/**
 * Candidatos a reposición: ventas en efectivo SIN su movimiento de caja.
 *
 * 🔴 Las dos condiciones que acotan el trabajo se resuelven en SQL, no en JS. Antes el filtro
 * de "ya posteado" corría DESPUÉS del `take: 200`, y nada excluía los pagos que caen fuera de
 * toda sesión de caja — que no se pueden reponer nunca (meterlos en una caja posterior movería
 * dinero histórico a un cierre ajeno) y que, por ser los más antiguos, encabezan la fila de
 * forma permanente. Medido en producción el 28-ago: 467 candidatos en la ventana de 7 días,
 * 466 sin evento y CERO reparables. El presupuesto se gastaba entero en casos imposibles, y un
 * pago que sí hiciera falta reponer habría quedado detrás de esos 466 sin ser alcanzado jamás.
 */
/**
 * SQL: el inicio (UTC, como las columnas) del día de negocio de `s."openedAt"` en la zona de la sucursal de `p`: lo mismo que
 * `businessDayStart` (la hora local menos el corte, truncada al día, más el corte). Una zona que Postgres no conoce cae en la de
 * default, como `seAcaboElDiaDelNegocioDeSql`: nunca tumba la pasada de todos los negocios.
 */
if (!Number.isInteger(BUSINESS_DAY_START_HOUR) || BUSINESS_DAY_START_HOUR < 0 || BUSINESS_DAY_START_HOUR > 23) {
  throw new Error(`cash-drawer-reconciler: hora de corte inválida (${BUSINESS_DAY_START_HOUR})`)
}
const CORTE = Prisma.raw(`INTERVAL '${BUSINESS_DAY_START_HOUR} hours'`)
const INICIO_DEL_DIA_DE_LA_APERTURA = Prisma.sql`(
  SELECT ((DATE_TRUNC('day', ((s."openedAt" AT TIME ZONE 'UTC') AT TIME ZONE z.tz) - ${CORTE}) + ${CORTE}) AT TIME ZONE z.tz) AT TIME ZONE 'UTC'
  FROM "Venue" vz
  CROSS JOIN LATERAL (
    SELECT CASE WHEN vz.timezone IN (SELECT name FROM pg_timezone_names) THEN vz.timezone ELSE ${DEFAULT_TIMEZONE}::text END AS tz
  ) z
  WHERE vz.id = p."venueId"
)`

async function findUnpostedCashPaymentsDb(since: Date, until: Date, limit: number): Promise<UnpostedCashPayment[]> {
  const candidatos = await prisma.$queryRaw<
    Array<{ id: string; exchangeId: string | null; cashDrawerSessionId: string | null; reembolsoQueAparta: boolean }>
  >`
    SELECT p.id, x.id AS "exchangeId", x."cashDrawerSessionId",
      -- Task 7: venta y devoluciones juntas (un reembolso sin hora o de un aparato «Ninguna» aparta la venta de la regla 2).
      ${SQL_REEMBOLSO_QUE_APARTA} AS "reembolsoQueAparta"
    FROM "Payment" p
    LEFT JOIN "Exchange" x ON x."venueId" = p."venueId" AND x."newOrderId" = p."orderId"
      -- Sólo SUS abonos: un efectivo ya capturado puede llegar después a esa misma venta cerrada.
      AND ((x.result->'paymentIds') ? p.id)
    WHERE p.status = 'COMPLETED'
      AND p.type NOT IN ('REFUND', 'TEST')
      -- Varias cajas: el cobro de un aparato «Ninguna» no entra a ningún cajón.
      AND p."sinCaja" = false
      AND p."originSystem" = 'AVOQADO'
      AND p."createdAt" >= ${utcTs(since)}
      AND p."createdAt" <= ${utcTs(until)}
      AND (
        p."fundsFlow" = 'CASH_DRAWER'
        OR (p."fundsFlow" IS NULL AND (p.method = 'CASH' OR p."tenderCountsAsCash" = true))
      )
      AND (
        (
          NOT EXISTS (
            -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
            SELECT 1 FROM "CashDrawerEvent" e
            WHERE e."venueId" = p."venueId" AND e."localId" = 'srv-cash-sale:' || p.id
          )
          -- Rappi 2b: un cobro que sólo cubrió la tarifa de Rappi no tiene venta que anotar (sin esto volvería en cada barrido).
          AND (p."thirdPartyCashAmount" IS NULL OR p.amount + p."tipAmount" > 0)
        )
        -- Rappi 2b: la entrada de lo cobrado por cuenta de Rappi que se perdió (el proceso murió tras el commit).
        OR (
          COALESCE(p."thirdPartyCashAmount", 0) > 0
          AND NOT EXISTS (
            -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
            SELECT 1 FROM "CashDrawerEvent" t
            WHERE t."venueId" = p."venueId" AND t."localId" = 'srv-third-party:' || p.id
          )
        )
      )
      -- 🔴 «Cobrar sin red» (D4): una venta tardía de un turno ya cerrado (marca de marcaDeVentaDeTurnoCerrado,
      -- paymentShiftClaim.ts) ya la contó el cajón de SU turno. Se trata como fuera de cajón —aquí, igual que las que
      -- ninguna caja cubre: fuera del lote— y nunca se adopta en la caja abierta que la ve llegar (faltante falso al cerrar).
      -- S3: la venta de una caja cerrada SIN turno ligado (marca de marcaDeCajaDeLaVentaCerrada) tiene el mismo trato.
      -- hz:de3ca3e4:D1 (#3): salvo que su caja capturada la haya cerrado el SISTEMA sin conteo: el billete está ahí y nadie firmó un
      -- corte. Va sólo a ESA caja; el posting lo comprueba otra vez bajo su candado (una contada después se rechaza).
      AND (
        (p."posRawData" ->> 'ventaDeTurnoCerrado' IS NULL AND p."posRawData" ->> 'cajaDeLaVentaCerrada' IS NULL)
        OR EXISTS (
          SELECT 1 FROM "CashDrawerSession" a
          WHERE a."venueId" = p."venueId"
            AND a.id = COALESCE(p."posRawData" ->> 'cajaDeLaVenta', p."posRawData" ->> 'cajaDeLaVentaCerrada')
            AND a.status = 'CLOSED' AND a."actualAmount" IS NULL AND a."closedByStaffId" IS NULL
        )
      )
      AND (
        EXISTS (
          SELECT 1 FROM "CashDrawerSession" s
          WHERE s."venueId" = p."venueId"
            -- Cambio: la caja que eligió el cambio manda. Ronda 6 (regla 2): sin caja abierta al hacerlo, como cualquier cobro de su caja
            -- (la que cubre su llegada o, abajo, la que abre después el mismo día); nunca una firmada antes de que llegara.
            AND ((x."cashDrawerSessionId" IS NOT NULL AND s.id = x."cashDrawerSessionId") OR (x."cashDrawerSessionId" IS NULL
            AND (x.id IS NULL OR s."closedAt" IS NULL)
            -- Varias cajas (Task 5): sólo una gaveta de la caja del pago.
            AND s."cashRegisterId" IS NOT DISTINCT FROM p."cashRegisterId"
            AND p."createdAt" >= s."openedAt"
            -- Task 7 (C-1): cobrado ANTES de que abriera la que cubre su llegada → no es de la regla 1 (sólo de la 2, abajo).
            AND (p."horaDelCobro" IS NULL OR p."horaDelCobro" >= s."openedAt")
            -- 🔴 Sin NOW(): las columnas son timestamp SIN zona con UTC dentro, y NOW() es timestamptz,
            -- así que COALESCE(closedAt, NOW()) resolvía a timestamptz y Postgres reinterpretaba el
            -- createdAt en la zona de la SESIÓN — en una sesión México, un pago de hace una hora
            -- quedaba FUERA de la caja abierta (medido el 5-sep-2026). En prod (UTC) coincidía por
            -- accidente. Misma forma que la consulta de reembolsos; el bind until ya acota por arriba.
            AND (s."closedAt" IS NULL OR p."createdAt" <= s."closedAt")))
        )
        -- S3 (Codex r6 código #1): o la caja que el POS capturó al cobrar sin red (marca cajaDeLaVenta), aunque cerrara antes.
        -- Un abono de un Cambio nunca: el Cambio pide red y su caja es la que eligió.
        OR (x.id IS NULL AND EXISTS (
          SELECT 1 FROM "CashDrawerSession" s
          WHERE s."venueId" = p."venueId" AND s.id = p."posRawData" ->> 'cajaDeLaVenta'
        ))
        -- Task 7 (regla 2): cobrado en un aparato antes de que abriera una sesión de su caja. 🔴 C-1: deja fuera EXACTAMENTE lo que
        -- decidir (cajonQueAdoptaElCobro) rechaza; si no, esas ventas, que nunca se reponen, encabezan la fila global de 200 para
        -- siempre (la misma falla del 28-ago de la cabecera) y una venta real sin su movimiento no se alcanza nunca.
        OR (x."cashDrawerSessionId" IS NULL AND p."horaDelCobro" IS NOT NULL AND p."posRawData" ->> 'cajaDeLaVenta' IS NULL
          -- Rappi fuera de la regla 2 (I-1), como la apertura.
          AND COALESCE(p."thirdPartyCashAmount", 0) = 0
          -- Venta y devoluciones juntas.
          AND NOT ${SQL_REEMBOLSO_QUE_APARTA}
          -- Una caja archivada no adopta.
          AND NOT EXISTS (SELECT 1 FROM "CashRegister" cr WHERE cr.id = p."cashRegisterId" AND cr."archivedAt" IS NOT NULL)
          AND EXISTS (
          SELECT 1 FROM "CashDrawerSession" s
          WHERE s."venueId" = p."venueId"
            AND s."cashRegisterId" IS NOT DISTINCT FROM p."cashRegisterId"
            AND s."openedAt" > p."horaDelCobro"
            AND s."openedAt" < p."horaDelCobro" + INTERVAL '26 hours'
            AND (s."closedAt" IS NULL OR p."createdAt" <= s."closedAt")
            -- Ronda 6 (regla 2): el abono de un Cambio sin caja, sólo a una abierta.
            AND (x.id IS NULL OR s."closedAt" IS NULL)
            -- El mismo día de negocio que la apertura (4:00 en la zona de la sucursal).
            AND p."horaDelCobro" >= ${INICIO_DEL_DIA_DE_LA_APERTURA}
            -- Después del último cierre de la caja (también deja fuera una sesión que no es la primera después del cobro).
            AND NOT EXISTS (
              SELECT 1 FROM "CashDrawerSession" c
              WHERE c."venueId" = s."venueId" AND c."cashRegisterId" IS NOT DISTINCT FROM s."cashRegisterId"
                AND c."openedAt" < s."openedAt" AND c."closedAt" > p."horaDelCobro"
            )
        ))
      )
    ORDER BY p."createdAt" ASC, p.id ASC
    LIMIT ${limit}
  `
  if (candidatos.length === 0) return []

  const soloEstos = candidatos.map(c => c.id)
  // 🔴 El filtro por `originSystem` vive también en el SQL de arriba: un pago que nació en
  // OTRO sistema de punto de venta (SoftRestaurant vía `pos-sync`) recibió su efectivo en la
  // caja de ESE sistema. Medido en producción: 6,634 en esa situación, hoy inertes porque su
  // venue no abre cajón — el filtro cierra la puerta antes de que eso cambie.
  const rows = await prisma.payment.findMany({
    where: { id: { in: soloEstos } },
    select: {
      id: true,
      venueId: true,
      orderId: true,
      shiftId: true,
      status: true,
      type: true,
      amount: true,
      tipAmount: true,
      thirdPartyCashAmount: true,
      // Redondeo de efectivo: sin él la venta de $39.92 cobrada como $40.00 se repondría como $39.92 (sobrante falso al cerrar).
      cashRoundingAmount: true,
      processedById: true,
      createdAt: true,
      horaDelCobro: true,
      posRawData: true,
      cashRegisterId: true,
      sinCaja: true,
      ...TENDER_SEMANTICS_SELECT,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit,
  })
  // El anti-join ya se hizo en SQL: aquí no queda nada que filtrar, y se ahorra la consulta
  // extra que antes traía los `localId` de las 200 filas para descartarlas en memoria.
  const choices = new Map(candidatos.map(c => [c.id, c]))
  return rows.map(({ posRawData, ...row }) => {
    const apartada = esVentaDeTurnoCerrado(posRawData) || esVentaDeCajaCerrada(posRawData)
    return {
      ...row,
      ...choices.get(row.id),
      // #3: una apartada de antes de este cambio sólo trae la marca de su caja cerrada.
      cajaDeLaVenta: cajaDeLaVentaDe(posRawData) ?? (apartada ? cajaDeLaVentaCerradaDe(posRawData) : null),
      ...(apartada ? { apartada: true } : {}),
    }
  }) as UnpostedCashPayment[]
}

async function findUnpostedCashRefundsDb(since: Date, until: Date, limit: number): Promise<UnpostedCashPayment[]> {
  const refundLocalIdPrefix = cashRefundDrawerLocalId('')
  // Resolve eligibility before LIMIT. Otherwise already-posted refunds (or refunds
  // that can never belong to a drawer session) permanently spend the whole batch.
  const candidates = await prisma.$queryRaw<
    Array<{ id: string; exchangeId: string | null; cashDrawerSessionId: string | null; sesionDeSuVenta: string | null }>
  >`
    SELECT p.id, x.id AS "exchangeId", x."cashDrawerSessionId", v."sessionId" AS "sesionDeSuVenta"
    FROM "Payment" p
    LEFT JOIN "Exchange" x ON x."venueId" = p."venueId"
      AND p."processorData"->'exchange'->>'role' = ${EXCHANGE_REFUND_ROLE.DIFFERENCE}
      AND x.id = p."processorData"->'exchange'->>'exchangeId'
    -- Codex vc-codigo-r2 #2: la venta la sumó una apertura «antes de abrir» y este reembolso es de ANTES de esa apertura (se cruzó con
    -- ella: la apertura no lo vio y él no vio la caja abierta). Va a la sesión de su venta, aunque ya haya cerrado (recálculo y registro).
    -- Uno de después de esa apertura sigue la regla de siempre (su llegada). A lo más una fila: índice único (venueId, localId).
    LEFT JOIN LATERAL (
      SELECT e."sessionId"
      -- ve-posteriores: conciliador: la sesión que adoptó la venta, por su llave
      FROM "CashDrawerEvent" e
      JOIN "CashDrawerSession" s ON s.id = e."sessionId" AND s."venueId" = e."venueId"
      WHERE e."venueId" = p."venueId"
        AND e."localId" = 'srv-cash-sale:' || (p."processorData" ->> 'originalPaymentId')
        AND e.type = 'CASH_SALE'
        AND e.note LIKE ${`${NOTA_ANTES_DE_ABRIR}%`}
        AND p."createdAt" < s."openedAt"
    ) v ON x.id IS NULL
    WHERE p.status = 'COMPLETED'
      AND p.type = 'REFUND'
      AND p."sinCaja" = false
      AND p."originSystem" = 'AVOQADO'
      AND p."createdAt" >= ${utcTs(since)}
      AND p."createdAt" <= ${utcTs(until)}
      AND (
        p."fundsFlow" = 'CASH_DRAWER'
        OR (p."fundsFlow" IS NULL AND (p.method = 'CASH' OR p."tenderCountsAsCash" = true))
      )
      AND NOT EXISTS (
        -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
        SELECT 1 FROM "CashDrawerEvent" e
        WHERE e."venueId" = p."venueId" AND e."localId" = ${refundLocalIdPrefix} || p.id
      )
      AND (v."sessionId" IS NOT NULL OR EXISTS (
        SELECT 1 FROM "CashDrawerSession" s
        WHERE s."venueId" = p."venueId"
          AND ((x.id IS NOT NULL AND s.id = x."cashDrawerSessionId") OR (x.id IS NULL
          -- Varias cajas (Task 5): sólo una gaveta de la caja del reembolso.
          AND s."cashRegisterId" IS NOT DISTINCT FROM p."cashRegisterId"
          AND p."createdAt" >= s."openedAt"
          AND (s."closedAt" IS NULL OR p."createdAt" <= s."closedAt")))
      ))
    ORDER BY p."createdAt" ASC, p.id ASC
    LIMIT ${limit}
  `
  if (candidates.length === 0) return []

  const rows = await prisma.payment.findMany({
    where: { id: { in: candidates.map(candidate => candidate.id) } },
    select: {
      id: true,
      venueId: true,
      orderId: true,
      shiftId: true,
      status: true,
      type: true,
      amount: true,
      tipAmount: true,
      processedById: true,
      createdAt: true,
      cashRegisterId: true,
      sinCaja: true,
      ...TENDER_SEMANTICS_SELECT,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit,
  })
  // The anti-join and drawer-window filter already ran in SQL, so every hydrated
  // row is actionable and none of the batch budget is discarded in memory.
  const choices = new Map(candidates.map(c => [c.id, c]))
  return rows.map(row => ({ ...row, ...choices.get(row.id) })) as UnpostedCashPayment[]
}

/** Sesiones del venue cuya ventana [openedAt, closedAt ∨ ahora] cubre el instante. */
async function findSessionsCoveringDb(venueId: string, at: Date, cashRegisterId: string | null): Promise<SessionWindow[]> {
  return prisma.cashDrawerSession.findMany({
    where: { venueId, cashRegisterId, openedAt: { lte: at }, OR: [{ closedAt: null }, { closedAt: { gte: at } }] },
    select: { id: true, venueId: true, openedAt: true, closedAt: true, shiftId: true },
    orderBy: { openedAt: 'desc' },
  })
}

// Se exporta para poder probar los posts REALES: los tests del barrido inyectan
// dependencias, así que sin esto `postSale`/`postRefund` nunca se ejercitan.
/** Lo que `cajonQueAdoptaElCobro` necesita de un candidato: las mismas exclusiones que el SQL de arriba (C-1, I-1). */
export function pagoParaElCajon(p: UnpostedCashPayment): PagoParaElCajon {
  return {
    venueId: p.venueId,
    caja: cajaDelPago(p),
    llegada: p.createdAt,
    horaDelCobro: p.horaDelCobro ?? null,
    marcas: { cajaDeLaVenta: p.cajaDeLaVenta ?? null },
    reembolsosEnEfectivo: p.reembolsoQueAparta ? [{ horaDelCobro: null }] : [],
    porCuentaDeTercero: Number(p.thirdPartyCashAmount ?? 0) > 0,
  }
}

export const defaults: Dependencies = {
  now: () => new Date(),
  retryEntry: retry,
  findUnpostedCashPayments: findUnpostedCashPaymentsDb,
  findUnpostedCashRefunds: findUnpostedCashRefundsDb,
  findSessionsCovering: findSessionsCoveringDb,
  findCashSaleSession: async (venueId, paymentId) =>
    // ve-posteriores: conciliador: la sesión de la venta, por su llave
    (await prisma.cashDrawerEvent.findFirst({ where: { venueId, localId: cashSaleDrawerLocalId(paymentId) }, select: { sessionId: true } }))
      ?.sessionId ?? null,
  adoptaElCobro: p => cajonQueAdoptaElCobro(prisma, pagoParaElCajon(p)),
  postSale: async (p, sessionId, fueraDeSuVentana, antesDeAbrir) =>
    postCashSaleToDrawer({
      venueId: p.venueId,
      paymentId: p.id,
      caja: cajaDelPago(p),
      orderId: p.orderId,
      status: p.status,
      type: p.type,
      amount: p.amount as never,
      tipAmount: p.tipAmount as never,
      thirdPartyCashAmount: (p.thirdPartyCashAmount ?? null) as never,
      cashRoundingAmount: (p.cashRoundingAmount ?? null) as never,
      method: p.method,
      fundsFlow: p.fundsFlow,
      tenderTypeId: p.tenderTypeId,
      tenderCountsAsCash: p.tenderCountsAsCash,
      staffId: p.processedById,
      targetSessionId: sessionId,
      // S3: la caja capturada fuera de su ventana sólo si sigue sin conteo; nunca recalcula un corte firmado.
      ...(fueraDeSuVentana ? { exigirAbierta: true, admiteCerradaSinConteo: true } : {}),
      // Ronda 6 (regla 2): el abono de un Cambio hecho sin caja abierta, sólo a una caja abierta (bajo su candado); nunca a un corte firmado.
      ...(p.exchangeId && !p.cashDrawerSessionId ? { exigirAbierta: true } : {}),
      // Task 7: lo cobrado antes de abrir lleva su nota (contrato con el POS); si la sesión ya cerró, se recalcula con registro.
      ...(antesDeAbrir && p.horaDelCobro ? { nota: await notaAntesDeAbrirDelNegocio(p.venueId, p.horaDelCobro) } : {}),
    }),
  postRefund: (p, sessionId) =>
    postCashRefundToDrawer({
      venueId: p.venueId,
      refundPaymentId: p.id,
      caja: cajaDelPago(p),
      orderId: p.orderId,
      reason: p.exchangeId ? 'Cambio de producto' : undefined,
      // 🔴 Venta + propina: el cajón sólo ve billetes y el CASH_SALE original entró como la
      // SUMA. Reponer sólo `amount` deja el esperado arriba por la propina, y como el repost
      // es idempotente por `localId` ese faltante inventado ya no se puede corregir.
      amount: new Decimal(String(p.amount ?? 0)).plus(new Decimal(String(p.tipAmount ?? 0))),
      method: p.method,
      fundsFlow: p.fundsFlow,
      tenderTypeId: p.tenderTypeId,
      tenderCountsAsCash: p.tenderCountsAsCash,
      staffId: p.processedById,
      targetSessionId: sessionId,
    }),
}

export class CashDrawerReconcilerJob {
  private readonly d: Dependencies
  private readonly cron: CronHandle
  private running = false

  constructor(overrides: Partial<Dependencies> = {}) {
    this.d = { ...defaults, ...overrides }
    this.cron =
      overrides.cron ??
      scheduleJob(
        'cash-drawer-reconciler',
        DATABASE_JOB_SCHEDULES.cashDrawerReconciler,
        () => {
          void this.runNow().catch(error => logger.error('Cash drawer reconcile failed', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Cash drawer reconciler started')
  }

  stop(): void {
    this.cron.stop()
    logger.info('Cash drawer reconciler stopped')
  }

  async runNow(): Promise<ReconcilerResult> {
    const empty: ReconcilerResult = {
      scanned: 0,
      reposted: 0,
      alreadyPosted: 0,
      outsideDrawer: 0,
      notDrawerCash: 0,
      ambiguous: 0,
      errors: 0,
      skipped: 0,
    }
    if (this.running) return { ...empty, skipped: 1 }
    this.running = true
    try {
      const now = this.d.now()
      const until = new Date(now.getTime() - GRACE_MS)
      const since = new Date(now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000)

      // La lectura de entrada va con retry: es la que muere en la estampida de crons (regla del repo).
      const [sales, refunds] = await this.d.retryEntry(
        () =>
          Promise.all([
            this.d.findUnpostedCashPayments(since, until, BATCH_LIMIT),
            this.d.findUnpostedCashRefunds(since, until, BATCH_LIMIT),
          ]),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cash-drawer-reconciler.find' },
      )

      const result: ReconcilerResult = { ...empty, scanned: sales.length + refunds.length }
      const repostedByVenue = new Map<string, number>()
      const sessionCache = new Map<string, SessionWindow[]>()

      const resolveSession = async (p: UnpostedCashPayment): Promise<DrawerChoice> => {
        if (p.exchangeId && p.cashDrawerSessionId) return { kind: 'SESSION', id: p.cashDrawerSessionId }
        // Ronda 6 (regla 2): el abono de un Cambio hecho sin caja abierta sigue las reglas de cualquier cobro. Su devolución en efectivo
        // sin caja se queda fuera, con su venta (`SQL_REEMBOLSO_QUE_APARTA`).
        if (p.exchangeId && p.type === 'REFUND') return { kind: 'OUTSIDE' }
        // Codex vc-codigo-r2 #2: el reembolso que se cruzó con la apertura que sumó su venta va con su venta.
        if (p.type === 'REFUND' && p.sesionDeSuVenta) return { kind: 'SESSION', id: p.sesionDeSuVenta }
        // Rappi 2b: si la venta de este cobro ya quedó en una caja, su entrada de Rappi va a ESA (aunque ya se haya cerrado).
        if (Number(p.thirdPartyCashAmount ?? 0) > 0) {
          const deLaVenta = await this.d.findCashSaleSession(p.venueId, p.id)
          if (deLaVenta) return { kind: 'SESSION', id: deLaVenta }
        }
        const key = `${p.venueId}:${p.cashRegisterId ?? ''}:${p.createdAt.toISOString()}`
        let windows = sessionCache.get(key)
        if (!windows) {
          windows = await this.d.findSessionsCovering(p.venueId, p.createdAt, p.cashRegisterId ?? null)
          sessionCache.set(key, windows)
        }
        // Task 7: una venta con la hora del aparato (sin caja capturada) se decide con las dos reglas. La hora no elige sesión, sólo
        // aparta: cobrado antes de que abriera la que cubre su llegada → regla 2 o «Sin caja». Lo de la regla 1 sigue por
        // `elegirCajaParaReponer` (turno ligado, ambigüedad).
        if (p.type !== 'REFUND' && p.horaDelCobro && !p.cajaDeLaVenta) {
          const decision = await this.d.adoptaElCobro(p)
          if (!decision) return { kind: 'OUTSIDE' }
          if (decision.antesDeAbrir) return { kind: 'SESSION', id: decision.sesionId, antesDeAbrir: true }
        }
        // M-4: los reembolsos siguen por su LLEGADA (regla 1) a propósito: los del aparato son en línea (`horaDelCobro` = llegada) y
        // los del panel, el MCP y la TPV llegan sin hora, así que hoy no existe uno con hora anterior a la apertura que llegue
        // después de abrir. El día que un reembolso viaje en la cola con su hora, la excepción de la regla 1 («salvo `horaDelCobro`
        // < `openedAt`») tiene que aplicarse también aquí.
        return elegirCajaParaReponer(p, windows)
      }

      const handle = async (
        p: UnpostedCashPayment,
        post: (p: UnpostedCashPayment, sid: string, fueraDeSuVentana?: boolean, antesDeAbrir?: boolean) => Promise<string>,
      ) => {
        try {
          if (!paymentCountsAsDrawerCash(p)) {
            result.notDrawerCash += 1
            return
          }
          const eleccion = await resolveSession(p)
          if (eleccion.kind === 'OUTSIDE') {
            result.outsideDrawer += 1
            return
          }
          if (eleccion.kind === 'AMBIGUOUS') {
            result.ambiguous += 1
            logger.warn('[CASH-DRAWER] reconcile: más de una caja cubre el cobro y ninguna es la ligada; no se adivina', {
              paymentId: p.id,
              venueId: p.venueId,
              shiftId: p.shiftId ?? null,
              candidates: eleccion.candidates,
            })
            return
          }
          const sessionId = eleccion.id
          const outcome = eleccion.fueraDeSuVentana
            ? await post(p, sessionId, true)
            : eleccion.antesDeAbrir
              ? await post(p, sessionId, false, true)
              : await post(p, sessionId)
          if (outcome === 'POSTED') {
            result.reposted += 1
            repostedByVenue.set(p.venueId, (repostedByVenue.get(p.venueId) ?? 0) + 1)
          } else if (outcome === 'ALREADY_POSTED') {
            result.alreadyPosted += 1
          } else if (outcome === 'NOT_DRAWER_CASH') {
            result.notDrawerCash += 1
          } else {
            result.errors += 1
          }
        } catch (error) {
          result.errors += 1
          logger.error('[CASH-DRAWER] reconcile: falló reponer un movimiento', {
            paymentId: p.id,
            venueId: p.venueId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      for (const p of sales) await handle(p, this.d.postSale)
      for (const p of refunds) await handle(p, this.d.postRefund)

      // Reponer algo ES una anomalía (el posting inline falló): va a la bitácora del venue.
      // Un barrido vacío es el estado normal y no ensucia nada.
      for (const [venueId, count] of repostedByVenue) {
        void logAction({
          venueId,
          action: 'CASH_DRAWER_EVENT_REPOSTED',
          entity: 'CashDrawerSession',
          entityId: venueId,
          data: { count, window: { since: since.toISOString(), until: until.toISOString() } },
        })
      }

      if (result.reposted || result.outsideDrawer || result.ambiguous || result.errors) {
        logger.warn('💵 [CASH-DRAWER] reconcile', result)
      } else {
        logger.debug('💵 [CASH-DRAWER] reconcile: nada que reponer', result)
      }
      return result
    } finally {
      this.running = false
    }
  }
}

export const cashDrawerReconcilerJob = new CashDrawerReconcilerJob()
