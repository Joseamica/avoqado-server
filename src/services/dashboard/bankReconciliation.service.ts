import { OrderStatus, PaymentFundsFlow, PaymentMethod, PaymentType, Prisma, TransactionStatus } from '@prisma/client'
import Papa from 'papaparse'

import prisma from '../../utils/prismaClient'
import { formatInVenueTimezone, venueEndOfDay, venueStartOfDay } from '../../utils/datetime'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { buildStoragePath, uploadFileToStorage } from '../storage.service'
import { comisionesPorCalcular } from '../payments/comisionPorCalcular'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '../reservation/reservationPrepaymentMarks'
import logger from '../../config/logger'

/**
 * Bank Reconciliation (Conciliación bancaria con IA) — Slice 1 core.
 *
 * El moat: Avoqado SABE lo que depositó (procesó los pagos), así que conciliar el
 * estado de cuenta del banco contra "lo que Avoqado procesó" es de alta confianza —
 * a diferencia de Alegra, que importa CFDI del SAT y adivina.
 *
 * Fuente de candidatos = **pagos electrónicos netos agrupados por día (zona del venue)**.
 * (Decisión 2026-06-15: los settlements `VenueTransaction` van VACÍOS en la data real
 * — `actualSettlementDate` 0/391 — así que derivamos el depósito esperado del Payment,
 * que sí es rico. La IA (parsear PDFs / fuzzy match) es slice 2; el matcher es el contrato
 * estable, el parseo es intercambiable detrás de él.)
 *
 * `matchLines` es PURO y determinista (testeable sin DB ni LLM).
 */

export type ReconMatchStatus = 'UNMATCHED' | 'MATCHED' | 'DUPLICATE'

export interface ParsedBankLine {
  rowIndex: number
  /** Día calendario de la línea, anclado a mediodía local (estable para comparar días). */
  postedDate: Date
  description: string
  reference: string | null
  /** Centavos con signo; depósitos (CREDIT) > 0. */
  amountCents: number
  direction: 'CREDIT' | 'DEBIT'
}

export interface DepositCandidate {
  /** Clave de agrupación = día venue-local (YYYY-MM-DD). */
  key: string
  /** Día del depósito esperado, anclado a mediodía local. */
  date: Date
  /** Depósito esperado = Σ netAmount de pagos electrónicos COMPLETED de ese día. */
  netCents: number
  paymentCount: number
  /**
   * D24: pagos del día con la comisión todavía por calcular. Su neto es PROVISIONAL (sin la comisión), así que el día no se compara
   * contra el banco: ni cuadra ni deja de cuadrar hasta que la comisión llegue.
   */
  pendientesDeCosto?: number
  /** D24: de esos, los que tienen el cálculo de la comisión agotado (DEAD_LETTER): hay que revisarlos. */
  costoSinCalcular?: number
}

export interface MatchResult {
  rowIndex: number
  matchStatus: ReconMatchStatus
  /** 0..1 — 1.0 exacto, 0.9 dentro de tolerancia. */
  matchScore: number
  /** El día-candidato que concilia esta línea, o null si no cuadró. */
  matchedKey: string | null
  /**
   * D24: no cuadró con ningún día completo, pero un día de su ventana tiene la comisión por calcular: no se puede decir que no cuadra.
   * Se guarda «por decidir» (UNMATCHED sin calificación) y se decide al volver a abrir el estado de cuenta.
   */
  porDecidir?: true
}

/**
 * D24: una línea «por decidir» se guarda UNMATCHED y SIN calificación (`matchScore` nulo). Una línea decidida siempre lleva su
 * calificación (0 si no cuadró), así que la marca no choca con nada guardado antes.
 */
const LINEA_POR_DECIDIR = { matchStatus: 'UNMATCHED', matchScore: null, direction: 'CREDIT' } as const
const esPorDecidir = (l: { matchStatus: string; matchScore: unknown; direction: string }): boolean =>
  l.matchStatus === 'UNMATCHED' && l.matchScore === null && l.direction === 'CREDIT'

const toCents = (n: number | { toString(): string } | null | undefined): number => (n == null ? 0 : Math.round(Number(n) * 100))
/** Días de ventana entre la venta y el abono del banco (T+1/T+2): la del matcher y la de «qué día detiene a esta línea». */
const VENTANA_DE_DIAS = 2
const daysBetween = (a: Date, b: Date): number => Math.abs(Math.round((a.getTime() - b.getTime()) / 86_400_000))
const localNoon = (ymd: string): Date => new Date(`${ymd}T12:00:00`)

/** "1,234.56" / "$1,234.56" / "(123.45)" / "-123.45" → centavos enteros con signo. */
function parseAmountCents(raw: string | undefined): number {
  if (!raw) return 0
  let s = raw.trim()
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-')
  s = s
    .replace(/[()$\s]/g, '')
    .replace(/,/g, '')
    .replace(/^-/, '')
  const n = parseFloat(s)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) * (negative ? -1 : 1)
}

/** DD/MM/YYYY · DD-MM-YYYY · YYYY-MM-DD → Date anclada a mediodía local (host-tz-safe para comparar días). */
function parseBankDate(raw: string | undefined): Date | null {
  if (!raw) return null
  const s = raw.trim()
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) // YYYY-MM-DD
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/) // DD/MM/YYYY (convención MX)
  if (m) {
    const year = Number(m[3].length === 2 ? `20${m[3]}` : m[3])
    return new Date(year, Number(m[2]) - 1, Number(m[1]), 12)
  }
  return null
}

const COLS = {
  date: ['fecha', 'date', 'dia'],
  desc: ['descrip', 'concepto', 'detalle', 'description', 'movimiento'],
  ref: ['referencia', 'rastreo', 'folio', 'reference', 'autorizacion'],
  credit: ['abono', 'deposito', 'depósito', 'credito', 'crédito', 'haber'],
  debit: ['cargo', 'retiro', 'debito', 'débito', 'debe'],
  amount: ['monto', 'importe', 'amount', 'valor'],
}
const findCol = (headers: string[], keys: string[]): string | null => headers.find(h => keys.some(k => h.includes(k))) ?? null

/**
 * Parsea un CSV de estado de cuenta a líneas normalizadas. Mapeo de columnas flexible
 * para bancos MX (BBVA/Banorte/Santander/HSBC): soporta columnas separadas cargo/abono
 * o una sola columna monto/importe con signo. (Formatos raros/PDF → IA en slice 2.)
 */
export function parseBankCsv(content: string): ParsedBankLine[] {
  const parsed = Papa.parse<Record<string, string>>(content, {
    header: true,
    skipEmptyLines: true,
    transformHeader: h => h.trim().toLowerCase(),
  })
  const rows = parsed.data
  if (rows.length === 0) return []

  const headers = Object.keys(rows[0])
  const cDate = findCol(headers, COLS.date)
  const cDesc = findCol(headers, COLS.desc)
  const cRef = findCol(headers, COLS.ref)
  const cCredit = findCol(headers, COLS.credit)
  const cDebit = findCol(headers, COLS.debit)
  const cAmount = findCol(headers, COLS.amount)

  const lines: ParsedBankLine[] = []
  rows.forEach((row, i) => {
    const postedDate = parseBankDate(cDate ? row[cDate] : undefined)
    if (!postedDate) return // fila sin fecha válida → se ignora (encabezados/saldos)

    let amountCents = 0
    let direction: 'CREDIT' | 'DEBIT' = 'CREDIT'
    if (cCredit || cDebit) {
      const credit = parseAmountCents(cCredit ? row[cCredit] : undefined)
      const debit = parseAmountCents(cDebit ? row[cDebit] : undefined)
      if (credit > 0) {
        amountCents = credit
        direction = 'CREDIT'
      } else if (debit > 0) {
        amountCents = -debit
        direction = 'DEBIT'
      } else {
        return // fila sin monto
      }
    } else if (cAmount) {
      const signed = parseAmountCents(row[cAmount])
      if (signed === 0) return
      amountCents = signed
      direction = signed >= 0 ? 'CREDIT' : 'DEBIT'
    } else {
      return
    }

    lines.push({
      rowIndex: i,
      postedDate,
      description: (cDesc ? row[cDesc] : '')?.trim() || '',
      reference: (cRef ? row[cRef] : '')?.trim() || null,
      amountCents,
      direction,
    })
  })
  return lines
}

/**
 * Depósitos esperados = Σ netAmount de pagos electrónicos (no efectivo) COMPLETED por
 * día venue-local. Host-tz-safe: límites del rango con `fromZonedTime(string)` y la
 * agrupación por día con `formatInVenueTimezone` (nunca deja que el runtime parsee una
 * fecha pelada — ver regla de timezone).
 */
export async function loadDepositCandidates(
  venueId: string,
  fromYmd: string,
  toYmd: string,
  timezone: string,
  windowDays = 2,
): Promise<DepositCandidate[]> {
  // Noon-anchor pattern (host-tz-safe): the venue-local calendar day survives any host TZ.
  const from = venueStartOfDay(timezone, new Date(`${fromYmd}T12:00:00`))
  const to = venueEndOfDay(timezone, new Date(`${toYmd}T12:00:00`))
  // Amplía SÓLO el borde inferior por la ventana de match: el depósito llega T+1/T+2 DESPUÉS de la venta,
  // así que una línea del banco cerca del INICIO del estado corresponde a una venta de hasta `windowDays`
  // días ANTES del periodo. NO ampliamos el borde superior: una venta posterior al periodo liquidaría
  // fuera de él, y meterla sólo crearía falsos candidatos que cuadran con líneas del final del estado.
  from.setUTCDate(from.getUTCDate() - windowDays)

  const payments = await prisma.payment.findMany({
    where: {
      venueId,
      status: TransactionStatus.COMPLETED,
      // Ni efectivo ni crypto se depositan electrónicamente al banco → no son depósitos esperados.
      method: { notIn: [PaymentMethod.CASH, PaymentMethod.CRYPTOCURRENCY] },
      createdAt: { gte: from, lte: to },
      order: { status: { not: OrderStatus.CANCELLED } },
      // hz:fa9494ad:D14: «Pagado en línea» tampoco llega al banco el día de la llegada: el cliente lo pagó en línea al reservar.
      AND: [WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT],
    },
    select: {
      id: true,
      amount: true,
      feeAmount: true,
      netAmount: true,
      processorData: true,
      tenderType: { select: { systemKind: true } },
      createdAt: true,
      type: true,
      method: true,
      fundsFlow: true,
    },
  })

  // D24: los que todavía esperan su comisión (su neto es provisional). Sólo pueden estar entre los que cuentan para el día.
  const comisiones = await comisionesPorCalcular(venueId, payments)
  const byDay = new Map<string, { cents: number; count: number; pendientes: number; sinCalcular: number }>()
  for (const p of payments) {
    // TEST = no es dinero real; ADJUSTMENT = no es un depósito (semántica ambigua → revisión manual).
    // Conservamos null (legacy = venta real), REGULAR, FAST y REFUND (neto de devoluciones).
    if (p.type === PaymentType.TEST || p.type === PaymentType.ADJUSTMENT) continue
    // Sólo un reembolso que el negocio mandó por TRANSFERENCIA sale de su propia cuenta de banco: es un DÉBITO, no se
    // netea contra los depósitos esperados (null = legacy). Los de tarjeta, terminal externa, vales y reparto los
    // netea quien liquidó la venta (el procesador o la plataforma lo descuenta de su depósito; `applyDeliveryRefund.service.ts:111`).
    if (p.type === PaymentType.REFUND && p.method === PaymentMethod.BANK_TRANSFER && p.fundsFlow !== PaymentFundsFlow.AVOQADO_PROCESSED)
      continue
    const ymd = formatInVenueTimezone(p.createdAt, timezone, 'yyyy-MM-dd')
    const e = byDay.get(ymd) ?? { cents: 0, count: 0, pendientes: 0, sinCalcular: 0 }
    e.cents += toCents(p.netAmount)
    e.count += 1
    const comision = comisiones.get(p.id)
    if (comision) e.pendientes += 1
    if (comision === 'SIN_CALCULAR') e.sinCalcular += 1
    byDay.set(ymd, e)
  }

  return [...byDay.entries()].map(([ymd, e]) => ({
    key: ymd,
    date: localNoon(ymd),
    netCents: e.cents,
    paymentCount: e.count,
    ...(e.pendientes > 0 ? { pendientesDeCosto: e.pendientes, costoSinCalcular: e.sinCalcular } : {}),
  }))
}

/**
 * EL MOAT — puro, determinista, testeable sin DB ni LLM.
 * Concilia líneas de DEPÓSITO (CREDIT) del banco contra los depósitos esperados.
 * - MATCHED: monto dentro de tolerancia (slice 1 = exacto) Y dentro de ventana de fechas
 *   (el banco postea T+1/T+2). Un candidato se consume una sola vez.
 * - DUPLICATE: misma (monto, día, referencia) aparece dos veces (doble-post o re-subida).
 * - UNMATCHED: depósito sin candidato (efectivo depositado a mano, ingreso externo, o un
 *   depósito que no registramos) → señal real para revisar. Las líneas DEBIT quedan fuera.
 */
export function matchLines(
  lines: ParsedBankLine[],
  candidates: DepositCandidate[],
  opts?: { amountTolCents?: number; dateWindowDays?: number },
): MatchResult[] {
  const amountTol = opts?.amountTolCents ?? 0
  const dateWindow = opts?.dateWindowDays ?? VENTANA_DE_DIAS
  // D24: un día con la comisión por calcular no se compara (su neto es provisional); sólo vuelve «por decidir» lo que no cuadró cerca.
  const pendientes = candidates.filter(c => (c.pendientesDeCosto ?? 0) > 0)
  const comparables = candidates.filter(c => !((c.pendientesDeCosto ?? 0) > 0))
  const used = new Set<string>()
  const seen = new Set<string>()
  const results: MatchResult[] = []

  for (const line of lines) {
    if (line.direction !== 'CREDIT') {
      results.push({ rowIndex: line.rowIndex, matchStatus: 'UNMATCHED', matchScore: 0, matchedKey: null })
      continue
    }
    const dupKey = `${line.amountCents}|${formatDay(line.postedDate)}|${line.reference ?? ''}`
    if (seen.has(dupKey)) {
      results.push({ rowIndex: line.rowIndex, matchStatus: 'DUPLICATE', matchScore: 1, matchedKey: null })
      continue
    }
    seen.add(dupKey)

    const cands = comparables
      .filter(
        c => !used.has(c.key) && Math.abs(c.netCents - line.amountCents) <= amountTol && daysBetween(c.date, line.postedDate) <= dateWindow,
      )
      .sort(
        (a, b) =>
          Math.abs(a.netCents - line.amountCents) - Math.abs(b.netCents - line.amountCents) ||
          daysBetween(a.date, line.postedDate) - daysBetween(b.date, line.postedDate),
      )

    const best = cands[0]
    // D24 (pasada exhaustiva #2): un día que espera su comisión dentro de la ventana podría ser el dueño de este abono si está igual
    // de cerca o más que el día elegido (a igual importe gana el más cercano), o si el elegido no cuadra exacto (el neto final del
    // pendiente podría hacerlo). Entonces no se le asigna al vecino: queda «por decidir» y no consume ningún día.
    const pendienteCompite = pendientes.some(c => {
      const dias = daysBetween(c.date, line.postedDate)
      if (dias > dateWindow) return false
      return !best || best.netCents !== line.amountCents || dias <= daysBetween(best.date, line.postedDate)
    })
    if (best && !pendienteCompite) {
      used.add(best.key)
      const score = best.netCents === line.amountCents ? 1 : 0.9
      results.push({ rowIndex: line.rowIndex, matchStatus: 'MATCHED', matchScore: score, matchedKey: best.key })
    } else {
      results.push({
        rowIndex: line.rowIndex,
        matchStatus: 'UNMATCHED',
        matchScore: 0,
        matchedKey: null,
        ...(pendienteCompite ? { porDecidir: true as const } : {}),
      })
    }
  }
  return results
}

// ============================================================================
// Orquestación (persiste: DB + Firebase Storage + ActivityLog). Gateada por el
// Feature PRO `BANK_RECONCILIATION` y el permiso accounting:read/reconcile en la ruta.
// ============================================================================

export const BANK_RECONCILIATION_FEATURE = 'BANK_RECONCILIATION'

export interface UploadedFile {
  buffer: Buffer
  originalname: string
  mimetype: string
}

/** Sube + parsea + concilia + persiste un estado de cuenta. Devuelve el resumen. */
export async function processBankStatement(
  venueId: string,
  staffId: string,
  file: UploadedFile,
): Promise<{
  statementId: string
  lineCount: number
  matchedCount: number
  /** D24: pagos del periodo con la comisión por calcular (sus días no se compararon). */
  pendientesDeCosto: number
  /** D24: de esos, los que tienen el cálculo de la comisión agotado: revisar. */
  costoSinCalcular: number
  /** D24: líneas que quedaron «por decidir»; se deciden solas al abrir el estado de cuenta cuando la comisión ya esté. */
  lineasPorDecidir: number
}> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true, timezone: true } })
  if (!venue) throw new NotFoundError(`Venue ${venueId} no encontrado`)
  const tz = venue.timezone || 'America/Mexico_City'

  const lines = parseBankCsv(file.buffer.toString('utf8'))
  if (lines.length === 0) {
    throw new BadRequestError(
      'No se detectaron movimientos. Sube un estado de cuenta CSV con columnas de fecha y monto (cargo/abono o importe).',
    )
  }

  const allDates = lines.map(l => l.postedDate).sort((a, b) => a.getTime() - b.getTime())
  const periodStart = allDates[0]
  const periodEnd = allDates[allDates.length - 1]

  const candidates = await loadDepositCandidates(venueId, formatDay(periodStart), formatDay(periodEnd), tz)
  const results = matchLines(lines, candidates)
  const resultByRow = new Map(results.map(r => [r.rowIndex, r]))
  const matchedCount = results.filter(r => r.matchStatus === 'MATCHED').length
  const pendientesDeCosto = candidates.reduce((n, c) => n + (c.pendientesDeCosto ?? 0), 0)
  const costoSinCalcular = candidates.reduce((n, c) => n + (c.costoSinCalcular ?? 0), 0)
  const lineasPorDecidir = results.filter(r => r.porDecidir).length

  const safeSlug = venue.slug || venueId
  const storagePath = buildStoragePath(`venues/${safeSlug}/bank-statements/${formatDay(periodEnd)}-${Date.now()}.csv`)
  const fileUrl = await uploadFileToStorage(file.buffer, storagePath, 'text/csv')

  const statement = await prisma.bankStatement.create({
    data: {
      venueId,
      fileName: file.originalname,
      fileUrl,
      storagePath,
      source: 'CSV',
      status: 'PARSED',
      periodStart,
      periodEnd,
      lineCount: lines.length,
      matchedCount,
      uploadedById: staffId,
      lines: {
        create: lines.map(l => {
          const r = resultByRow.get(l.rowIndex)
          return {
            venueId,
            rowIndex: l.rowIndex,
            postedDate: l.postedDate,
            description: l.description,
            reference: l.reference,
            amountCents: l.amountCents,
            direction: l.direction,
            matchStatus: r?.matchStatus ?? 'UNMATCHED',
            // D24: «por decidir» se guarda sin calificación (LINEA_POR_DECIDIR).
            matchScore: r?.porDecidir ? null : (r?.matchScore ?? null),
            matchedKey: r?.matchedKey ?? null,
          }
        }),
      },
    },
  })

  await prisma.activityLog.create({
    data: {
      action: 'RECON_STATEMENT_UPLOADED',
      entity: 'BankStatement',
      entityId: statement.id,
      staffId,
      venueId,
      data: { fileName: file.originalname, lineCount: lines.length, matchedCount, pendientesDeCosto, costoSinCalcular, lineasPorDecidir },
    },
  })

  return { statementId: statement.id, lineCount: lines.length, matchedCount, pendientesDeCosto, costoSinCalcular, lineasPorDecidir }
}

/** Lista los estados de cuenta del venue (más reciente primero). */
export async function listStatements(venueId: string) {
  return prisma.bankStatement.findMany({
    where: { venueId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      fileName: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      lineCount: true,
      matchedCount: true,
      createdAt: true,
      // D24: líneas que esperan la comisión de su día para decidirse.
      _count: { select: { lines: { where: LINEA_POR_DECIDIR } } },
    },
  })
}

/**
 * Detalle de un estado de cuenta + sus líneas. Aislado por tenant. D24: si la subida dejó líneas «por decidir» (un día de su
 * ventana tenía la comisión por calcular), aquí se deciden con los números de hoy:
 *  · quien puede conciliar (`puedeGuardar`: `accounting:reconcile` y fuera del modo de soporte de sólo lectura) las GUARDA, bajo el
 *    candado de la fila del estado y con su `ActivityLog`;
 *  · quien sólo puede ver las ve decididas AL VUELO, sin escribir nada (decisión de FLAUTAS_C, 21-nov, opción C).
 * Cada línea dice si sigue esperando (`costoPendiente`) y, mientras alguna espere, el estado dice cuántos pagos la detienen
 * (`pendientesDeCosto`) y cuántos tienen el cálculo de la comisión detenido (`costoSinCalcular`: revisar).
 */
export async function getStatementDetail(
  venueId: string,
  statementId: string,
  opts: { abiertoPor?: string | null; puedeGuardar?: boolean } = {},
) {
  const leer = () =>
    prisma.bankStatement.findFirst({
      where: { id: statementId, venueId },
      include: { lines: { orderBy: { rowIndex: 'asc' } } },
    })
  let statement = await leer()
  if (!statement) throw new NotFoundError('Estado de cuenta no encontrado')
  let diasPendientes: DepositCandidate[] = []
  let alVuelo = new Map<number, MatchResult>()
  if (statement.lines.some(esPorDecidir)) {
    try {
      const candidatos = await candidatosDelEstado(venueId, statement)
      diasPendientes = candidatos.filter(c => (c.pendientesDeCosto ?? 0) > 0)
      if (opts.puedeGuardar) await guardarLineasPorDecidir(venueId, statement, candidatos, opts.abiertoPor ?? null)
      else alVuelo = decidirPorDecidir(statement.lines, candidatos)
    } catch (error) {
      // Abrir el estado de cuenta nunca falla por esto: se enseña lo guardado y la siguiente apertura lo intenta otra vez.
      logger.warn('[conciliación] No se pudieron decidir las líneas que esperaban su comisión; se muestra lo guardado', {
        venueId,
        statementId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (opts.puedeGuardar) {
      // Codex r1 #3: SIEMPRE se relee (también si otra apertura simultánea las decidió primero).
      statement = await leer()
      if (!statement) throw new NotFoundError('Estado de cuenta no encontrado')
    }
  }
  const lines = statement.lines.map(l => {
    const r = alVuelo.get(l.rowIndex)
    const vista = r ? { ...l, matchStatus: r.matchStatus, matchScore: new Prisma.Decimal(r.matchScore), matchedKey: r.matchedKey } : l
    return { ...vista, costoPendiente: esPorDecidir(vista) }
  })
  const conciliadasAlVuelo = [...alVuelo.values()].filter(r => r.matchStatus === 'MATCHED').length
  // Codex r2 #6: sólo cuentan los días que de verdad detienen a una línea que sigue esperando (los de su ventana), no todo el periodo.
  const esperando = lines.filter(l => l.costoPendiente)
  const detienen = diasPendientes.filter(c => esperando.some(l => daysBetween(c.date, l.postedDate) <= VENTANA_DE_DIAS))
  const espera =
    detienen.length > 0
      ? {
          pendientesDeCosto: detienen.reduce((n, c) => n + (c.pendientesDeCosto ?? 0), 0),
          costoSinCalcular: detienen.reduce((n, c) => n + (c.costoSinCalcular ?? 0), 0),
        }
      : {}
  return { ...statement, matchedCount: statement.matchedCount + conciliadasAlVuelo, lines, ...espera }
}

/** D24: los depósitos esperados de HOY para el periodo del estado (el mismo cálculo que al subirlo). */
async function candidatosDelEstado(
  venueId: string,
  statement: { periodStart: Date | null; periodEnd: Date | null },
): Promise<DepositCandidate[]> {
  if (!statement.periodStart || !statement.periodEnd) return []
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return loadDepositCandidates(
    venueId,
    formatDay(statement.periodStart),
    formatDay(statement.periodEnd),
    venue?.timezone || 'America/Mexico_City',
  )
}

/**
 * D24: la decisión de las líneas «por decidir» de un estado contra los depósitos de hoy, sin los días que otra línea del estado ya
 * concilió. Pura. Devuelve sólo las que YA se pueden decidir (las que siguen dependiendo de un día pendiente no salen).
 */
function decidirPorDecidir(
  lineas: Array<ParsedBankLine & { matchStatus: string; matchScore: unknown; matchedKey: string | null }>,
  candidatos: DepositCandidate[],
): Map<number, MatchResult> {
  const porDecidir = lineas.filter(esPorDecidir)
  if (porDecidir.length === 0) return new Map()
  const usados = new Set(lineas.filter(l => l.matchStatus === 'MATCHED' || l.matchStatus === 'CONFIRMED').map(l => l.matchedKey))
  const resultados = matchLines(
    porDecidir,
    candidatos.filter(c => !usados.has(c.key)),
  )
  return new Map(resultados.filter(r => !r.porDecidir).map(r => [r.rowIndex, r]))
}

/**
 * D24: «la siguiente corrida» de la conciliación, guardada. Sólo la corre quien puede conciliar. Es el MISMO cálculo automático de la
 * subida (una sugerencia: confirmarla es otro paso). Bajo el candado de la fila del estado y releyendo sus líneas: dos aperturas a la
 * vez no deciden dos veces.
 */
async function guardarLineasPorDecidir(
  venueId: string,
  statement: { id: string; lineCount: number },
  candidatos: DepositCandidate[],
  abiertoPor: string | null,
): Promise<void> {
  await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "BankStatement" WHERE id = ${statement.id} AND "venueId" = ${venueId} FOR UPDATE`
      const lineas = await tx.bankStatementLine.findMany({
        where: { bankStatementId: statement.id, venueId },
        orderBy: { rowIndex: 'asc' },
        take: statement.lineCount, // las líneas de UN estado de cuenta: tantas como se subieron
      })
      const decididas = decidirPorDecidir(lineas, candidatos)
      if (decididas.size === 0) return
      const idDe = new Map(lineas.map(l => [l.rowIndex, l.id]))
      let conciliadas = 0
      for (const r of decididas.values()) {
        await tx.bankStatementLine.update({
          where: { id: idDe.get(r.rowIndex)! },
          data: { matchStatus: r.matchStatus, matchScore: r.matchScore, matchedKey: r.matchedKey },
        })
        if (r.matchStatus === 'MATCHED') conciliadas++
      }
      if (conciliadas > 0)
        await tx.bankStatement.update({ where: { id: statement.id }, data: { matchedCount: { increment: conciliadas } } })
      await tx.activityLog.create({
        data: {
          action: 'RECON_PENDING_LINES_DECIDED',
          entity: 'BankStatement',
          entityId: statement.id,
          staffId: abiertoPor,
          venueId,
          data: { decididas: decididas.size, conciliadas, automatico: true },
        },
      })
    },
    { timeout: 15_000 },
  )
}

/** Confirma (acepta) la conciliación de líneas específicas. */
export async function confirmMatches(
  venueId: string,
  staffId: string,
  statementId: string,
  lineIds: string[],
): Promise<{ confirmed: number }> {
  const statement = await prisma.bankStatement.findFirst({ where: { id: statementId, venueId }, select: { id: true } })
  if (!statement) throw new NotFoundError('Estado de cuenta no encontrado')

  // SÓLO se confirman líneas MATCHED (auto-conciliadas). UNMATCHED / DUPLICATE / DEBIT no son
  // conciliables: confirmarlas afirmaría una conciliación que no existe (registro falso en la bitácora).
  const result = await prisma.bankStatementLine.updateMany({
    where: { id: { in: lineIds }, venueId, bankStatementId: statementId, matchStatus: 'MATCHED' },
    data: { matchStatus: 'CONFIRMED', confirmedById: staffId, confirmedAt: new Date() },
  })

  await prisma.activityLog.create({
    data: {
      action: 'RECON_MATCH_CONFIRMED',
      entity: 'BankStatement',
      entityId: statementId,
      staffId,
      venueId,
      data: { lineIds, confirmed: result.count },
    },
  })

  return { confirmed: result.count }
}

const formatDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
