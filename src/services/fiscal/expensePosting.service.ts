import { JournalEntrySource, JournalEntryType, type Expense, type Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'

import { BadRequestError, ConflictError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { MOVEMENT_TYPES } from './accountMapping.catalog'
import { getMappings } from './accountMapping.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'
import { costoSinIvaCents, efectivoNoDeducible, isCashForma } from './expense.service'
import { fechaFiscal } from './fechaFiscal'
import { escribirPoliza, postJournalEntry, type PostEntryInput } from './journalEntry.service'

/**
 * Motor de pólizas de GASTOS (CFDIs recibidos) — Capa B, lado de entradas.
 *
 * Espejo de autoPosting (ventas). Dicta el asiento de partida doble de cada gasto a partir de su
 * desglose fiscal y de los mapeos del contribuyente (AccountMapping). Cash-basis: el IVA se
 * acredita cuando se PAGA (118.01 si pagado, 119.01 pendiente si a crédito). El cuadre se logra
 * POR CONSTRUCCIÓN: la cuenta que paga / Proveedores recibe el total y cualquier residuo de
 * redondeo (≤1¢) va a 703 — postJournalEntry rechaza si Σdebe≠Σhaber. Gated PREMIUM (CFDI).
 */

const DEFAULT_TZ = 'America/Mexico_City'
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** Subconjunto de Expense que el plan necesita (todo lo demás es metadata). */
type ExpenseForPlan = Pick<
  Expense,
  | 'comprobanteTipo'
  | 'subtotalCents'
  | 'descuentoCents'
  | 'ivaCents'
  | 'iepsCents'
  | 'isrRetenidoCents'
  | 'ivaRetenidoCents'
  | 'impuestosLocalesCents'
  | 'retencionesLocalesCents'
  | 'totalCents'
  | 'deducible'
  | 'ivaAcreditable'
  | 'paymentStatus'
  | 'formaPago'
  | 'categoria'
  | 'ledgerAccountId'
>

interface PlanLine {
  movement: string
  debitCents: number
  creditCents: number
}

interface ExpensePlan {
  lines: PlanLine[]
  /** Movimientos (códigos) que la póliza referencia — para el chequeo de mapeos faltantes. */
  movements: string[]
  /** El comprobante no es balanceable con ≤1¢ de redondeo (anomalía estructural). */
  unbalanceable: boolean
  /** No-null ⇒ NO postear este comprobante (caso aún no soportado en v1); el texto explica por qué. */
  skipReason: string | null
}

/** Cuenta del gasto según la categoría (reasignable vía AccountMapping; las cuentas ya existen). */
function expenseMovementFor(categoria: string): string {
  switch (categoria) {
    case 'COSTO_MERCANCIA':
      return 'COST_OF_GOODS_SOLD'
    case 'ARRENDAMIENTO':
      return 'EXPENSE_RENT'
    case 'COMBUSTIBLE':
      return 'EXPENSE_FUEL'
    default:
      // GASTO_GENERAL / HONORARIOS / SERVICIOS / OTRO → 601.84 (las retenciones de honorarios
      // se manejan en sus propias líneas 216.x sin importar la cuenta del gasto).
      return 'EXPENSE_GENERAL'
  }
}

/**
 * Dicta el asiento en ESPACIO DE MOVIMIENTOS (sin resolver cuentas todavía). El cuadre se garantiza
 * por construcción: la cuenta que paga/Proveedores toma el total y el residuo (≤1¢) va a redondeo.
 *
 * Sólo postea comprobantes de tipo INGRESO (un gasto). Las notas de crédito (EGRESO), los REP (PAGO)
 * y nómina/traslado NO son un gasto a debitar — postearlos como tal invertiría/duplicaría el IVA
 * acreditable y la DIOT, así que se SALTAN con skipReason (su asiento propio es trabajo posterior).
 * Cash-basis: PAID ⇒ IVA a 118.01 ahora; UNPAID/PARTIALLY_PAID ⇒ devengo (119.01 pendiente, contra
 * Proveedores) y el IVA se acreditará al pagar (REP, slice posterior). En v1 createExpense sólo
 * produce PAID o UNPAID; el prorrateo de parcialidades queda diferido.
 */
export function planExpenseEntry(e: ExpenseForPlan): ExpensePlan {
  const empty = { lines: [] as PlanLine[], movements: [] as string[], unbalanceable: false }
  if (e.comprobanteTipo !== 'INGRESO') {
    return { ...empty, skipReason: `Comprobante tipo ${e.comprobanteTipo} aún no soportado para póliza automática (v1 sólo INGRESO).` }
  }

  const acreditable = e.deducible && e.ivaAcreditable
  const gastoBase = costoSinIvaCents(e)
  // IVA no acreditable ⇒ se va al COSTO del gasto, NO a 118.01/119.01 (MUST-FIX).
  const gastoDebit = gastoBase + (acreditable ? 0 : e.ivaCents)
  const ivaDebit = acreditable ? e.ivaCents : 0
  const isPaid = e.paymentStatus === 'PAID'

  const expenseMovement = expenseMovementFor(e.categoria)
  const ivaMovement = isPaid ? 'IVA_INPUT' : 'IVA_INPUT_PENDING'
  const payMovement = isPaid ? (isCashForma(e.formaPago) ? 'CASH_RECEIPT' : 'BANK_RECEIPT') : 'ACCOUNTS_PAYABLE'

  const lines: PlanLine[] = []
  let debitTotal = 0

  if (gastoDebit > 0) {
    lines.push({ movement: expenseMovement, debitCents: gastoDebit, creditCents: 0 })
    debitTotal += gastoDebit
  }
  if (ivaDebit > 0) {
    lines.push({ movement: ivaMovement, debitCents: ivaDebit, creditCents: 0 })
    debitTotal += ivaDebit
  }
  if (e.ivaRetenidoCents > 0) lines.push({ movement: 'IVA_WITHHELD', debitCents: 0, creditCents: e.ivaRetenidoCents })
  if (e.isrRetenidoCents > 0) lines.push({ movement: 'ISR_WITHHELD', debitCents: 0, creditCents: e.isrRetenidoCents })
  if (e.retencionesLocalesCents > 0) lines.push({ movement: 'LOCAL_TAX_WITHHELD', debitCents: 0, creditCents: e.retencionesLocalesCents })
  if (e.totalCents > 0) lines.push({ movement: payMovement, debitCents: 0, creditCents: e.totalCents })

  // Cuadre por construcción: residuo = Σdebe − (retenciones + total). Debe ser 0 (exacto) o ≤1¢.
  const residual = debitTotal - e.ivaRetenidoCents - e.isrRetenidoCents - e.retencionesLocalesCents - e.totalCents
  if (residual !== 0) {
    if (Math.abs(residual) > 1) return { lines: [], movements: [], unbalanceable: true, skipReason: null }
    if (residual > 0) lines.push({ movement: 'ROUNDING_DIFFERENCE', debitCents: 0, creditCents: residual })
    else lines.push({ movement: 'ROUNDING_DIFFERENCE', debitCents: -residual, creditCents: 0 })
  }

  const movements = [...new Set(lines.map(l => l.movement))]
  return { lines, movements, unbalanceable: false, skipReason: null }
}

export interface GenerateExpenseResult {
  needsFiscalSetup: boolean
  /** Movimientos requeridos por algún gasto pero aún sin cuenta asignada. */
  missingMappings: string[]
  period: string | null
  /** Gastos por procesar. */
  candidates: number
  /** Pólizas que quedaron: dos por cada gasto que se pagó otro día (la compra y su pago). */
  posted: number
  alreadyPosted: number
  /** Saltados: anomalía no balanceable o mapeo faltante para ese gasto. */
  skipped: number
}

/** Cuenta de cada movimiento de ESTE gasto: si trae una cuenta explícita, esa manda para la línea del gasto. */
function cuentasDelGasto(expense: Expense, acct: (m: string) => string | undefined): (m: string) => string | undefined {
  return m => ((m === 'EXPENSE_GENERAL' || m === 'COST_OF_GOODS_SOLD') && expense.ledgerAccountId ? expense.ledgerAccountId : acct(m))
}

/** 409: otra persona pagó el gasto, lo canceló o generó su póliza después de que se leyó. No se guardó nada; se reintenta viendo lo nuevo. */
class GastoCambio extends ConflictError {
  constructor() {
    super('Alguien más acaba de cambiar este gasto. Revísalo y vuelve a intentarlo.', 'GASTO_CAMBIO')
  }
}

/**
 * Postea una póliza del gasto (y `junto`, la de su pago, si la hay) y guarda `data` en el gasto: todo o nada, y sólo si el gasto sigue como
 * se leyó. Por separado, un pago y una póliza a la vez dejaban «Pagado» con la deuda viva en Proveedores (hz:57ef22f9:D3).
 */
async function postearYGuardar(
  leido: Expense,
  venueId: string,
  poliza: PostEntryInput,
  staffId: string | null,
  data: (entryId: string) => Prisma.ExpenseUpdateManyMutationInput,
  junto?: PostEntryInput | null,
): Promise<string> {
  let creada: string | null = null
  const contribuyente = { organizationId: leido.organizationId, rfc: leido.rfc }
  const { id } = await postJournalEntry(venueId, poliza, { staffId }, contribuyente, async (tx, entryId) => {
    const registrarJunto = junto ? await escribirPoliza(tx, contribuyente, venueId, junto, { staffId }) : undefined
    await guardarSiSigueIgual(tx, leido, data(entryId))
    creada = entryId
    return registrarJunto
  })
  // Ya existía: o la acaba de escribir otra persona (el gasto ya no está como se leyó ⇒ 409) o el gasto se quedó sin marcar.
  if (id !== creada) {
    if (junto) await postearYGuardar(leido, venueId, junto, staffId, () => data(id))
    else await guardarSiSigueIgual(prisma, leido, data(id))
  }
  return id
}

async function guardarSiSigueIgual(
  tx: Prisma.TransactionClient,
  leido: Expense,
  data: Prisma.ExpenseUpdateManyMutationInput,
): Promise<void> {
  const { count } = await tx.expense.updateMany({
    where: { id: leido.id, status: leido.status, posted: leido.posted, paymentStatus: leido.paymentStatus },
    data,
  })
  if (count === 0) throw new GastoCambio()
}

interface PostedOutcome {
  status: 'posted' | 'alreadyPosted' | 'skipped'
  /** Cuántas pólizas salieron (con `posted`). */
  polizas?: number
  missing?: string[]
  journalEntryId?: string
}

/** Unos gastos se quedaron sin póliza: dice el motivo de cada uno (el primero que lo detuvo) y que los demás sí salieron. */
function quedaronSinPoliza(cuantos: number, motivos: string[], sinCuenta: string[], generadas: number): BadRequestError {
  const cuentas = sinCuenta.map(m => MOVEMENT_TYPES.find(t => t.movementType === m)?.label ?? m).join(', ')
  return new BadRequestError(
    [
      cuantos === 1 ? '1 gasto se quedó sin póliza.' : `${cuantos} gastos se quedaron sin póliza.`,
      ...motivos,
      cuentas && `Falta asignar la cuenta de: ${cuentas}.`,
      'Corrígelo y vuelve a generarlas.',
      generadas > 0 && `Las demás sí se generaron (${generadas}).`,
    ]
      .filter(Boolean)
      .join(' '),
  )
}

const dia = (fecha: Date, tz: string) => formatInTimeZone(fecha, tz, 'yyyy-MM-dd')

/** Póliza de un gasto: `Gasto` (la compra, `expense:<id>:v1`) o `Pago gasto` (su pago, `expense-pay:<id>:v1`). */
function polizaDelGasto(
  de: 'Gasto' | 'Pago gasto',
  expense: Expense,
  venueId: string,
  date: string,
  lines: PlanLine[],
  cuenta: (m: string) => string | undefined,
): PostEntryInput {
  const ref = expense.uuid ? expense.uuid.slice(0, 8) : (expense.folio ?? '')
  return {
    date,
    type: JournalEntryType.EGRESO,
    source: JournalEntrySource.EXPENSE,
    sourceId: expense.id,
    idempotencyKey: `${de === 'Gasto' ? 'expense' : 'expense-pay'}:${expense.id}:v1`,
    concept: `${de} · ${expense.proveedorNombre}${ref ? ` · ${ref}` : ''}`,
    venueId,
    lines: lines.map(l => ({ ledgerAccountId: cuenta(l.movement)!, debitCents: l.debitCents, creditCents: l.creditCents })),
  }
}

/**
 * Postea UN gasto (idempotente por llave) y lo marca posted + journalEntryId. Si se pagó otro día que el de la factura son dos pólizas,
 * las mismas que si se hubieran generado antes de pagarlo: la compra con la fecha de la factura y el pago con la suya. Con una sola, el
 * dinero salía y el IVA se acreditaba en el mes de la factura (hz:5c5a6715:D3).
 */
async function postOneExpense(
  venueId: string,
  expense: Expense,
  acct: (m: string) => string | undefined,
  tz: string,
  actorStaffId: string | null,
): Promise<PostedOutcome> {
  if (expense.posted) return { status: 'alreadyPosted' }

  const diaFactura = dia(expense.fechaEmision, tz)
  const diaPago = expense.paymentStatus === 'PAID' && expense.fechaPago ? dia(expense.fechaPago, tz) : diaFactura
  // El gasto pagado ya trae decidido si se deduce: su IVA no se vuelve a juzgar al pagar (`false`).
  const pago = diaPago === diaFactura ? null : planExpensePayment(expense, false)
  const plan = planExpenseEntry(pago ? { ...expense, paymentStatus: 'UNPAID' } : expense)
  if (plan.skipReason || plan.unbalanceable) return { status: 'skipped' }

  const cuenta = cuentasDelGasto(expense, acct)
  const missing = [...new Set([...plan.movements, ...(pago?.movements ?? [])])].filter(m => !cuenta(m))
  if (missing.length > 0) return { status: 'skipped', missing }

  try {
    const compra = polizaDelGasto('Gasto', expense, venueId, diaFactura, plan.lines, cuenta)
    // Las dos o ninguna: con sólo la compra guardada, lo que cambiara antes de repetirlo (una cuenta, el RFC, un mes cerrado) dejaba la
    // deuda abierta para siempre.
    const pagado = pago && polizaDelGasto('Pago gasto', expense, venueId, diaPago, pago.lines, cuenta)
    const marcar = (entryId: string) => ({ posted: true, journalEntryId: entryId })
    const journalEntryId = await postearYGuardar(expense, venueId, compra, actorStaffId, marcar, pagado)
    return { status: 'posted', polizas: pago ? 2 : 1, journalEntryId }
  } catch (e) {
    if (!(e instanceof GastoCambio)) throw e
    // Lo pagaron, cancelaron o le hicieron su póliza a media generación: se toma como quedó. Termina porque un gasto sólo avanza
    // (pendiente → pagado, sin póliza → con póliza). Los demás gastos no se detienen.
    const comoQuedo = await prisma.expense.findFirst({ where: { id: expense.id, status: 'REGISTERED' } })
    return comoQuedo ? postOneExpense(venueId, comoQuedo, acct, tz, actorStaffId) : { status: 'skipped' }
  }
}

/**
 * Genera las pólizas de gastos del periodo (o de todos los gastos sin postear). No bloquea por un
 * mapeo faltante de UN gasto: lo salta y reporta el movimiento faltante; sigue con los demás.
 */
export async function generateExpensePoliciesForVenue(
  venueId: string,
  opts: { period?: string; actorStaffId?: string | null } = {},
): Promise<GenerateExpenseResult> {
  const period = opts.period ?? null
  const base: GenerateExpenseResult = {
    needsFiscalSetup: false,
    missingMappings: [],
    period,
    candidates: 0,
    posted: 0,
    alreadyPosted: 0,
    skipped: 0,
  }

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { ...base, needsFiscalSetup: true }

  const mapResult = await getMappings(venueId)
  const accountByMovement = new Map<string, string>()
  for (const m of mapResult.mappings) if (m.account) accountByMovement.set(m.movementType, m.account.id)
  const acct = (m: string): string | undefined => accountByMovement.get(m)

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const tz = venue?.timezone || DEFAULT_TZ

  let fechaEmision: { gte: Date; lt: Date } | undefined
  if (period) {
    if (!PERIOD_RE.test(period)) throw new Error('Periodo inválido')
    const start = new Date(`${period}-01T00:00:00.000Z`)
    const end = new Date(start)
    end.setUTCMonth(end.getUTCMonth() + 1)
    fechaEmision = { gte: start, lt: end }
  }

  const expenses = await prisma.expense.findMany({
    // Sólo comprobantes de tipo INGRESO (un gasto) son candidatos. EGRESO (nota de crédito), PAGO
    // (REP) y nómina/traslado tienen otro asiento (o ninguno) y no deben postearse como gasto.
    where: {
      organizationId: scope.organizationId,
      rfc: scope.rfc,
      status: 'REGISTERED',
      posted: false,
      comprobanteTipo: 'INGRESO',
      ...(fechaEmision ? { fechaEmision } : {}),
    },
    orderBy: { fechaEmision: 'asc' },
  })
  base.candidates = expenses.length

  const missingSet = new Set<string>()
  const motivos = new Set<string>()
  for (const e of expenses) {
    let outcome: PostedOutcome
    try {
      outcome = await postOneExpense(venueId, e, acct, tz, opts.actorStaffId ?? null)
    } catch (err) {
      // Lo que no deja salir a ESTE gasto (un mes cerrado, una cuenta inactiva) no detiene los de los demás.
      if (!(err instanceof BadRequestError)) throw err
      motivos.add(err.message)
      base.skipped++
      continue
    }
    if (outcome.status === 'posted') base.posted += outcome.polizas ?? 1
    else if (outcome.status === 'alreadyPosted') base.alreadyPosted++
    else {
      base.skipped++
      outcome.missing?.forEach(m => missingSet.add(m))
    }
  }
  base.missingMappings = [...missingSet]
  if (motivos.size > 0) throw quedaronSinPoliza(base.skipped, [...motivos], base.missingMappings, base.posted)
  return base
}

/** Postea un único gasto por id (usado tras captura / desde el MCP). */
export async function postExpensePolicy(
  venueId: string,
  expenseId: string,
  actor: { staffId?: string | null },
): Promise<GenerateExpenseResult> {
  const base: GenerateExpenseResult = {
    needsFiscalSetup: false,
    missingMappings: [],
    period: null,
    candidates: 0,
    posted: 0,
    alreadyPosted: 0,
    skipped: 0,
  }

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { ...base, needsFiscalSetup: true }

  const expense = await prisma.expense.findFirst({
    where: { id: expenseId, organizationId: scope.organizationId, rfc: scope.rfc, status: 'REGISTERED' },
  })
  if (!expense) return base // no existe / cancelado / otro contribuyente
  base.candidates = 1

  const mapResult = await getMappings(venueId)
  const accountByMovement = new Map<string, string>()
  for (const m of mapResult.mappings) if (m.account) accountByMovement.set(m.movementType, m.account.id)
  const acct = (m: string): string | undefined => accountByMovement.get(m)

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const tz = venue?.timezone || DEFAULT_TZ

  const outcome = await postOneExpense(venueId, expense, acct, tz, actor.staffId ?? null)
  if (outcome.status === 'posted') base.posted += outcome.polizas ?? 1
  else if (outcome.status === 'alreadyPosted') base.alreadyPosted++
  else {
    base.skipped++
    base.missingMappings = outcome.missing ?? []
  }
  return base
}

/**
 * Líneas de la póliza de PAGO de un gasto PPD ya devengado: 201.01→banco/caja, 119.01→118.01. `e` trae ya la forma con que se paga: si
 * con ella deja de ser deducible (`efectivoNoDeducible`), el IVA pendiente se va al COSTO, igual que en el alta de un no deducible.
 */
export function planExpensePayment(
  e: ExpenseForPlan,
  dejaDeDeducirse = efectivoNoDeducible(e),
): { lines: PlanLine[]; movements: string[] } {
  const acreditable = e.deducible && e.ivaAcreditable
  const payMovement = isCashForma(e.formaPago) ? 'CASH_RECEIPT' : 'BANK_RECEIPT'
  const lines: PlanLine[] = []
  // Pagamos a Proveedores el total (ya neto de retenciones, que se enteraron en el devengo).
  lines.push({ movement: 'ACCOUNTS_PAYABLE', debitCents: e.totalCents, creditCents: 0 })
  lines.push({ movement: payMovement, debitCents: 0, creditCents: e.totalCents })
  if (acreditable && e.ivaCents > 0) {
    // El IVA pasa de pendiente (119.01) a acreditable (118.01), o al gasto si ya no se puede acreditar.
    lines.push({ movement: dejaDeDeducirse ? expenseMovementFor(e.categoria) : 'IVA_INPUT', debitCents: e.ivaCents, creditCents: 0 })
    lines.push({ movement: 'IVA_INPUT_PENDING', debitCents: 0, creditCents: e.ivaCents })
  }
  return { lines, movements: [...new Set(lines.map(l => l.movement))] }
}

export interface MarkPaidResult {
  needsFiscalSetup: boolean
  notFound: boolean
  alreadyPaid: boolean
  marked: boolean
  /** Se posteó la póliza de pago (sólo si el gasto ya estaba devengado/posteado). */
  paymentPosted: boolean
  missingMappings: string[]
  /** Cómo quedó tras el pago (sólo si se marcó): en efectivo de más de $2,000, o combustible, deja de ser deducible. */
  deducible?: boolean
  ivaAcreditable?: boolean
}

/**
 * Marca un gasto como PAGADO (cash-basis): registra fechaPago/paidPeriod/paidCents y, si el gasto ya
 * estaba posteado en DEVENGO (caso PPD), postea la póliza de PAGO (201.01→banco, 119.01→118.01). Si
 * aún no se había posteado, sólo flipa el estado y la próxima generación postea la compra y su pago (`postOneExpense`).
 * Idempotente por `expense-pay:<id>:v1`. Si alguien más lo cambió mientras tanto, 409 `GASTO_CAMBIO` y no guarda nada.
 */
export async function markExpensePaid(
  venueId: string,
  expenseId: string,
  opts: { fechaPago: string; formaPago?: string | null },
  actor: { staffId?: string | null },
): Promise<MarkPaidResult> {
  const base: MarkPaidResult = {
    needsFiscalSetup: false,
    notFound: false,
    alreadyPaid: false,
    marked: false,
    paymentPosted: false,
    missingMappings: [],
  }
  const fechaPago = fechaFiscal(opts.fechaPago, 'La fecha de pago')

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { ...base, needsFiscalSetup: true }

  const expense = await prisma.expense.findFirst({
    where: { id: expenseId, organizationId: scope.organizationId, rfc: scope.rfc, status: 'REGISTERED' },
  })
  if (!expense) return { ...base, notFound: true }
  if (expense.paymentStatus === 'PAID') return { ...base, alreadyPaid: true }

  const paidPeriod = opts.fechaPago.slice(0, 7)
  // Sólo lo que dice quien paga: la del gasto era una previsión, o el 99 de una factura a crédito.
  const formaPago = opts.formaPago ?? null
  const yaNoDeducible = efectivoNoDeducible({ ...expense, formaPago })
  const pagado = {
    paymentStatus: 'PAID',
    fechaPago,
    paidPeriod,
    paidCents: expense.totalCents,
    formaPago,
    deducible: expense.deducible && !yaNoDeducible,
    ivaAcreditable: expense.ivaAcreditable && !yaNoDeducible,
  } satisfies Prisma.ExpenseUpdateManyMutationInput

  // Si el gasto YA estaba devengado (PPD), su póliza de PAGO y el «pagado» se guardan juntos (`postearYGuardar`): no hay otro
  // camino que postee `expense-pay:<id>`, y un «pagado» sin ella dejaría Proveedores e IVA pendiente abiertos para siempre.
  if (expense.posted) {
    const mapResult = await getMappings(venueId)
    const accountByMovement = new Map<string, string>()
    for (const m of mapResult.mappings) if (m.account) accountByMovement.set(m.movementType, m.account.id)
    const acct = (m: string): string | undefined => accountByMovement.get(m)

    const cuenta = cuentasDelGasto(expense, acct)

    const { lines, movements } = planExpensePayment({ ...expense, formaPago })
    const missing = movements.filter(m => !cuenta(m))
    if (missing.length > 0) {
      // No marcar PAID: sin la póliza de pago el gasto quedaría pagado sin asiento que lo respalde e
      // irrecuperable. Devolvemos los mapeos faltantes para configurarlos y reintentar.
      return { ...base, missingMappings: missing }
    }
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const tz = venue?.timezone || DEFAULT_TZ
    const poliza = polizaDelGasto('Pago gasto', expense, venueId, dia(pagado.fechaPago, tz), lines, cuenta)
    await postearYGuardar(expense, venueId, poliza, actor.staffId ?? null, () => pagado)
    base.paymentPosted = true
  } else {
    // Gasto aún sin devengar: no hay póliza aquí; la próxima generación postea la compra y su pago, cada uno con su fecha.
    await guardarSiSigueIgual(prisma, expense, pagado)
  }
  base.marked = true
  base.deducible = pagado.deducible
  base.ivaAcreditable = pagado.deducible && pagado.ivaAcreditable

  await logAction({
    action: 'EXPENSE_MARKED_PAID',
    entity: 'Expense',
    entityId: expense.id,
    staffId: actor.staffId ?? null,
    venueId,
    data: { proveedorRfc: expense.proveedorRfc, totalCents: expense.totalCents, paidPeriod, formaPago, paymentPosted: base.paymentPosted },
  })

  return base
}
