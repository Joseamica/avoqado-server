/**
 * «Por cobrar» — cobros recurrentes y su generador de ocurrencias (spec 2026-11-02-por-cobrar-superadmin §3.3 y §3.4).
 *
 * Un **cobro** (`PlatformCharge`) es lo que Avoqado le cobra a un cliente fuera de Stripe, cada semana, quincena o mes, o de una sola
 * vez. De él salen las **ocurrencias** (`PlatformChargeOccurrence`): un periodo por cobrar con su foto de conceptos, totales y modo de
 * factura. Editar el cobro cambia sólo lo futuro: lo vencido, lo de hoy y lo ya marcado conservan su foto. Uno de una sola vez
 * (`ONE_TIME`) tiene UNA fecha, que nace con el alta: no se genera, no se pausa y, mientras esté sin pagar y sin factura, se edita en su lugar.
 * Un alta puede salir de una factura que ya existe en «Facturas CFDI» (`invoiceId`): el servidor deriva de ella los conceptos y pone una sola vez y
 * MANUAL, y la anexa a la fecha en la misma transacción.
 *
 * - Toda escritura de un cobro y de sus ocurrencias corre en UNA transacción corta que antes toma el candado de su fila
 *   (`withChargeLock`) y ahí adentro vuelve a leer lo que va a decidir. Facturapi y el correo nunca se llaman ahí.
 * - `logAction` va siempre DESPUÉS y fuera de la transacción (nunca lanza; si la transacción se deshace no se registra nada).
 * - Fechas: días de calendario de CDMX (`'YYYY-MM-DD'`), sólo con los helpers de `schedule.ts`. Dinero: centavos enteros.
 */
import { BillingCustomerType, PlatformChargeFrequency, PlatformChargeInvoiceMode } from '@prisma/client'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { BillingTaxProfile, PlatformCfdi, PlatformCharge, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'
import { attachInvoiceInTx, conceptsFromInvoice } from './invoice-link.service'
import { lockCharge, withChargeLock } from './lock'
import { invoiceName } from './occurrences.service'
import {
  addDays,
  calendarDayToDb,
  dbToCalendarDay,
  isSamePeriodAsMarked,
  nextDueDate,
  occurrenceDatesBetween,
  todayInMexico,
} from './schedule'
import { computeChargeTotals, hasSatKeys } from './totals'
import { LINKED_LIVE, LIVE_INVOICE_STATUSES, type CalendarDay, type ChargeConcept } from './types'

/** El generador mira de hoy a hoy+7: lo que vence en la semana ya aparece en la pantalla y en el correo. */
const GENERATE_AHEAD_DAYS = 7
/** `anchorDate` entre hoy−366 y hoy+366 días, los dos extremos incluidos (spec §3.1). */
const ANCHOR_WINDOW_DAYS = 366
export const MAX_CONCEPTS = 20
/** Centavos por concepto: $9,999,999.99. */
export const MAX_CONCEPT_CENTS = 999_999_999
/** Las columnas de dinero de la ocurrencia son `Int` de Postgres: un total con IVA mayor no cabe. */
const MAX_TOTAL_CENTS = 2_147_483_647
/** Cobros activos que lee el generador por página. */
const GENERATOR_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 100

const CUSTOMER_TYPES = new Set<string>(Object.values(BillingCustomerType))
const FREQUENCIES = new Set<string>(Object.values(PlatformChargeFrequency))
const INVOICE_MODES = new Set<string>(Object.values(PlatformChargeInvoiceMode))
const IVA_MODES = new Set<string>(['WITHOUT_IVA', 'WITH_IVA'])

/**
 * Un concepto como llega: las claves del SAT pueden faltar (un cobro sin factura no las pide y el formulario las manda vacías).
 * `normalizeConcepts` las deja como texto, vacío si no vinieron, y `assertConceptKeys` las exige según el modo de factura del cobro.
 */
export type ChargeConceptInput = Omit<ChargeConcept, 'satProductKey' | 'satUnitKey'> &
  Partial<Pick<ChargeConcept, 'satProductKey' | 'satUnitKey'>>

export interface ChargeInput {
  customerType: BillingCustomerType
  organizationId?: string
  venueId?: string
  customerName: string
  billingTaxProfileId?: string
  frequency: PlatformChargeFrequency
  /** Primera fecha de cobro: día de calendario de CDMX. */
  anchorDate: CalendarDay
  concepts: ChargeConceptInput[]
  invoiceMode: PlatformChargeInvoiceMode
}

/**
 * Lo que llega al dar de alta. Con `invoiceId` (una factura de «Facturas CFDI»), `concepts`, `frequency` e `invoiceMode` no hacen falta y, si
 * vienen, se ignoran: el servidor los deriva de la factura (conceptos de ella, una sola vez, MANUAL). Sin `invoiceId` siguen siendo obligatorios.
 */
export type CreateChargeInput = Omit<ChargeInput, 'concepts' | 'frequency' | 'invoiceMode'> &
  Partial<Pick<ChargeInput, 'concepts' | 'frequency' | 'invoiceMode'>> & {
    invoiceId?: string
    clientRequestId?: string
    expectedStaffId?: string
    /**
     * «¿Te debe las fechas pasadas?» (founder, 6-nov: «A»). `false` = ya las pagó: las fechas antes de hoy no se crean y el cobro
     * empieza en la primera desde hoy (el ancla se guarda igual). Sin él, o `true`, lo pasado nace vencido como siempre. Una sola
     * vez no cambia: su única fecha es lo que se cobra.
     */
    pastDatesOwed?: boolean
  }

export interface ListChargesFilters {
  /** Sin `status` se listan todos los cobros. */
  status?: 'active' | 'paused'
  /** Búsqueda por nombre del cliente. */
  q?: string
  page?: number
  pageSize?: number
}

/** Lo que define a un cobro, ya limpio: los ids ausentes son `null` y la fecha es un día de calendario. */
interface ChargeState {
  customerType: BillingCustomerType
  organizationId: string | null
  venueId: string | null
  customerName: string
  billingTaxProfileId: string | null
  frequency: PlatformChargeFrequency
  anchorDate: CalendarDay
  concepts: ChargeConcept[]
  invoiceMode: PlatformChargeInvoiceMode
}

type Field = keyof ChargeState
const FIELDS: readonly Field[] = [
  'customerType',
  'organizationId',
  'venueId',
  'customerName',
  'billingTaxProfileId',
  'frequency',
  'anchorDate',
  'concepts',
  'invoiceMode',
]
/** Lo que cambia las fechas futuras: sus fotos (conceptos y modo) y cuándo caen. El resto no regenera nada. */
const RESCHEDULE_FIELDS: readonly Field[] = ['frequency', 'anchorDate', 'concepts', 'invoiceMode']
/** Lo que obliga a volver a revisar a quién le cobramos y con qué datos fiscales. */
const CUSTOMER_FIELDS: readonly Field[] = ['customerType', 'organizationId', 'venueId', 'billingTaxProfileId', 'invoiceMode']
/** De un cobro de una sola vez, lo que vive en SU única fecha: cuándo cae (el ancla) y su foto de conceptos y modo de factura. */
const ONE_TIME_DATE_FIELDS: readonly Field[] = ['anchorDate', 'concepts', 'invoiceMode']

// ── Errores y texto ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const invalid = (message: string, code = 'PLATFORM_CHARGE_INVALID') => new BadRequestError(message, code)
const chargeNotFound = () => new NotFoundError('Cobro no encontrado', 'PLATFORM_CHARGE_NOT_FOUND')
const oneTimeFixed = () =>
  invalid(
    'Un cobro de una sola vez no se puede volver recurrente, ni uno recurrente de una sola vez. Da de alta un cobro nuevo.',
    'PLATFORM_CHARGE_ONE_TIME_FIXED',
  )
// Anual ↔ otra periodicidad: lo último pagado de la otra taparía el primer cobro anual (o al revés), porque la regla de periodo mide
// con la periodicidad NUEVA (`isSamePeriodAsMarked`). Un cobro nuevo no arrastra lo marcado.
const yearlyFixed = () =>
  invalid(
    'Un cobro anual no se puede volver semanal, quincenal ni mensual, ni al revés. Da de alta un cobro nuevo.',
    'PLATFORM_CHARGE_YEARLY_FIXED',
  )
const oneTimeNoPause = () =>
  invalid(
    'Un cobro de una sola vez no se puede pausar ni reanudar. Si ya no se va a cobrar, omite su fecha.',
    'PLATFORM_CHARGE_ONE_TIME_NO_PAUSE',
  )

const cleanText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const cleanId = (value: unknown): string | null => cleanText(value) || null

const MONTHS_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
/** «5 nov»: el día sin cero a la izquierda y el mes abreviado, fijo (no depende del ICU del servidor). */
export const shortDayEs = (day: CalendarDay): string => `${Number(day.slice(8, 10))} ${MONTHS_ES[Number(day.slice(5, 7)) - 1]}`

// ── Validación de lo que llega ──────────────────────────────────────────────────────────────────────────────────────────────

/** ¿Es un día real del calendario `AAAA-MM-DD`? (el módulo entero habla en esos días; también lo usan los filtros de fechas de la lista) */
export function isCalendarDay(value: unknown): value is CalendarDay {
  if (typeof value !== 'string') return false
  try {
    addDays(value, 0) // lanza si no es un día real del calendario (un 30 de febrero, un instante, vacío)
    return true
  } catch {
    return false
  }
}

const pickConcept = (c: ChargeConcept): ChargeConcept => ({
  description: c.description,
  amountCents: c.amountCents,
  ivaMode: c.ivaMode,
  satProductKey: c.satProductKey,
  satUnitKey: c.satUnitKey,
})

/**
 * Valida y limpia los conceptos. Lo que se guarda en la base se calcula después con ellos: aquí no puede colarse nada raro. Las claves
 * del SAT salen como texto limpio, vacío si faltan: si hacen falta o no depende del modo de factura con el que queda el cobro, y eso
 * se comprueba después de combinar con lo guardado (`assertConceptKeys`), no aquí.
 */
function normalizeConcepts(raw: unknown): ChargeConcept[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('Agrega al menos un concepto al cobro')
  if (raw.length > MAX_CONCEPTS) throw invalid(`Un cobro puede tener hasta ${MAX_CONCEPTS} conceptos`)

  const concepts = raw.map((item): ChargeConcept => {
    if (typeof item !== 'object' || item === null) throw invalid('Un concepto no es válido')
    const c = item as Record<string, unknown>
    const description = cleanText(c.description)
    if (!description) throw invalid('Cada concepto necesita una descripción')
    const { amountCents, ivaMode } = c
    if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw invalid('El monto de cada concepto debe ser mayor a $0')
    }
    if (amountCents > MAX_CONCEPT_CENTS) throw invalid('El monto de un concepto no puede pasar de $9,999,999.99')
    if (typeof ivaMode !== 'string' || !IVA_MODES.has(ivaMode)) throw invalid('Elige si el monto de cada concepto trae IVA o no')
    const satProductKey = cleanText(c.satProductKey)
    const satUnitKey = cleanText(c.satUnitKey)
    return { description, amountCents, ivaMode: ivaMode as ChargeConcept['ivaMode'], satProductKey, satUnitKey }
  })

  if (computeChargeTotals(concepts).totalCents > MAX_TOTAL_CENTS) {
    throw invalid('El total del cobro, con IVA, no puede pasar de $21,474,836.47')
  }
  return concepts
}

/**
 * El ancla debe quedar entre hoy−366 y hoy+366 días, los dos extremos incluidos. Sólo se exige al FIJARLA (el alta, o una edición que
 * la cambia): el formulario de edición reenvía el ancla de siempre, y un cobro viejo no puede quedar sin poderse editar por eso.
 */
function assertAnchorInWindow(anchor: CalendarDay, today: CalendarDay): void {
  // 'YYYY-MM-DD' con ceros a la izquierda se ordena como el calendario: comparar los textos es comparar los días.
  if (anchor < addDays(today, -ANCHOR_WINDOW_DAYS) || anchor > addDays(today, ANCHOR_WINDOW_DAYS)) {
    throw invalid(`La fecha de inicio debe estar a menos de ${ANCHOR_WINDOW_DAYS} días de hoy`)
  }
}

/**
 * Las claves del SAT sólo se exigen si el cobro puede facturarse (AUTOMATIC o MANUAL); uno sin factura (NONE) las guarda vacías. Se
 * comprueban con el modo que QUEDA tras combinar lo que llega con lo guardado: pasar de NONE a MANUAL sin mandar conceptos, con los
 * guardados sin claves, tiene que fallar. Por eso va aparte de `normalizeConcepts` y, al editar, corre dentro del candado.
 */
function assertConceptKeys(state: Pick<ChargeState, 'invoiceMode' | 'concepts'>): void {
  if (state.invoiceMode === 'NONE') return
  if (!state.concepts.every(hasSatKeys)) {
    throw invalid('Cada concepto necesita su clave del SAT y su unidad')
  }
}

/**
 * Valida y limpia sólo lo que se mande (en un alta, todo): lo inválido se rechaza ANTES de abrir una transacción. `conceptsComeFromInvoice`: los
 * conceptos no vienen del cuerpo sino de la factura, que se lee dentro de la transacción: aquí no se piden ni se miran.
 */
function normalizeFields(input: Partial<ChargeInput>, requireAll: boolean, conceptsComeFromInvoice = false): Partial<ChargeState> {
  const out: Partial<ChargeState> = {}
  const given = (key: keyof ChargeInput): boolean => requireAll || input[key] !== undefined

  if (given('customerType')) {
    if (!CUSTOMER_TYPES.has(input.customerType as string)) {
      throw invalid('Elige si el cliente es una organización, un negocio o un cliente externo')
    }
    out.customerType = input.customerType
  }
  for (const key of ['organizationId', 'venueId', 'billingTaxProfileId'] as const) {
    if (input[key] !== undefined) out[key] = cleanId(input[key])
  }
  if (given('customerName')) {
    const name = cleanText(input.customerName)
    if (!name) throw invalid('Escribe el nombre del cliente')
    out.customerName = name
  }
  if (given('frequency')) {
    if (!FREQUENCIES.has(input.frequency as string)) {
      throw invalid('Elige la periodicidad del cobro: semanal, quincenal, mensual, anual o de una sola vez')
    }
    out.frequency = input.frequency
  }
  if (given('anchorDate')) {
    if (!isCalendarDay(input.anchorDate)) throw invalid('La fecha de inicio no es válida')
    out.anchorDate = input.anchorDate
  }
  if (given('concepts') && !conceptsComeFromInvoice) out.concepts = normalizeConcepts(input.concepts)
  if (given('invoiceMode')) {
    if (!INVOICE_MODES.has(input.invoiceMode as string)) {
      throw invalid('Elige si el cobro se factura automáticamente, con un botón o sin factura')
    }
    out.invoiceMode = input.invoiceMode
  }
  return out
}

/** A quién se le cobra: el tipo de cliente y su organización o negocio (los dos null en un cliente externo). */
export interface CustomerRef {
  customerType: BillingCustomerType
  organizationId: string | null
  venueId: string | null
}

/**
 * El perfil fiscal es de este cliente si es del mismo tipo y de la misma organización o negocio (los dos null en un cliente externo);
 * si no, 400 PLATFORM_CHARGE_TAX_PROFILE_MISMATCH. La misma regla vale al guardar el cobro y al facturar (`invoice.service.ts`):
 * facturar al RFC equivocado sólo se deshace cancelando ante el SAT.
 */
export function assertTaxProfileOfCustomer(
  profile: Pick<BillingTaxProfile, 'customerType' | 'organizationId' | 'venueId'>,
  customer: CustomerRef,
): void {
  if (!isTaxProfileOfCustomer(profile, customer)) {
    throw new BadRequestError('Ese perfil fiscal no es de este cliente', 'PLATFORM_CHARGE_TAX_PROFILE_MISMATCH')
  }
}

/** La misma regla de `assertTaxProfileOfCustomer`, sin lanzar: para elegir entre usar un perfil o dejarlo, cuando no es de este cliente no es un error. */
function isTaxProfileOfCustomer(
  profile: Pick<BillingTaxProfile, 'customerType' | 'organizationId' | 'venueId'>,
  customer: CustomerRef,
): boolean {
  return (
    profile.customerType === customer.customerType &&
    (profile.organizationId ?? null) === customer.organizationId &&
    (profile.venueId ?? null) === customer.venueId
  )
}

/**
 * A quién se le cobra y con qué datos fiscales (spec §5). Va DENTRO de la transacción y con su `tx`: leer el perfil con otra
 * conexión mientras ésta espera el candado es pedir dos conexiones a la vez por una sola operación.
 */
async function assertCustomerAndProfile(tx: Prisma.TransactionClient, state: ChargeState): Promise<void> {
  const { customerType, organizationId, venueId, billingTaxProfileId } = state
  const mismatch = () => invalid('Los datos del cliente no coinciden con su tipo')
  if (customerType === 'ORGANIZATION') {
    if (!organizationId) throw invalid('Elige la organización a la que le cobrarás')
    if (venueId) throw mismatch()
  } else if (customerType === 'VENUE') {
    if (!venueId) throw invalid('Elige el negocio al que le cobrarás')
    if (organizationId) throw mismatch()
  } else if (organizationId || venueId) {
    throw mismatch() // un cliente externo no es de ninguna organización ni negocio
  }

  if (!billingTaxProfileId) {
    if (state.invoiceMode === 'AUTOMATIC') {
      throw new BadRequestError(
        'Para facturar automáticamente captura primero los datos fiscales del cliente',
        'PLATFORM_CHARGE_NEEDS_TAX_PROFILE',
      )
    }
    return // MANUAL puede no tenerlo: se pide al facturar
  }
  const profile = await tx.billingTaxProfile.findUnique({
    where: { id: billingTaxProfileId },
    select: { customerType: true, organizationId: true, venueId: true },
  })
  if (!profile) throw invalid('El perfil fiscal no existe')
  assertTaxProfileOfCustomer(profile, state)
}

/**
 * El perfil fiscal que una factura le deja al cobro que nace de ella: el suyo, SÓLO si es de este cliente. Una factura de otra organización con
 * el mismo RFC se anexa igual (`attachInvoiceInTx` decide si es del cliente), pero su perfil no es de este cobro: queda sin perfil, y al facturar
 * se busca el del cliente. Nunca pasa por `assertTaxProfileOfCustomer`: un perfil ajeno aquí no es un error, es un perfil que no se usa.
 */
async function profileOfInvoice(
  tx: Prisma.TransactionClient,
  cfdi: Pick<PlatformCfdi, 'billingTaxProfileId'>,
  customer: CustomerRef,
): Promise<string | null> {
  if (!cfdi.billingTaxProfileId) return null
  const profile = await tx.billingTaxProfile.findUnique({
    where: { id: cfdi.billingTaxProfileId },
    select: { customerType: true, organizationId: true, venueId: true },
  })
  return profile && isTaxProfileOfCustomer(profile, customer) ? cfdi.billingTaxProfileId : null
}

// ── Estado del cobro ────────────────────────────────────────────────────────────────────────────────────────────────────────

function stateOf(row: PlatformCharge): ChargeState {
  return {
    customerType: row.customerType,
    organizationId: row.organizationId,
    venueId: row.venueId,
    customerName: row.customerName,
    billingTaxProfileId: row.billingTaxProfileId,
    frequency: row.frequency,
    anchorDate: dbToCalendarDay(row.anchorDate),
    concepts: Array.isArray(row.concepts) ? (row.concepts as unknown as ChargeConcept[]).map(pickConcept) : [],
    invoiceMode: row.invoiceMode,
  }
}

/** El cliente es una unidad (tipo + organización + negocio): si cambia cualquiera, los ids que no vengan quedan en null. */
function mergeFields(current: ChargeState, fields: Partial<ChargeState>): ChargeState {
  const next: ChargeState = { ...current, ...fields }
  if (fields.customerType !== undefined || fields.organizationId !== undefined || fields.venueId !== undefined) {
    next.organizationId = fields.organizationId ?? null
    next.venueId = fields.venueId ?? null
  }
  return next
}

/** Las columnas del cobro. Los conceptos ya van limpios y en el mismo orden de llaves, así que se comparan por su JSON. */
function dbFields(state: ChargeState) {
  return {
    customerType: state.customerType,
    organizationId: state.organizationId,
    venueId: state.venueId,
    customerName: state.customerName,
    billingTaxProfileId: state.billingTaxProfileId,
    frequency: state.frequency,
    anchorDate: calendarDayToDb(state.anchorDate),
    concepts: state.concepts as unknown as Prisma.InputJsonValue,
    invoiceMode: state.invoiceMode,
  }
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

// ── Ocurrencias ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Crea las ocurrencias del cobro con fecha en `[from, to]` (nunca antes del ancla), cada una con la foto de conceptos, totales y
 * modo de factura de ESTE momento. Idempotente: la llave única `[chargeId, dueDate]` con `skipDuplicates` respeta lo que ya existe
 * (incluido lo ya pagado u omitido), y no crea una fecha del mismo periodo que lo último marcado (`isSamePeriodAsMarked`). Devuelve
 * cuántas creó. Debe correr dentro del candado del cobro. Un cobro de una sola vez pide siempre `[ancla, ancla]`: su única fecha
 * nace de una vez, aunque sea lejana, sin importar el rango que se le pase.
 */
async function generateOccurrences(
  tx: Prisma.TransactionClient,
  charge: PlatformCharge,
  from: CalendarDay,
  to: CalendarDay,
): Promise<number> {
  const state = stateOf(charge)
  const [rangeFrom, rangeTo] = state.frequency === 'ONE_TIME' ? [state.anchorDate, state.anchorDate] : [from, to]
  const candidates = occurrenceDatesBetween(state.frequency, state.anchorDate, rangeFrom, rangeTo)
  if (candidates.length === 0) return 0
  const lastMarked = await tx.platformChargeOccurrence.findFirst({
    where: { chargeId: charge.id, status: { in: ['PAID', 'SKIPPED'] } },
    orderBy: { dueDate: 'desc' },
    select: { dueDate: true },
  })
  const marked = lastMarked ? dbToCalendarDay(lastMarked.dueDate) : null
  const dates = marked ? candidates.filter(day => !isSamePeriodAsMarked(state.frequency, marked, day)) : candidates
  if (dates.length === 0) return 0
  const { subtotalCents, taxCents, totalCents } = computeChargeTotals(state.concepts)
  const { count } = await tx.platformChargeOccurrence.createMany({
    data: dates.map(day => ({
      chargeId: charge.id,
      dueDate: calendarDayToDb(day),
      concepts: state.concepts as unknown as Prisma.InputJsonValue,
      subtotalCents,
      taxCents,
      totalCents,
      invoiceMode: state.invoiceMode,
    })),
    skipDuplicates: true,
  })
  return count
}

/**
 * 🔴 Cambiar el calendario con una ocurrencia futura ya pagada u omitida generaría otro cobro por el mismo periodo (no se
 * modelan periodos), y lo mismo con una PENDING con factura: no se borra (`invoices: { none: {} }`), y la regeneración crearía otra junto a
 * ella. `leaving` son las PENDING que este cambio borraría si no tuvieran factura, incluida la de hoy si ya no cae en el calendario nuevo.
 * Se avisa con la más próxima. Va dentro del candado, junto con el borrado y la regeneración.
 *
 * ponytail: una futura sin pagar cuya única factura es una timbrada desde aquí y ya cancelada también frena, y ésa no se puede quitar: el
 * 409 dura hasta que pase la fecha. Pide pagar por adelantado, timbrar, cancelar y deshacer; si un día estorba, que no cuenten las canceladas sin marca.
 */
async function assertNoMarkedFuture(
  tx: Prisma.TransactionClient,
  chargeId: string,
  today: CalendarDay,
  leaving: { gt: Date } | { gte: Date },
): Promise<void> {
  const blocking = await tx.platformChargeOccurrence.findFirst({
    where: {
      chargeId,
      OR: [
        { status: { in: ['PAID', 'SKIPPED'] }, dueDate: { gt: calendarDayToDb(today) } },
        { status: 'PENDING', dueDate: leaving, invoices: { some: {} } },
      ],
    },
    orderBy: { dueDate: 'asc' },
    select: { id: true, dueDate: true, status: true },
  })
  if (!blocking) return
  const day = shortDayEs(dbToCalendarDay(blocking.dueDate))
  if (blocking.status === 'PENDING') {
    // Dos casos, un mismo código: una ANEXADA se quita (aun cancelada), y una timbrada desde «Por cobrar» no se quita nunca. El mensaje no
    // puede mandar a quitar lo que no se quita.
    const linked = await tx.platformCfdi.findFirst({
      where: { platformChargeOccurrenceId: blocking.id, chargeLinkedAt: { not: null } },
      select: { id: true },
    })
    throw new ConflictError(
      linked
        ? `El cobro del ${day} tiene una factura anexada; quítala para cambiar la fecha`
        : `El cobro del ${day} ya tiene una factura timbrada desde aquí; el calendario se puede cambiar cuando pase esa fecha`,
      'PLATFORM_CHARGE_FUTURE_INVOICED',
    )
  }
  throw new ConflictError(`Ya marcaste el cobro del ${day}; deshazlo para cambiar la fecha`, 'PLATFORM_CHARGE_FUTURE_MARKED')
}

/**
 * Un cobro de una sola vez edita su única fecha EN SU LUGAR (la misma fila, el mismo `id`): lo recurrente borra y regenera lo futuro,
 * pero aquí no hay serie, y borrar la fila soltaría en silencio la factura que cuelga de ella. Sólo se edita mientras la fecha esté sin
 * pagar, sin omitir y sin factura viva; si no, 409 con la razón y qué hacer. Con factura viva manda la factura: aun pagada, «Deshacer»
 * el pago se bloquea mientras exista. 🔴 Todo se comprueba ANTES de escribir. Debe correr dentro del candado del cobro.
 *
 * Lo que no es de la fecha (nombre, cliente, perfil fiscal) sólo cambia el cobro y no pregunta por la fecha.
 */
async function updateOneTime(tx: Prisma.TransactionClient, id: string, next: ChargeState, changed: Field[]): Promise<PlatformCharge> {
  const editsDate = changed.some(field => ONE_TIME_DATE_FIELDS.includes(field))
  const date = editsDate
    ? await tx.platformChargeOccurrence.findFirst({
        where: { chargeId: id },
        orderBy: { dueDate: 'asc' },
        select: { id: true, status: true },
      })
    : null

  if (date) {
    const live = await tx.platformCfdi.findFirst({
      where: { platformChargeOccurrenceId: date.id, status: { in: LIVE_INVOICE_STATUSES } },
      select: { id: true },
    })
    if (live) {
      throw new ConflictError(
        'Este cobro ya tiene una factura. Quítala o cancélala para poder editarlo.',
        'PLATFORM_CHARGE_ONE_TIME_HAS_INVOICE',
      )
    }
    if (date.status === 'PAID') {
      throw new ConflictError(
        'Este cobro ya está marcado como pagado. Deshaz el pago para poder editarlo.',
        'PLATFORM_CHARGE_ONE_TIME_PAID',
      )
    }
    if (date.status === 'SKIPPED') {
      throw new ConflictError('Este cobro está omitido. Deshaz la omisión para poder editarlo.', 'PLATFORM_CHARGE_ONE_TIME_SKIPPED')
    }
  }

  const updated = await tx.platformCharge.update({ where: { id }, data: dbFields(next) })
  if (!editsDate) return updated
  if (!date) {
    // No debería pasar (la fecha nace con el alta), pero un cobro sin su fecha no se cobraría nunca: editarlo la vuelve a crear.
    logger.error('[platform-charges] un cobro de una sola vez no tenía su fecha; se vuelve a crear al editarlo', { chargeId: id })
    await generateOccurrences(tx, updated, next.anchorDate, next.anchorDate)
    return updated
  }
  // 🔴 Sólo lo que cambió: la fila puede traer los números de una factura que se le anexó y luego se quitó, no los del cobro. Reescribir
  // todo al mover sólo la fecha le devolvería en silencio el monto del cobro.
  const data: Prisma.PlatformChargeOccurrenceUpdateInput = {}
  if (changed.includes('anchorDate')) data.dueDate = calendarDayToDb(next.anchorDate)
  if (changed.includes('invoiceMode')) data.invoiceMode = next.invoiceMode
  if (changed.includes('concepts')) {
    Object.assign(data, { concepts: next.concepts as unknown as Prisma.InputJsonValue, ...computeChargeTotals(next.concepts) })
  }
  await tx.platformChargeOccurrence.update({ where: { id: date.id }, data })
  return updated
}

function audit(action: string, charge: PlatformCharge, actorId: string, data: Prisma.InputJsonValue): void {
  void logAction({
    staffId: actorId,
    venueId: charge.venueId,
    organizationId: charge.organizationId,
    action,
    entity: 'PlatformCharge',
    entityId: charge.id,
    data,
  })
}

// ── API ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Da de alta un cobro y genera sus ocurrencias desde el ancla hasta hoy+7 (lo anterior a hoy nace vencido). Todo en una sola
 * transacción: o quedan el cobro y sus fechas, o nada. Se toma el candado de la fila recién creada por uniformidad: nadie más
 * puede verla hasta el commit, así que no espera a nadie.
 *
 * 🔴 Con `invoiceId` (una factura de «Facturas CFDI») el cobro es de UNA SOLA VEZ y MANUAL, con los conceptos de la factura (lo que mande el
 * cuerpo sobre ellos se ignora), y la factura se anexa a su única fecha EN ESA MISMA transacción con `attachInvoiceInTx`: lo que ésta rechaza
 * (de otro cliente, ya tomada, con pagos, sin timbrar) es un 409 que deshace también el cobro. Sin `resolverIntento`: la fecha es nueva y no
 * tiene intentos. Una factura que no cabe en el modelo del 16 % no da de alta nada: resumirla la volvería a timbrar mal.
 */
export async function createCharge(input: CreateChargeInput, actorId: string, now: Date = new Date()): Promise<PlatformCharge> {
  if (input.expectedStaffId && input.expectedStaffId !== actorId) {
    throw new ConflictError('La sesión cambió: vuelve a entrar con la persona que inició el alta', 'PLATFORM_CHARGE_CREATE_SESSION_CHANGED')
  }
  const requestId = input.clientRequestId
  if (requestId !== undefined && !z.string().uuid().safeParse(requestId).success) {
    throw new BadRequestError('El folio del intento no es válido')
  }
  // Orden fijo y sin defaults de fecha: la misma petición conserva su huella aunque el cobro luego se edite.
  const requestHash = requestId
    ? createHash('sha256')
        .update(
          JSON.stringify({
            customerType: input.customerType,
            organizationId: cleanId(input.organizationId),
            venueId: cleanId(input.venueId),
            customerName: input.customerName?.trim(),
            billingTaxProfileId: cleanId(input.billingTaxProfileId),
            frequency: input.frequency ?? null,
            anchorDate: input.anchorDate,
            invoiceMode: input.invoiceMode ?? null,
            invoiceId: cleanId(input.invoiceId),
            pastDatesOwed: input.pastDatesOwed !== false,
            concepts:
              input.concepts?.map(c => ({
                description: c.description?.trim(),
                amountCents: c.amountCents,
                ivaMode: c.ivaMode,
                satProductKey: c.satProductKey?.trim() ?? '',
                satUnitKey: c.satUnitKey?.trim() ?? '',
              })) ?? null,
          }),
        )
        .digest('hex')
    : null
  const today = todayInMexico(now)
  const invoiceId = cleanId(input.invoiceId)
  let checkedEmpty = false
  const { charge, state, linked } = await prisma
    .$transaction(async tx => {
      if (requestId) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-charge:create:${requestId}`}))::text`
        const previous = await tx.platformCharge.findUnique({ where: { clientRequestId: requestId } })
        if (previous) {
          if (previous.createdById !== actorId) throw new ConflictError('Ese folio ya se utilizó', 'PLATFORM_CHARGE_CREATE_CONFLICT')
          if (previous.createRequestHash !== requestHash) {
            throw new ConflictError(
              'Ese intento ya guardó un cobro con otros datos. Recupera el alta anterior.',
              'PLATFORM_CHARGE_CREATE_CONFLICT',
              { chargeId: previous.id },
            )
          }
          return { charge: previous, state: null, linked: null }
        }
        checkedEmpty = true
      }
      const fields = normalizeFields(
        invoiceId ? { ...input, frequency: 'ONE_TIME', invoiceMode: 'MANUAL' } : input,
        true,
        invoiceId !== null,
      )
      // Con factura, `concepts` aún no está: se completa dentro de la transacción, con lo que dice la factura.
      const draft: ChargeState = {
        ...(fields as ChargeState),
        organizationId: fields.organizationId ?? null,
        venueId: fields.venueId ?? null,
        // El perfil de un cobro desde factura lo decide la factura (`profileOfInvoice`), no el cuerpo.
        billingTaxProfileId: invoiceId ? null : (fields.billingTaxProfileId ?? null),
      }
      if (!invoiceId) assertConceptKeys(draft)
      assertAnchorInWindow(draft.anchorDate, today)

      let state = draft
      let cfdi: PlatformCfdi | null = null
      if (invoiceId) {
        cfdi = await tx.platformCfdi.findUnique({ where: { id: invoiceId } })
        if (!cfdi) throw new NotFoundError('Esa factura ya no existe: revisa la lista', 'PLATFORM_CHARGE_INVOICE_LINK_NOT_FOUND')
        const concepts = conceptsFromInvoice(cfdi)
        if (!concepts) {
          throw new ConflictError(
            `No se puede dar de alta un cobro desde ${invoiceName(cfdi)}: no cabe en lo que «Por cobrar» sabe calcular (IVA del 16 %, sin ` +
              'descuentos ni exentos, con los totales al centavo)',
            'PLATFORM_CHARGE_INVOICE_LINK_NOT_REPRESENTABLE',
          )
        }
        state = { ...draft, concepts }
        assertConceptKeys(state)
      }
      await assertCustomerAndProfile(tx, state)
      if (cfdi) state = { ...state, billingTaxProfileId: await profileOfInvoice(tx, cfdi, state) }

      const created = await tx.platformCharge.create({
        data: {
          ...dbFields(state),
          createdById: actorId,
          ...(requestId ? { clientRequestId: requestId, createRequestHash: requestHash } : {}),
        },
      })
      await lockCharge(tx, created.id)
      const from = input.pastDatesOwed === false && state.anchorDate < today ? today : state.anchorDate
      await generateOccurrences(tx, created, from, addDays(today, GENERATE_AHEAD_DAYS))
      if (!cfdi) return { charge: created, state, linked: null }

      // Un cobro de una sola vez tiene UNA fecha, y acaba de nacer con el alta.
      const occurrence = await tx.platformChargeOccurrence.findFirst({ where: { chargeId: created.id }, orderBy: { dueDate: 'asc' } })
      if (!occurrence) throw new Error(`El cobro ${created.id} no creó su fecha: no se puede anexar la factura`)
      const updated = (await attachInvoiceInTx(tx, occurrence, cfdi, now)) ?? occurrence
      return { charge: created, state, linked: { cfdi, previousTotalCents: occurrence.totalCents, updated } }
    })
    .catch(error => {
      if (checkedEmpty && error instanceof AppError && error.statusCode < 500) {
        error.details = {
          ...(typeof error.details === 'object' && error.details !== null ? error.details : {}),
          chargeCreateRejected: true,
        }
      }
      throw error
    })

  if (!state) return charge

  audit('PLATFORM_CHARGE_CREATED', charge, actorId, {
    customerType: state.customerType,
    customerName: state.customerName,
    frequency: state.frequency,
    anchorDate: state.anchorDate,
    invoiceMode: state.invoiceMode,
    conceptCount: state.concepts.length,
    ...(invoiceId ? { invoiceId } : {}),
    // Quien dio de alta declaró pagado lo anterior a hoy: por eso esas fechas no existen.
    ...(input.pastDatesOwed === false ? { pastDatesOwed: false } : {}),
  })
  if (linked) {
    // Lo mismo que deja `linkInvoice` al anexar a una fecha que ya existía.
    audit('PLATFORM_CHARGE_INVOICE_LINKED', charge, actorId, {
      occurrenceId: linked.updated.id,
      dueDate: dbToCalendarDay(linked.updated.dueDate),
      platformCfdiId: linked.cfdi.id,
      uuid: linked.cfdi.uuid,
      serie: linked.cfdi.serie,
      folio: linked.cfdi.folio,
      previousTotalCents: linked.previousTotalCents,
      totalCents: linked.updated.totalCents,
      invoiceMode: linked.updated.invoiceMode,
    })
  }
  return charge
}

/**
 * Edita un cobro: sólo cambia lo futuro. Si cambió algo que afecta las fechas (calendario, conceptos o modo), borra las PENDING
 * con fecha mayor a hoy que no tengan factura y las regenera de hoy a hoy+7 con la foto nueva; lo vencido y lo de hoy conservan la suya.
 * Cambiar el ancla o la periodicidad con una ocurrencia futura ya marcada o con factura es un 409. Si no cambió nada, no escribe nada.
 *
 * Una sola vez (`ONE_TIME`): no se cambia de o a esa periodicidad (400) y su única fecha se edita en su lugar (`updateOneTime`).
 */
export async function updateCharge(
  id: string,
  input: Partial<ChargeInput>,
  actorId: string,
  now: Date = new Date(),
): Promise<PlatformCharge> {
  const today = todayInMexico(now)
  const fields = normalizeFields(input, false)

  const { charge, changed } = await withChargeLock(id, async tx => {
    const row = await tx.platformCharge.findUnique({ where: { id } })
    if (!row) throw chargeNotFound()
    const current = stateOf(row)
    const next = mergeFields(current, fields)
    const changed = FIELDS.filter(field => !sameValue(current[field], next[field]))
    if (changed.length === 0) return { charge: row, changed }

    if (changed.includes('frequency') && (current.frequency === 'ONE_TIME' || next.frequency === 'ONE_TIME')) throw oneTimeFixed()
    if (changed.includes('frequency') && (current.frequency === 'YEARLY' || next.frequency === 'YEARLY')) throw yearlyFixed()
    if (changed.includes('concepts') || changed.includes('invoiceMode')) assertConceptKeys(next)
    if (changed.includes('anchorDate')) assertAnchorInWindow(next.anchorDate, today)
    if (changed.some(field => CUSTOMER_FIELDS.includes(field))) await assertCustomerAndProfile(tx, next)
    if (next.frequency === 'ONE_TIME') return { charge: await updateOneTime(tx, id, next, changed), changed }
    // 🔴 Mover la fecha no debe dejar dos cobros en el mes: lo de hoy sin pagar se va si ya no cae en el calendario nuevo. Lo vencido
    // se queda: eso sí se debe, y omitirlo es decisión de quien cobra.
    const calendarChanged = changed.includes('anchorDate') || changed.includes('frequency')
    const todayLeaves = calendarChanged && occurrenceDatesBetween(next.frequency, next.anchorDate, today, today).length === 0
    const todayDb = calendarDayToDb(today)
    const leaving = todayLeaves ? { gte: todayDb } : { gt: todayDb }
    if (calendarChanged) await assertNoMarkedFuture(tx, id, today, leaving)

    const updated = await tx.platformCharge.update({ where: { id }, data: dbFields(next) })
    if (changed.some(field => RESCHEDULE_FIELDS.includes(field))) {
      // 🔴 Con factura no se borra: la relación es SetNull y borrar la fecha soltaría la factura en silencio. Sus números son de ella.
      await tx.platformChargeOccurrence.deleteMany({
        where: { chargeId: id, status: 'PENDING', dueDate: leaving, invoices: { none: {} } },
      })
      // Un cobro pausado no genera: al reanudarlo se generará desde hoy.
      if (!updated.pausedAt) await generateOccurrences(tx, updated, today, addDays(today, GENERATE_AHEAD_DAYS))
    }
    return { charge: updated, changed }
  })

  if (changed.length > 0) audit('PLATFORM_CHARGE_UPDATED', charge, actorId, { changedFields: [...changed] })
  return charge
}

/**
 * Pausa un cobro: deja de generar y borra sus PENDING futuras sin factura. Con `skipOverdue` pasa a SKIPPED lo vencido y lo de hoy (para un
 * cliente que se fue); sin él se quedan por cobrar. Repetir no cambia nada: `pausedAt` conserva el momento original y no se
 * vuelve a borrar nada; sólo `skipOverdue` se sigue respetando, por si la segunda vez se eligió «Omitirlo».
 */
export async function pauseCharge(
  id: string,
  options: { skipOverdue: boolean },
  actorId: string,
  now: Date = new Date(),
): Promise<PlatformCharge> {
  const todayDb = calendarDayToDb(todayInMexico(now))

  const outcome = await withChargeLock(id, async tx => {
    const row = await tx.platformCharge.findUnique({ where: { id } })
    if (!row) throw chargeNotFound()
    if (row.frequency === 'ONE_TIME') throw oneTimeNoPause()
    const wasActive = row.pausedAt === null
    let charge = row
    let removedFuture = 0
    let skippedOverdue = 0
    if (wasActive) {
      charge = await tx.platformCharge.update({ where: { id }, data: { pausedAt: now } })
      // 🔴 Con factura no se borra: la relación es SetNull y borrar la fecha soltaría la factura en silencio.
      removedFuture = (
        await tx.platformChargeOccurrence.deleteMany({
          where: { chargeId: id, status: 'PENDING', dueDate: { gt: todayDb }, invoices: { none: {} } },
        })
      ).count
    }
    if (options.skipOverdue === true) {
      // 🔴 Una fecha con factura ANEXADA viva no se omite: se escondería de la lista una factura real que alguien debe, y «Deshacer» pediría
      // quitarla. Sigue por cobrar. Sólo las anexadas: una timbrada desde «Por cobrar» se omite como siempre.
      skippedOverdue = (
        await tx.platformChargeOccurrence.updateMany({
          where: { chargeId: id, status: 'PENDING', dueDate: { lte: todayDb }, invoices: { none: LINKED_LIVE } },
          data: { status: 'SKIPPED', skippedAt: now, skippedById: actorId },
        })
      ).count
    }
    return { charge, wasActive, removedFuture, skippedOverdue }
  })

  // Repetir sin nada que omitir no cambia nada, y un no-op no se audita.
  if (outcome.wasActive || outcome.skippedOverdue > 0) {
    audit('PLATFORM_CHARGE_PAUSED', outcome.charge, actorId, {
      skipOverdue: options.skipOverdue === true,
      removedFuture: outcome.removedFuture,
      skippedOverdue: outcome.skippedOverdue,
    })
  }
  return outcome.charge
}

/**
 * Reanuda un cobro: genera desde max(ancla, hoy) hasta hoy+7. Lo que pasó durante la pausa no se cobra (esas fechas no se crean)
 * y `skipDuplicates` respeta lo ya marcado. Repetir sobre un cobro activo no cambia nada.
 */
export async function resumeCharge(id: string, actorId: string, now: Date = new Date()): Promise<PlatformCharge> {
  const today = todayInMexico(now)

  const outcome = await withChargeLock(id, async tx => {
    const row = await tx.platformCharge.findUnique({ where: { id } })
    if (!row) throw chargeNotFound()
    if (row.frequency === 'ONE_TIME') throw oneTimeNoPause()
    if (row.pausedAt === null) return { charge: row, resumed: false, created: 0 }
    const charge = await tx.platformCharge.update({ where: { id }, data: { pausedAt: null } })
    const created = await generateOccurrences(tx, charge, today, addDays(today, GENERATE_AHEAD_DAYS))
    return { charge, resumed: true, created }
  })

  if (outcome.resumed) audit('PLATFORM_CHARGE_RESUMED', outcome.charge, actorId, { occurrencesCreated: outcome.created })
  return outcome.charge
}

/** Un cobro por su id (la pantalla lo pide para editarlo desde la fila de «Fechas de cobro»). 404 si ya no existe. */
export async function getCharge(id: string): Promise<PlatformCharge> {
  const row = await prisma.platformCharge.findUnique({ where: { id } })
  if (!row) throw chargeNotFound()
  return row
}

/** Página y tamaño ya acotados: el servidor impone el default (50) y el tope (100), nunca confía en lo que pida el cliente. */
export function pageParams(filters: { page?: number; pageSize?: number }): { page: number; pageSize: number } {
  const whole = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return {
    page: Math.max(whole(filters.page, 1), 1),
    pageSize: Math.min(Math.max(whole(filters.pageSize, DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE),
  }
}

/**
 * Los cobros, de tantos en tantos: el servidor impone el tope de página, el orden es estable (`id` desempata) y el total sale de
 * un `count` con el mismo filtro. La búsqueda por nombre y el estado corren en la base, antes de paginar.
 */
export async function listCharges(
  filters: ListChargesFilters,
  now: Date = new Date(),
): Promise<{ rows: ChargeWithNextDue[]; total: number; page: number; pageSize: number }> {
  const where: Prisma.PlatformChargeWhereInput = {}
  if (filters.status === 'active') where.pausedAt = null
  else if (filters.status === 'paused') where.pausedAt = { not: null }
  const term = cleanText(filters.q)
  if (term) where.customerName = { contains: term, mode: 'insensitive' }

  const { page, pageSize } = pageParams(filters)

  const [rows, total] = await Promise.all([
    prisma.platformCharge.findMany({
      where,
      orderBy: [{ customerName: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.platformCharge.count({ where }),
  ])
  return { rows: await withNextDueDates(rows, now), total, page, pageSize }
}

export type ChargeWithNextDue = PlatformCharge & { nextDueDate: CalendarDay | null }

/**
 * «Próximo cobro» de cada fila de la página: dos consultas agregadas para toda la página (la primera pendiente y la última pagada
 * u omitida), nunca una por fila. Un cobro pausado no genera fechas: no tiene próximo.
 */
async function withNextDueDates(rows: PlatformCharge[], now: Date): Promise<ChargeWithNextDue[]> {
  if (rows.length === 0) return []
  const chargeId = { in: rows.map(row => row.id) }
  const [pending, marked] = await Promise.all([
    prisma.platformChargeOccurrence.groupBy({ by: ['chargeId'], where: { chargeId, status: 'PENDING' }, _min: { dueDate: true } }),
    prisma.platformChargeOccurrence.groupBy({
      by: ['chargeId'],
      where: { chargeId, status: { in: ['PAID', 'SKIPPED'] } },
      _max: { dueDate: true },
    }),
  ])
  const day = (date: Date | null | undefined): CalendarDay | null => (date ? dbToCalendarDay(date) : null)
  const firstPending = new Map(pending.map(group => [group.chargeId, day(group._min?.dueDate)]))
  const lastMarked = new Map(marked.map(group => [group.chargeId, day(group._max?.dueDate)]))
  const today = todayInMexico(now)
  return rows.map(row => ({
    ...row,
    nextDueDate: row.pausedAt
      ? null
      : nextDueDate(
          row.frequency,
          dbToCalendarDay(row.anchorDate),
          today,
          firstPending.get(row.id) ?? null,
          lastMarked.get(row.id) ?? null,
        ),
  }))
}

/**
 * Genera, para todo cobro activo, las ocurrencias de hoy a hoy+7 (spec §3.3; lo llama la tarea diaria). Idempotente. Lee los ids
 * activos de 100 en 100 ordenados por `id` y procesa cada cobro en SU transacción: dentro del candado vuelve a leerlo, así que uno
 * pausado o editado después de la lectura de la página no recibe fechas viejas. Un cobro que falla se registra y no detiene a los
 * demás; un error al leer la lista sí se propaga. Los de una sola vez no se leen: su única fecha nació con el alta.
 *
 * ponytail: una caída del servidor de más de 7 días dejaría fechas sin generar; no vale un marcador de avance.
 * ponytail: un cobro a la vez, cada uno en su transacción corta; con miles de cobros activos se agruparían en lotes.
 */
export async function generateAllActive(now: Date): Promise<void> {
  const today = todayInMexico(now)
  const to = addDays(today, GENERATE_AHEAD_DAYS)
  let after: string | undefined

  for (;;) {
    const page = await prisma.platformCharge.findMany({
      where:
        after === undefined
          ? { pausedAt: null, frequency: { not: 'ONE_TIME' } }
          : { pausedAt: null, frequency: { not: 'ONE_TIME' }, id: { gt: after } },
      orderBy: { id: 'asc' },
      take: GENERATOR_PAGE_SIZE,
      select: { id: true },
    })
    for (const { id } of page) {
      try {
        await withChargeLock(id, async tx => {
          const charge = await tx.platformCharge.findUnique({ where: { id } })
          if (!charge || charge.pausedAt) return
          await generateOccurrences(tx, charge, today, to)
        })
      } catch (error) {
        logger.error('[platform-charges] no se pudieron generar las fechas de un cobro', {
          chargeId: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (page.length < GENERATOR_PAGE_SIZE) return
    after = page[page.length - 1].id
  }
}
