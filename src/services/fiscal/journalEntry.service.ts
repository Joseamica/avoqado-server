import { JournalEntrySource, JournalEntryStatus, JournalEntryType, Prisma } from '@prisma/client'

import { BadRequestError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { quedaHecho } from '@/utils/quedaHecho'
import { isDeadlockError, isModelLockTimeoutError, isRetryableDbError } from '../../utils/serializableRetry'
import { logAction } from '../dashboard/activity-log.service'
import { isPeriodLocked } from './accountingPeriodLock.service'
import { resolveScopeOrNull, type CatalogScope } from './chartOfAccounts.service'
import { fechaFiscal } from './fechaFiscal'
import { contabilidadOcupadaError, exigirContabilidadDisponible } from './exclusionContable'

/**
 * Libro diario · Pólizas — motor de doble partida (Capa B).
 *
 * El primitivo `postJournalEntry` es el corazón: persiste una póliza SOLO si está BALANCEADA
 * (Σdebe == Σhaber, invariante duro), cada línea afecta una cuenta AFECTABLE del propio
 * contribuyente, y es idempotente por `idempotencyKey` (el motor automático no duplica al
 * reintentar). Money en CENTAVOS enteros, MXN. Scope = (org, rfc); venueId = centro de costos.
 * Gated PREMIUM (CFDI). Slice 1: pólizas MANUALES + lectura del diario. El posteo automático
 * desde pagos/CFDI (slice 2) reusará este mismo primitivo.
 */

export interface JournalLineInput {
  ledgerAccountId: string
  debitCents: number
  creditCents: number
  description?: string | null
}

export interface PostEntryInput {
  /** Fecha del asiento en formato 'YYYY-MM-DD'. */
  date: string
  type?: JournalEntryType
  source: JournalEntrySource
  sourceId?: string | null
  /** Clave de idempotencia (motor automático). Manual = undefined. */
  idempotencyKey?: string | null
  concept: string
  /** Centro de costos (local de origen). Informativo. */
  venueId?: string | null
  lines: JournalLineInput[]
}

export interface JournalLineDTO {
  id: string
  ledgerAccountId: string
  accountCode: string
  accountName: string
  debitCents: number
  creditCents: number
  description: string | null
}

export interface JournalEntryDTO {
  id: string
  date: string
  period: string
  folio: number
  type: JournalEntryType
  source: JournalEntrySource
  status: string
  concept: string
  totalDebitCents: number
  totalCreditCents: number
  lines: JournalLineDTO[]
}

async function requireScope(venueId: string): Promise<CatalogScope> {
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) {
    throw new BadRequestError('Esta sucursal aún no tiene un RFC/emisor fiscal configurado. Configura la facturación (CFDI) primero.')
  }
  return scope
}

const isInt = (n: number) => Number.isInteger(n)

/** Lo que cabe en una columna INTEGER de PostgreSQL. */
const MAX_CENTAVOS = 2_147_483_647

/** Si el error es P2002 (unique), devuelve los campos/constraint en colisión como string; si no, null. */
function uniqueViolationTarget(e: unknown): string | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
    const t = (e.meta as { target?: unknown } | undefined)?.target
    return Array.isArray(t) ? t.join(',') : typeof t === 'string' ? t : ''
  }
  return null
}

/**
 * Valida las líneas de una póliza y devuelve los totales. Reglas:
 *  - ≥ 2 líneas; cada línea tiene EXACTAMENTE uno de debe/haber > 0 (el otro 0), entero ≥ 0.
 *  - Σdebe == Σhaber y > 0 (el invariante de la doble partida).
 */
function validateAndTotal(lines: JournalLineInput[]): { totalDebitCents: number; totalCreditCents: number } {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new BadRequestError('Una póliza necesita al menos dos líneas (un cargo y un abono).')
  }
  let totalDebit = 0
  let totalCredit = 0
  for (const [i, l] of lines.entries()) {
    const d = l.debitCents ?? 0
    const c = l.creditCents ?? 0
    if (!isInt(d) || !isInt(c) || d < 0 || c < 0) {
      throw new BadRequestError(`Línea ${i + 1}: los montos deben ser centavos enteros no negativos.`)
    }
    if (d > 0 === c > 0) {
      throw new BadRequestError(`Línea ${i + 1}: debe tener cargo O abono (uno mayor a cero, el otro en cero).`)
    }
    totalDebit += d
    totalCredit += c
  }
  if (totalDebit !== totalCredit) {
    throw new BadRequestError(`La póliza no cuadra: cargos ${totalDebit} ≠ abonos ${totalCredit} (centavos). Σdebe debe igualar Σhaber.`)
  }
  if (totalDebit === 0) {
    throw new BadRequestError('La póliza no puede ser por cero.')
  }
  return { totalDebitCents: totalDebit, totalCreditCents: totalCredit }
}

async function loadEntryDTO(entryId: string): Promise<JournalEntryDTO> {
  const e = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: entryId },
    include: { lines: { include: { ledgerAccount: { select: { code: true, name: true } } }, orderBy: { createdAt: 'asc' } } },
  })
  return {
    id: e.id,
    date: e.date.toISOString().slice(0, 10),
    period: e.period,
    folio: e.folio,
    type: e.type,
    source: e.source,
    status: e.status,
    concept: e.concept,
    totalDebitCents: e.totalDebitCents,
    totalCreditCents: e.totalCreditCents,
    lines: e.lines.map(l => ({
      id: l.id,
      ledgerAccountId: l.ledgerAccountId,
      accountCode: l.ledgerAccount.code,
      accountName: l.ledgerAccount.name,
      debitCents: l.debitCents,
      creditCents: l.creditCents,
      description: l.description,
    })),
  }
}

type Contribuyente = Pick<CatalogScope, 'organizationId' | 'rfc'>

/** Lo que se puede revisar de una póliza sin ir a la base: fecha real, concepto y que cuadre. */
function preparar(input: PostEntryInput) {
  const date = fechaFiscal(input.date)
  if (!input.concept || !input.concept.trim()) throw new BadRequestError('El concepto de la póliza es requerido.')
  return { date, period: input.date.slice(0, 7), ...validateAndTotal(input.lines) }
}

/** Toda cuenta referenciada debe ser del contribuyente Y afectable (hoja) Y activa. */
async function exigirCuentasAfectables(db: Prisma.TransactionClient, scope: Contribuyente, lines: JournalLineInput[]): Promise<void> {
  const ids = [...new Set(lines.map(l => l.ledgerAccountId))]
  const accounts = await db.ledgerAccount.findMany({
    where: { id: { in: ids }, organizationId: scope.organizationId, rfc: scope.rfc },
    select: { id: true, code: true, name: true, isPostable: true, isActive: true },
  })
  const byId = new Map(accounts.map(a => [a.id, a]))
  const inactivas: string[] = []
  for (const id of ids) {
    const a = byId.get(id)
    if (!a) throw new BadRequestError('Una de las cuentas no pertenece al catálogo de este contribuyente.')
    if (!a.isPostable) throw new BadRequestError('Solo puedes postear a cuentas afectables (hojas), no a cuentas acumulativas.')
    if (!a.isActive) inactivas.push(`${a.code} ${a.name}`)
  }
  if (inactivas.length > 0) throw new BadRequestError(`No puedes postear a una cuenta inactiva: ${inactivas.join(', ')}.`)
}

/** Escribe la póliza dentro de la transacción Serializable de quien llama. */
async function crear(
  tx: Prisma.TransactionClient,
  scope: Contribuyente,
  venueId: string,
  input: PostEntryInput,
  actor: { staffId?: string | null },
): Promise<string> {
  const { date, period, totalDebitCents, totalCreditCents } = preparar(input)
  // Candado de periodo DENTRO de la tx Serializable: una póliza NUEVA no entra a un mes cerrado.
  // (El re-post idempotente ya retornó antes.) Si el periodo se cierra concurrentemente, el
  // conflicto read-write de SSI aborta esta tx → reintenta → re-lee CLOSED y rechaza (cierra el TOCTOU).
  if (await isPeriodLocked(scope.organizationId, scope.rfc, period, tx)) {
    throw new BadRequestError(`El periodo ${period} está cerrado. Reábrelo para poder postear o corregir pólizas en él.`)
  }
  // Sólo al escribir una NUEVA: con una llave ya usada se devuelve la que hay, y quien llama registra la diferencia (costo de ventas).
  if (totalDebitCents > MAX_CENTAVOS) {
    throw new BadRequestError('La póliza pasa de $21,474,836.47, lo más que cabe en una. Regístrala a mano en varias.')
  }
  // Folio consecutivo por (org, rfc); si colisiona (carrera), el @@unique lanza P2002 y quien llama reintenta.
  const max = await tx.journalEntry.aggregate({
    where: { organizationId: scope.organizationId, rfc: scope.rfc },
    _max: { folio: true },
  })
  const created = await tx.journalEntry.create({
    data: {
      organizationId: scope.organizationId,
      rfc: scope.rfc,
      venueId: input.venueId ?? venueId,
      date,
      period,
      folio: (max._max.folio ?? 0) + 1,
      type: input.type ?? JournalEntryType.DIARIO,
      source: input.source,
      sourceId: input.sourceId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      concept: input.concept.trim(),
      totalDebitCents,
      totalCreditCents,
      createdById: actor.staffId ?? null,
      lines: {
        create: input.lines.map(l => ({
          ledgerAccountId: l.ledgerAccountId,
          debitCents: l.debitCents ?? 0,
          creditCents: l.creditCents ?? 0,
          description: l.description?.trim() || null,
        })),
      },
    },
    select: { id: true },
  })
  return created.id
}

const registrar = (
  scope: Contribuyente,
  venueId: string,
  input: PostEntryInput,
  actor: { staffId?: string | null },
  entryId: string,
  totalCents: number,
) =>
  logAction({
    staffId: actor.staffId ?? null,
    venueId,
    action: 'JOURNAL_ENTRY_POSTED',
    entity: 'JournalEntry',
    entityId: entryId,
    data: { organizationId: scope.organizationId, rfc: scope.rfc, source: input.source, totalCents, lines: input.lines.length },
  })

/**
 * Otra póliza que va JUNTO con la que se está posteando (se llama desde su `alCrear`): se guardan las dos o ninguna. Devuelve cómo dejar
 * su registro en la bitácora, que `alCrear` le regresa a `postJournalEntry`.
 */
export async function escribirPoliza(
  tx: Prisma.TransactionClient,
  scope: Contribuyente,
  venueId: string,
  input: PostEntryInput,
  actor: { staffId?: string | null },
): Promise<() => Promise<void>> {
  await exigirCuentasAfectables(tx, scope, input.lines)
  const id = await crear(tx, scope, venueId, input, actor)
  return () => registrar(scope, venueId, input, actor, id, preparar(input).totalDebitCents)
}

/**
 * Primitivo de posteo. Postea UNA póliza balanceada de forma idempotente. Lanza si no cuadra,
 * si una cuenta no pertenece al contribuyente o no es afectable, o si la fecha es inválida.
 */
export async function postJournalEntry(
  venueId: string,
  input: PostEntryInput,
  actor: { staffId?: string | null },
  /** El contribuyente con el que quien llama calculó la póliza: si el RFC de la sucursal ya es otro, no se escribe. */
  contribuyenteEsperado?: Contribuyente,
  /**
   * Lo que debe quedar guardado JUNTO con la póliza nueva, en su misma transacción (si lanza, no hay póliza). Con una que ya existía no
   * corre. Lo que devuelva se llama cuando ese intento ya quedó guardado: ahí va su bitácora.
   */
  alCrear?: (tx: Prisma.TransactionClient, entryId: string) => Promise<void | (() => Promise<void>)>,
): Promise<JournalEntryDTO> {
  const scope = await requireScope(venueId)
  if (contribuyenteEsperado && (contribuyenteEsperado.organizationId !== scope.organizationId || contribuyenteEsperado.rfc !== scope.rfc)) {
    throw new BadRequestError('El RFC de la sucursal cambió mientras se calculaba la póliza. Vuelve a generarla.')
  }

  const { period, totalDebitCents } = preparar(input)

  // Idempotencia: si ya existe una póliza con esta clave, devolverla (no duplicar).
  if (input.idempotencyKey) {
    const existing = await prisma.journalEntry.findUnique({
      where: {
        organizationId_rfc_idempotencyKey: { organizationId: scope.organizationId, rfc: scope.rfc, idempotencyKey: input.idempotencyKey },
      },
      select: { id: true },
    })
    if (existing) return loadEntryDTO(existing.id)
  }

  // Candado de periodo: no se postean pólizas NUEVAS dentro de un periodo cerrado (un re-post idempotente
  // de una póliza ya existente salió arriba). Para corregir, hay que reabrir el periodo.
  if (await isPeriodLocked(scope.organizationId, scope.rfc, period)) {
    throw new BadRequestError(`El periodo ${period} está cerrado. Reábrelo para poder postear o corregir pólizas en él.`)
  }

  await exigirCuentasAfectables(prisma, scope, input.lines)

  // Posteo bajo SERIALIZABLE + reintento. Garantiza:
  //  - folio consecutivo ÚNICO por contribuyente (hay @@unique([org,rfc,folio]) que lo blinda a nivel DB);
  //  - idempotencia a prueba de carreras: dos posteos con la misma clave CONVERGEN en una sola póliza;
  //  - IVA por producto, plan 4: con IVA mixto no se escribe la póliza (la marca se lee bajo candado DENTRO de la foto).
  // Tiempos (Ruling R11): la transacción dura como máximo 15 s y un candado se espera 5 s. Reintentos agotados, bloqueo
  // mutuo o transacción vencida salen como 409 CONTABILIDAD_OCUPADA, nunca como el error crudo.
  const MAX_RETRIES = 5
  let entryId: string | null = null
  let isNew = false
  let alQuedar: void | (() => Promise<void>) = undefined
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`
          // Re-chequeo de idempotencia DENTRO de la tx (consistente bajo Serializable).
          if (input.idempotencyKey) {
            const ex = await tx.journalEntry.findUnique({
              where: {
                organizationId_rfc_idempotencyKey: {
                  organizationId: scope.organizationId,
                  rfc: scope.rfc,
                  idempotencyKey: input.idempotencyKey,
                },
              },
              select: { id: true },
            })
            if (ex) return { id: ex.id, isNew: false, despues: undefined }
          }
          // Plan 4: con IVA mixto la contabilidad está pausada. Organización y negocio bajo candado DENTRO de la foto.
          await exigirContabilidadDisponible(tx, { venueId, organizationId: scope.organizationId })
          const creada = await crear(tx, scope, venueId, input, actor)
          const despues = await alCrear?.(tx, creada)
          await quedaHecho(tx, 'add_journal_entry')
          return { id: creada, isNew: true, despues }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000, maxWait: 5_000 },
      )
      entryId = r.id
      isNew = r.isNew
      alQuedar = r.despues
      break
    } catch (e) {
      const target = uniqueViolationTarget(e)
      // Carrera de idempotencia: otra tx ya insertó esta clave → devolvemos la suya (idempotente, no 500).
      if (target?.includes('idempotencyKey') && input.idempotencyKey) {
        const ex = await prisma.journalEntry.findUnique({
          where: {
            organizationId_rfc_idempotencyKey: {
              organizationId: scope.organizationId,
              rfc: scope.rfc,
              idempotencyKey: input.idempotencyKey,
            },
          },
          select: { id: true },
        })
        if (ex) {
          entryId = ex.id
          isNew = false
          break
        }
      }
      // Colisión de folio o choque de concurrencia (40001, 55P03 —crudo o de consulta de modelo—, 40P01) → reintentar con
      // espera creciente (re-lee el max y recalcula).
      const choque = target?.includes('folio') || isRetryableDbError(e) || isDeadlockError(e) || isModelLockTimeoutError(e)
      if (choque && attempt < MAX_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
        continue
      }
      // Reintentos agotados o transacción vencida (P2028): un 409 claro, nunca el error crudo.
      if (choque || (e as { code?: string })?.code === 'P2028') throw contabilidadOcupadaError()
      throw e
    }
  }

  if (isNew) await registrar(scope, venueId, input, actor, entryId!, totalDebitCents)
  await alQuedar?.()

  return loadEntryDTO(entryId!)
}

export interface ManualEntryInput {
  date: string
  concept: string
  lines: JournalLineInput[]
}

/** Crea una póliza MANUAL (source=MANUAL, tipo DIARIO). Reusa el primitivo. */
export function createManualEntry(venueId: string, input: ManualEntryInput, actor: { staffId?: string | null }): Promise<JournalEntryDTO> {
  return postJournalEntry(
    venueId,
    {
      date: input.date,
      concept: input.concept,
      source: JournalEntrySource.MANUAL,
      type: JournalEntryType.DIARIO,
      lines: input.lines,
      venueId,
    },
    actor,
  )
}

export interface ListFilters {
  /** YYYY-MM. */
  period?: string
  limit?: number
}

export interface JournalResult {
  needsFiscalSetup: boolean
  organizationId: string | null
  rfc: string | null
  entries: JournalEntryDTO[]
}

/** Libro diario: pólizas del contribuyente (más recientes primero), opcionalmente por periodo. */
export async function listEntries(venueId: string, filters: ListFilters = {}): Promise<JournalResult> {
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { needsFiscalSetup: true, organizationId: null, rfc: null, entries: [] }

  const where: Prisma.JournalEntryWhereInput = { organizationId: scope.organizationId, rfc: scope.rfc }
  if (filters.period && /^\d{4}-\d{2}$/.test(filters.period)) where.period = filters.period

  const rows = await prisma.journalEntry.findMany({
    where,
    include: { lines: { include: { ledgerAccount: { select: { code: true, name: true } } }, orderBy: { createdAt: 'asc' } } },
    orderBy: [{ date: 'desc' }, { folio: 'desc' }],
    take: Math.min(filters.limit ?? 100, 500),
  })

  const entries: JournalEntryDTO[] = rows.map(e => ({
    id: e.id,
    date: e.date.toISOString().slice(0, 10),
    period: e.period,
    folio: e.folio,
    type: e.type,
    source: e.source,
    status: e.status,
    concept: e.concept,
    totalDebitCents: e.totalDebitCents,
    totalCreditCents: e.totalCreditCents,
    lines: e.lines.map(l => ({
      id: l.id,
      ledgerAccountId: l.ledgerAccountId,
      accountCode: l.ledgerAccount.code,
      accountName: l.ledgerAccount.name,
      debitCents: l.debitCents,
      creditCents: l.creditCents,
      description: l.description,
    })),
  }))

  return { needsFiscalSetup: false, organizationId: scope.organizationId, rfc: scope.rfc, entries }
}

/**
 * TODAS las pólizas POSTED de un periodo en orden CRONOLÓGICO (fecha/folio asc) — para la
 * contabilidad electrónica (PLZ del Anexo 24). Sin el tope de 500 de `listEntries` y solo POSTED,
 * para que el conjunto coincida exactamente con la balanza. Devuelve [] si el local no tiene RFC.
 */
export async function listPeriodEntries(venueId: string, period: string): Promise<JournalEntryDTO[]> {
  const scope = await resolveScopeOrNull(venueId)
  if (!scope || !/^\d{4}-\d{2}$/.test(period)) return []

  const rows = await prisma.journalEntry.findMany({
    where: { organizationId: scope.organizationId, rfc: scope.rfc, status: JournalEntryStatus.POSTED, period },
    include: { lines: { include: { ledgerAccount: { select: { code: true, name: true } } }, orderBy: { createdAt: 'asc' } } },
    orderBy: [{ date: 'asc' }, { folio: 'asc' }],
  })

  return rows.map(e => ({
    id: e.id,
    date: e.date.toISOString().slice(0, 10),
    period: e.period,
    folio: e.folio,
    type: e.type,
    source: e.source,
    status: e.status,
    concept: e.concept,
    totalDebitCents: e.totalDebitCents,
    totalCreditCents: e.totalCreditCents,
    lines: e.lines.map(l => ({
      id: l.id,
      ledgerAccountId: l.ledgerAccountId,
      accountCode: l.ledgerAccount.code,
      accountName: l.ledgerAccount.name,
      debitCents: l.debitCents,
      creditCents: l.creditCents,
      description: l.description,
    })),
  }))
}
