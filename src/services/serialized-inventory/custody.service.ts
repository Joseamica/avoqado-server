import {
  Prisma,
  PrismaClient,
  SerializedItem,
  SerializedItemCollectionReason,
  SerializedItemCustodyEventType,
  SerializedItemCustodyState,
  StaffRole,
} from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { mismoNombre } from '../../utils/mismoNombre'
import { utcTsOrNull } from '../../utils/sqlDates'
import { SimCustodyError, type SimCustodyErrorCode } from '../../lib/sim-custody-error-codes'
import { notifySimCustody } from './custody.notifications'
import { logAction } from '../dashboard/activity-log.service'

// ==========================================
// TYPES
// ==========================================

export type CustodyActor = {
  staffId: string
  organizationId: string
  role: StaffRole
}

export interface BulkResultRow {
  serialNumber: string
  status: 'ok' | 'error'
  /** Present when status='ok'. Event type written to SerializedItemCustodyEvent. */
  event?: SerializedItemCustodyEventType
  eventId?: string
  /** Present when status='error'. Canonical code from sim-custody-error-codes. */
  code?: SimCustodyErrorCode
  message?: string
}

export interface BulkResult {
  summary: { total: number; succeeded: number; failed: number }
  results: BulkResultRow[]
}

export interface AssignToSupervisorRow {
  serialNumber: string
  /** Optional override; must match the item's current category if provided. */
  categoryId?: string | null
}

export interface AssignToSupervisorInput {
  actor: CustodyActor
  supervisorStaffId: string
  fallbackCategoryId?: string | null
  rows: AssignToSupervisorRow[]
  /** Filled by the idempotency middleware; null when not replayed. */
  idempotencyRequestId?: string | null
}

export interface AssignToPromoterInput {
  actor: CustodyActor
  promoterStaffId: string
  serialNumbers: string[]
  idempotencyRequestId?: string | null
}

export interface AcceptInput {
  actor: CustodyActor
  serialNumbers: string[]
  idempotencyRequestId?: string | null
  /**
   * Optional (App de campo, Codex C3): the `custodyVersion` the caller saw, by serial as passed in `serialNumbers`. Checked inside
   * the row's transaction before writing; a different version → ASIGNACION_CAMBIO. Omitted (TPV, dashboard): unchanged behavior.
   */
  versionEsperada?: Record<string, number>
}

export interface RejectInput {
  actor: CustodyActor
  serialNumber: string
  /** Optional (App de campo, Codex C3): same as `AcceptInput.versionEsperada`, for the one SIM. */
  versionEsperada?: number
}

export interface CollectInput {
  actor: CustodyActor
  serialNumber: string
  reason: SerializedItemCollectionReason
}

export interface CollectFromSupervisorBulkInput {
  actor: CustodyActor
  serialNumbers: string[]
  reason: SerializedItemCollectionReason
  idempotencyRequestId?: string | null
}

export interface ReassignPromoterInput {
  actor: CustodyActor
  toPromoterStaffId: string
  serialNumbers: string[]
  idempotencyRequestId?: string | null
}

export interface ReassignSupervisorInput {
  actor: CustodyActor
  toSupervisorStaffId: string
  serialNumbers: string[]
  idempotencyRequestId?: string | null
}

export interface ChangeCategoryInput {
  actor: CustodyActor
  serialNumbers: string[]
  categoryId: string
  idempotencyRequestId?: string | null
  /**
   * Correction path: when true, SOLD SIMs are reclassified too (still WITHOUT
   * touching the sale — only categoryId changes). Off by default so the normal
   * warehouse flow keeps protecting items that already went out the door.
   */
  allowSold?: boolean
}

// ==========================================
// STATE MACHINE (SINGLE SOURCE OF TRUTH)
// ==========================================

type Transition =
  | { action: 'ASSIGN_TO_SUPERVISOR'; to: 'SUPERVISOR_HELD' }
  | { action: 'ASSIGN_TO_PROMOTER'; to: 'PROMOTER_PENDING' }
  // Bypass path (plan extension): OWNER/SUPERADMIN skips Supervisor and hands the SIM
  // directly to a Promoter. Distinguishable in the audit log by fromState=ADMIN_HELD.
  | { action: 'ASSIGN_TO_PROMOTER_DIRECT'; to: 'PROMOTER_PENDING' }
  | { action: 'ACCEPT'; to: 'PROMOTER_HELD' }
  | { action: 'REJECT'; to: 'PROMOTER_REJECTED' }
  | { action: 'COLLECT_FROM_PROMOTER'; to: 'SUPERVISOR_HELD' }
  | { action: 'COLLECT_FROM_SUPERVISOR'; to: 'ADMIN_HELD' }
  | { action: 'MARK_SOLD'; to: 'SOLD' }

const VALID_FROM_STATES: Record<Transition['action'], SerializedItemCustodyState[]> = {
  ASSIGN_TO_SUPERVISOR: ['ADMIN_HELD'],
  ASSIGN_TO_PROMOTER: ['SUPERVISOR_HELD'],
  ASSIGN_TO_PROMOTER_DIRECT: ['ADMIN_HELD'],
  ACCEPT: ['PROMOTER_PENDING'],
  REJECT: ['PROMOTER_PENDING'],
  COLLECT_FROM_PROMOTER: ['PROMOTER_PENDING', 'PROMOTER_HELD', 'PROMOTER_REJECTED'],
  COLLECT_FROM_SUPERVISOR: ['SUPERVISOR_HELD'],
  MARK_SOLD: ['PROMOTER_HELD'],
}

/**
 * Guard function: raises SimCustodyError if the transition is not valid
 * for the current state. Returns the new state otherwise.
 */
export function applyTransition(currentState: SerializedItemCustodyState, action: Transition['action']): Transition['to'] {
  const allowed = VALID_FROM_STATES[action]
  if (!allowed.includes(currentState)) {
    if (currentState === 'SOLD') throw new SimCustodyError('SIM_SOLD')
    if (action === 'COLLECT_FROM_SUPERVISOR') throw new SimCustodyError('HAS_DOWNSTREAM_CUSTODY')
    throw new SimCustodyError('INVALID_STATE')
  }
  switch (action) {
    case 'ASSIGN_TO_SUPERVISOR':
      return 'SUPERVISOR_HELD'
    case 'ASSIGN_TO_PROMOTER':
    case 'ASSIGN_TO_PROMOTER_DIRECT':
      return 'PROMOTER_PENDING'
    case 'ACCEPT':
      return 'PROMOTER_HELD'
    case 'REJECT':
      return 'PROMOTER_REJECTED'
    case 'COLLECT_FROM_PROMOTER':
      return 'SUPERVISOR_HELD'
    case 'COLLECT_FROM_SUPERVISOR':
      return 'ADMIN_HELD'
    case 'MARK_SOLD':
      return 'SOLD'
  }
}

const ACTION_TO_EVENT: Record<Transition['action'], SerializedItemCustodyEventType> = {
  ASSIGN_TO_SUPERVISOR: 'ASSIGNED_TO_SUPERVISOR',
  ASSIGN_TO_PROMOTER: 'ASSIGNED_TO_PROMOTER',
  // Reuses the ASSIGNED_TO_PROMOTER event type to avoid a Prisma enum migration;
  // the direct path is detectable in the timeline by `fromState = ADMIN_HELD`
  // and `fromStaffId = null` (no intermediate Supervisor).
  ASSIGN_TO_PROMOTER_DIRECT: 'ASSIGNED_TO_PROMOTER',
  ACCEPT: 'ACCEPTED_BY_PROMOTER',
  REJECT: 'REJECTED_BY_PROMOTER',
  COLLECT_FROM_PROMOTER: 'COLLECTED_FROM_PROMOTER',
  COLLECT_FROM_SUPERVISOR: 'COLLECTED_FROM_SUPERVISOR',
  MARK_SOLD: 'MARKED_SOLD',
}

// ==========================================
// SERVICE
// ==========================================

export class SimCustodyService {
  constructor(private db: PrismaClient = prisma) {}

  /**
   * Admin bulk-assigns SIMs to a Supervisor. Partial-success semantics: every
   * row processed in its own short transaction; failures reported per row.
   * Does NOT create items — only assigns existing (plan §1.1 policy).
   */
  async assignToSupervisor(input: AssignToSupervisorInput): Promise<BulkResult> {
    // `fallbackCategoryId` kept in the API shape for backward-compat but no
    // longer drives any validation. Pulled out intentionally so its absence
    // in future consumer payloads doesn't surface as a TS error.
    const { actor, supervisorStaffId, rows, idempotencyRequestId } = input
    await this.assertStaffBelongsToOrg(supervisorStaffId, actor.organizationId)
    const approvalEnforced = await this.isApprovalEnforced(actor.organizationId)

    const results: BulkResultRow[] = []
    for (const row of rows) {
      results.push(
        await this.processOneRow(row.serialNumber, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, row.serialNumber)
          if (!item) throw new SimCustodyError('NOT_FOUND')

          // Plan revisión UX: la categoría del SIM no se valida al asignar
          // (se conserva la categoría original del registro). El dialog usa
          // `fallbackCategoryId` solo como filtro de búsqueda en el tab
          // "Buscar"; no bloqueamos la asignación si el cliente omite el
          // campo o envía valores heterogéneos.
          if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          if (item.custodyState === 'SUPERVISOR_HELD' && item.assignedSupervisorId === supervisorStaffId) {
            // Idempotent inside a non-replayed call: already assigned to same supervisor → noop ok.
            return { event: ACTION_TO_EVENT.ASSIGN_TO_SUPERVISOR, item }
          }
          if (item.custodyState !== 'ADMIN_HELD') {
            // Surface WHO currently holds the SIM so OWNER doesn't have to guess
            // which Supervisor to chase down. Falls back silently when the FK
            // can't be resolved (cleared assignment race, deleted Staff, etc.).
            const detail = await this.formatCurrentHolderDetail(tx, item)
            throw new SimCustodyError('ALREADY_ASSIGNED', detail)
          }
          // Owner-approval distribution gate (root-cause fix 2026-06-04): un-approved
          // stock must NOT flow down the chain, or it dead-ends at the sale gate.
          // eSIMs are never flagged (the backfill excludes them), so no eSIM exemption
          // is needed here. ENFORCE-only, mirroring applyCustodyPrecheck.
          if (approvalEnforced && item.requiresOwnerApproval) {
            throw new SimCustodyError('REQUIRES_OWNER_APPROVAL')
          }

          const newState = applyTransition(item.custodyState, 'ASSIGN_TO_SUPERVISOR')
          const updated = await this.updateWithVersion(tx, item, {
            custodyState: newState,
            assignedSupervisorId: supervisorStaffId,
            assignedSupervisorAt: new Date(),
            assignedPromoterId: null,
            assignedPromoterAt: null,
            promoterAcceptedAt: null,
            promoterRejectedAt: null,
          })
          await this.writeEvent(tx, {
            item: updated,
            eventType: ACTION_TO_EVENT.ASSIGN_TO_SUPERVISOR,
            fromState: item.custodyState,
            toState: newState,
            fromStaffId: null,
            toStaffId: supervisorStaffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })
          return { event: ACTION_TO_EVENT.ASSIGN_TO_SUPERVISOR, item: updated }
        }),
      )
    }
    return buildSummary(results)
  }

  /**
   * Supervisor bulk-assigns to a Promoter. Only the owning supervisor may
   * transition items from SUPERVISOR_HELD → PROMOTER_PENDING.
   */
  async assignToPromoter(input: AssignToPromoterInput): Promise<BulkResult> {
    const { actor, promoterStaffId, serialNumbers, idempotencyRequestId } = input
    await this.assertStaffBelongsToOrg(promoterStaffId, actor.organizationId)
    const approvalEnforced = await this.isApprovalEnforced(actor.organizationId)

    const results: BulkResultRow[] = []
    for (const sn of serialNumbers) {
      results.push(
        await this.processOneRow(sn, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, sn)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          if (item.assignedSupervisorId !== actor.staffId) {
            throw new SimCustodyError('NOT_IN_YOUR_CUSTODY')
          }
          // Owner-approval distribution gate — see assignToSupervisor.
          if (approvalEnforced && item.requiresOwnerApproval) {
            throw new SimCustodyError('REQUIRES_OWNER_APPROVAL')
          }
          const newState = applyTransition(item.custodyState, 'ASSIGN_TO_PROMOTER')
          const updated = await this.updateWithVersion(tx, item, {
            custodyState: newState,
            assignedPromoterId: promoterStaffId,
            assignedPromoterAt: new Date(),
            promoterAcceptedAt: null,
            promoterRejectedAt: null,
          })
          await this.writeEvent(tx, {
            item: updated,
            eventType: ACTION_TO_EVENT.ASSIGN_TO_PROMOTER,
            fromState: item.custodyState,
            toState: newState,
            fromStaffId: actor.staffId,
            toStaffId: promoterStaffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })
          return { event: ACTION_TO_EVENT.ASSIGN_TO_PROMOTER, item: updated }
        }),
      )
    }

    // Post-commit notification (plan §1.8). Count ONLY rows whose transaction
    // committed successfully — pre-transaction increments could overcount if a
    // row passed ownership checks but failed at updateWithVersion (race) or
    // event persistence. Fire-and-forget; errors logged downstream.
    const committedCount = results.filter(r => r.status === 'ok').length
    if (committedCount > 0) {
      notifySimCustody({
        kind: 'ASSIGNED_TO_PROMOTER',
        targetStaffId: promoterStaffId,
        title: 'Mis SIMs',
        body: `Tienes ${committedCount} SIM${committedCount === 1 ? '' : 's'} pendiente${committedCount === 1 ? '' : 's'} de aceptar`,
        data: { route: 'MisSims', count: String(committedCount) },
      })
    }
    return buildSummary(results)
  }

  /**
   * Admin bypass: OWNER/SUPERADMIN assigns SIMs directly to a Promoter,
   * skipping the Supervisor step. Used for emergencies or exceptions where
   * the normal chain (Admin → Supervisor → Promoter) is impractical.
   *
   * Only valid from ADMIN_HELD. Does NOT set `assignedSupervisorId` — the
   * audit row carries `fromState=ADMIN_HELD` + `fromStaffId=null` so the
   * bypass is always traceable. If the SIM later returns to supervisor via
   * collect-from-promoter, the transition is legal (PROMOTER_* →
   * SUPERVISOR_HELD) because collectFromPromoter sets the supervisor = actor.
   *
   * Authorization is gated at the route layer via
   * `sim-custody:assign-to-promoter-direct` (OWNER + SUPERADMIN).
   */
  async assignToPromoterDirect(input: AssignToPromoterInput): Promise<BulkResult> {
    const { actor, promoterStaffId, serialNumbers, idempotencyRequestId } = input
    await this.assertStaffBelongsToOrg(promoterStaffId, actor.organizationId)
    const approvalEnforced = await this.isApprovalEnforced(actor.organizationId)

    const results: BulkResultRow[] = []
    for (const sn of serialNumbers) {
      results.push(
        await this.processOneRow(sn, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, sn)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          // Idempotent same-target noop: already assigned to same promoter.
          if (
            item.custodyState === 'PROMOTER_PENDING' &&
            item.assignedPromoterId === promoterStaffId &&
            item.assignedSupervisorId === null
          ) {
            return { event: ACTION_TO_EVENT.ASSIGN_TO_PROMOTER_DIRECT, item }
          }
          if (item.custodyState !== 'ADMIN_HELD') {
            const detail = await this.formatCurrentHolderDetail(tx, item)
            throw new SimCustodyError('ALREADY_ASSIGNED', detail)
          }
          // Owner-approval distribution gate — see assignToSupervisor.
          if (approvalEnforced && item.requiresOwnerApproval) {
            throw new SimCustodyError('REQUIRES_OWNER_APPROVAL')
          }

          const newState = applyTransition(item.custodyState, 'ASSIGN_TO_PROMOTER_DIRECT')
          const updated = await this.updateWithVersion(tx, item, {
            custodyState: newState,
            // Direct path: no Supervisor owns this SIM. Collect-from-promoter
            // will set assignedSupervisorId = actor when the chain resumes.
            assignedSupervisorId: null,
            assignedSupervisorAt: null,
            assignedPromoterId: promoterStaffId,
            assignedPromoterAt: new Date(),
            promoterAcceptedAt: null,
            promoterRejectedAt: null,
          })
          await this.writeEvent(tx, {
            item: updated,
            eventType: ACTION_TO_EVENT.ASSIGN_TO_PROMOTER_DIRECT,
            fromState: item.custodyState,
            toState: newState,
            fromStaffId: null, // bypass signal in timeline
            toStaffId: promoterStaffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })
          return { event: ACTION_TO_EVENT.ASSIGN_TO_PROMOTER_DIRECT, item: updated }
        }),
      )
    }

    const committedCount = results.filter(r => r.status === 'ok').length
    if (committedCount > 0) {
      notifySimCustody({
        kind: 'ASSIGNED_TO_PROMOTER',
        targetStaffId: promoterStaffId,
        title: 'Mis SIMs',
        body: `Tienes ${committedCount} SIM${committedCount === 1 ? '' : 's'} pendiente${committedCount === 1 ? '' : 's'} de aceptar`,
        data: { route: 'MisSims', count: String(committedCount) },
      })
    }
    return buildSummary(results)
  }

  /** TPV bulk-accept: promoter accepts N pending SIMs. */
  async accept(input: AcceptInput): Promise<BulkResult> {
    const { actor, serialNumbers, idempotencyRequestId, versionEsperada } = input
    const results: BulkResultRow[] = []
    for (const sn of serialNumbers) {
      results.push(
        await this.processOneRow(sn, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, sn)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.assignedPromoterId !== actor.staffId) {
            throw new SimCustodyError('NOT_IN_YOUR_CUSTODY')
          }
          if (item.custodyState === 'PROMOTER_HELD') throw new SimCustodyError('ALREADY_ACCEPTED')
          if (item.custodyState === 'PROMOTER_REJECTED') throw new SimCustodyError('ALREADY_REJECTED')
          const newState = applyTransition(item.custodyState, 'ACCEPT')
          exigirVersion(item, versionEsperada?.[sn])
          const updated = await this.updateWithVersion(tx, item, {
            custodyState: newState,
            promoterAcceptedAt: new Date(),
          })
          await this.writeEvent(tx, {
            item: updated,
            eventType: ACTION_TO_EVENT.ACCEPT,
            fromState: item.custodyState,
            toState: newState,
            fromStaffId: actor.staffId,
            toStaffId: actor.staffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })
          return { event: ACTION_TO_EVENT.ACCEPT, item: updated }
        }),
      )
    }
    return buildSummary(results)
  }

  /** TPV reject: promoter rejects ONE SIM (no bulk, no reason — plan §1.4). */
  async reject(input: RejectInput): Promise<{ custodyState: SerializedItemCustodyState }> {
    const { actor, serialNumber } = input
    const result = await this.db.$transaction(async tx => {
      const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
      if (!item) throw new SimCustodyError('NOT_FOUND')
      if (item.assignedPromoterId !== actor.staffId) {
        throw new SimCustodyError('NOT_IN_YOUR_CUSTODY')
      }
      if (item.custodyState === 'PROMOTER_REJECTED') throw new SimCustodyError('ALREADY_REJECTED')
      if (item.custodyState !== 'PROMOTER_PENDING') throw new SimCustodyError('INVALID_STATE')
      exigirVersion(item, input.versionEsperada)

      const newState = applyTransition(item.custodyState, 'REJECT')
      const updated = await this.updateWithVersion(tx, item, {
        custodyState: newState,
        promoterRejectedAt: new Date(),
      })
      await this.writeEvent(tx, {
        item: updated,
        eventType: ACTION_TO_EVENT.REJECT,
        fromState: item.custodyState,
        toState: newState,
        fromStaffId: actor.staffId,
        toStaffId: null,
        actorStaffId: actor.staffId,
      })
      return { custodyState: newState, supervisorStaffId: item.assignedSupervisorId }
    })

    // Plan §1.8 — notify the owning Supervisor so the red badge appears in
    // Dashboard immediately and they can recolectar.
    if (result.supervisorStaffId) {
      notifySimCustody({
        kind: 'REJECTED_ACKNOWLEDGED',
        targetStaffId: result.supervisorStaffId,
        title: 'SIM rechazado',
        body: 'Un Promotor rechazó un SIM. Debes recolectarlo.',
        data: { route: 'StockControl', serialNumber },
      })
    }

    return { custodyState: result.custodyState }
  }

  /**
   * Supervisor reclaims a SIM from the Promoter. Authorized when ANY of:
   *   1. actor is the owning supervisor (plan §1.7 — visibility ≠ authority),
   *   2. actor is elevated (OWNER / SUPERADMIN) — org-level recovery scenarios
   *      (Baja de promotor, SIM defectuoso, supervisor unavailable),
   *   3. custodia por tienda (Asana 1215516257822074, opción A): actor is an
   *      active encargado (MANAGER/ADMIN/OWNER StaffVenue) of the store the SIM
   *      was registered from — covers promoter self-registered SIMs that carry
   *      no assignedSupervisorId.
   * The audit log records the actual actor so every path is traceable.
   */
  async collectFromPromoter(input: CollectInput): Promise<{ custodyState: SerializedItemCustodyState }> {
    const { actor, serialNumber, reason } = input
    const elevated = actor.role === 'OWNER' || actor.role === 'SUPERADMIN'
    const result = await this.db.$transaction(async tx => {
      const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
      if (!item) throw new SimCustodyError('NOT_FOUND')
      if (!elevated && item.assignedSupervisorId !== actor.staffId) {
        // Custodia por tienda (Asana 1215516257822074, opción A): SIMs that the
        // promoter self-registered at the store (caja Walmart flow) carry no
        // assignedSupervisorId, so the strict owner check above made them
        // uncollectable by anyone below OWNER. Any active encargado
        // (MANAGER/ADMIN/OWNER) of the store the SIM was registered from may
        // collect it — the audit event still records the actual actor.
        const isVenueEncargado =
          item.registeredFromVenueId != null &&
          (await tx.staffVenue.findFirst({
            where: {
              staffId: actor.staffId,
              venueId: item.registeredFromVenueId,
              active: true,
              role: { in: ['MANAGER', 'ADMIN', 'OWNER'] },
            },
            select: { id: true },
          })) != null
        if (!isVenueEncargado) throw new SimCustodyError('NOT_IN_YOUR_CUSTODY')
      }
      if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')

      const newState = applyTransition(item.custodyState, 'COLLECT_FROM_PROMOTER')
      const prevPromoter = item.assignedPromoterId
      const updated = await this.updateWithVersion(tx, item, {
        custodyState: newState,
        assignedPromoterId: null,
        assignedPromoterAt: null,
        promoterAcceptedAt: null,
        promoterRejectedAt: null,
        // Self-registered SIMs have no supervisor: the collector becomes the
        // holder so the SIM lands in their "En almacén" instead of dropping out
        // of every supervisor view again. SIMs with a supervisor keep them
        // (existing elevated-collect behavior unchanged).
        ...(item.assignedSupervisorId == null ? { assignedSupervisorId: actor.staffId, assignedSupervisorAt: new Date() } : {}),
      })
      await this.writeEvent(tx, {
        item: updated,
        eventType: ACTION_TO_EVENT.COLLECT_FROM_PROMOTER,
        fromState: item.custodyState,
        toState: newState,
        fromStaffId: prevPromoter,
        toStaffId: actor.staffId,
        actorStaffId: actor.staffId,
        reason,
      })
      return { custodyState: newState, prevPromoter }
    })

    // Post-commit notification — wake the Promoter's TPV so the SIM disappears
    // from Mis SIMs immediately (plan §1.8). Fire-and-forget.
    if (result.prevPromoter) {
      notifySimCustody({
        kind: 'RECOLLECTED_FROM_PROMOTER',
        targetStaffId: result.prevPromoter,
        title: 'Mis SIMs',
        body: 'Tu Supervisor recolectó un SIM. Revisa tu lista.',
        data: { route: 'MisSims', serialNumber },
      })
    }

    return { custodyState: result.custodyState }
  }

  /** Admin reclaims from Supervisor — rejects with HAS_DOWNSTREAM_CUSTODY if promoter still holds. */
  async collectFromSupervisor(input: CollectInput): Promise<{ custodyState: SerializedItemCustodyState }> {
    const { actor, serialNumber, reason } = input
    return this.db.$transaction(async tx => {
      const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
      if (!item) throw new SimCustodyError('NOT_FOUND')
      if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')

      const updated = await this.collectItemFromSupervisor(tx, item, actor, reason)
      return { custodyState: updated.custodyState }
    })
  }

  /**
   * Admin bulk-collects SIMs from their Supervisors back to the admin warehouse
   * (Asana 1219467533602693). Partial-success semantics, one short transaction
   * per SIM — same contract as reassignSupervisor.
   *
   * Scope decision (Isaac, 16-oct-2026, "opción A"): ONLY SUPERVISOR_HELD SIMs
   * move. A SIM a promoter carries is rejected with HAS_DOWNSTREAM_CUSTODY
   * ("recolecta primero del Promotor") — it is physically in the street, and
   * pulling it here would make it vanish from the promoter's TPV unnoticed.
   *
   * Per-SIM:
   *   - NOT_FOUND / SIM_SOLD as in the single-SIM path
   *   - Idempotent no-op if already ADMIN_HELD (status: ok, no write, no event),
   *     so pasting the same list twice does not turn the second pass red
   *   - PROMOTER_* → HAS_DOWNSTREAM_CUSTODY (via applyTransition)
   *
   * Authorization is gated at the route layer (`sim-custody:collect-from-supervisor`).
   */
  async collectFromSupervisorBulk(input: CollectFromSupervisorBulkInput): Promise<BulkResult> {
    const { actor, serialNumbers, reason, idempotencyRequestId } = input
    const results: BulkResultRow[] = []
    for (const serialNumber of serialNumbers) {
      results.push(
        await this.processOneRow(serialNumber, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.status === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          if (item.custodyState === 'ADMIN_HELD') return { event: ACTION_TO_EVENT.COLLECT_FROM_SUPERVISOR, item }

          const updated = await this.collectItemFromSupervisor(tx, item, actor, reason, idempotencyRequestId)
          return { event: ACTION_TO_EVENT.COLLECT_FROM_SUPERVISOR, item: updated }
        }),
      )
    }
    return buildSummary(results)
  }

  /** SUPERVISOR_HELD → ADMIN_HELD for an already-loaded item, plus its custody event. */
  private async collectItemFromSupervisor(
    tx: Prisma.TransactionClient,
    item: SerializedItem,
    actor: CustodyActor,
    reason: SerializedItemCollectionReason,
    idempotencyRequestId?: string | null,
  ): Promise<SerializedItem> {
    const newState = applyTransition(item.custodyState, 'COLLECT_FROM_SUPERVISOR')
    const updated = await this.updateWithVersion(tx, item, {
      custodyState: newState,
      assignedSupervisorId: null,
      assignedSupervisorAt: null,
    })
    await this.writeEvent(tx, {
      item: updated,
      eventType: ACTION_TO_EVENT.COLLECT_FROM_SUPERVISOR,
      fromState: item.custodyState,
      toState: newState,
      fromStaffId: item.assignedSupervisorId,
      toStaffId: actor.staffId,
      actorStaffId: actor.staffId,
      reason,
      idempotencyRequestId,
    })
    return updated
  }

  /**
   * Admin override: reassigns a PROMOTER_HELD or PROMOTER_PENDING SIM from one
   * promotor to another without requiring supervisor involvement.
   *
   * Validates that `toPromoterStaffId` is an active WAITER/CASHIER in the actor's
   * org before the loop; if not, all rows immediately return PROMOTER_NOT_FOUND.
   *
   * Per-SIM in a transaction with the version lock:
   *   - SIM_SOLD if item.status === 'SOLD' || item.custodyState === 'SOLD'
   *   - NOT_IN_PROMOTER_STATE if custodyState is not PROMOTER_HELD/PROMOTER_PENDING
   *   - Idempotent no-op if already on target promotor (status: ok)
   *   - Otherwise: update assignedPromoterId + assignedPromoterAt, stamp
   *     promoterAcceptedAt when custodyState is PROMOTER_HELD, KEEP custodyState,
   *     bump custodyVersion, and write a REASSIGNED_PROMOTER_TO_PROMOTER event.
   *
   * Authorization is gated at the route layer (OWNER / SUPERADMIN).
   */
  async reassignPromoter(input: ReassignPromoterInput): Promise<BulkResult> {
    const { actor, toPromoterStaffId, serialNumbers, idempotencyRequestId } = input

    // Validate target promotor is an active WAITER/CASHIER in the actor's org.
    // Checked once before the loop — a bad target fails ALL rows upfront.
    const isPromoter = await this.db.staffVenue.findFirst({
      where: {
        staffId: toPromoterStaffId,
        active: true,
        role: { in: ['WAITER', 'CASHIER'] },
        venue: { organizationId: actor.organizationId },
      },
      select: { id: true },
    })

    if (!isPromoter) {
      const error = new SimCustodyError('PROMOTER_NOT_FOUND')
      const results: BulkResultRow[] = serialNumbers.map(serialNumber => ({
        serialNumber,
        status: 'error' as const,
        code: error.code,
        message: error.message,
      }))
      return buildSummary(results)
    }

    const results: BulkResultRow[] = []
    for (const serialNumber of serialNumbers) {
      results.push(
        await this.processOneRow(serialNumber, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.status === 'SOLD' || item.custodyState === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          if (item.custodyState !== 'PROMOTER_HELD' && item.custodyState !== 'PROMOTER_PENDING') {
            throw new SimCustodyError('NOT_IN_PROMOTER_STATE')
          }
          // Idempotent: already on target promotor — no state change, no event.
          if (item.assignedPromoterId === toPromoterStaffId) {
            return { event: 'REASSIGNED_PROMOTER_TO_PROMOTER' as SerializedItemCustodyEventType, item }
          }

          const updated = await this.updateWithVersion(tx, item, {
            custodyState: item.custodyState, // KEEP current state
            assignedPromoterId: toPromoterStaffId,
            assignedPromoterAt: new Date(),
            // When PROMOTER_HELD the previous promotor had already accepted;
            // stamp acceptance for the new holder so the timeline is accurate.
            ...(item.custodyState === 'PROMOTER_HELD' ? { promoterAcceptedAt: new Date() } : {}),
          })

          await this.writeEvent(tx, {
            item: updated,
            eventType: 'REASSIGNED_PROMOTER_TO_PROMOTER',
            fromState: item.custodyState,
            toState: item.custodyState,
            fromStaffId: item.assignedPromoterId,
            toStaffId: toPromoterStaffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })

          return { event: 'REASSIGNED_PROMOTER_TO_PROMOTER' as SerializedItemCustodyEventType, item: updated }
        }),
      )
    }

    return buildSummary(results)
  }

  /**
   * Admin override: moves a SUPERVISOR_HELD SIM from one supervisor to another.
   *
   * Mirror of `reassignPromoter` one level up the chain. Before this existed the
   * only path was collect-from-supervisor (SINGLE serial) + assign-to-supervisor,
   * which meant N manual operations and a timeline that claimed a collection that
   * never physically happened.
   *
   * SCOPE (founder decision, Asana 1217743599033198 — "Opción A"): ONLY
   * SUPERVISOR_HELD is eligible. A SIM a promoter already carries keeps its old
   * supervisor; collect it from the promoter first. Widening this later would
   * silently re-point SIMs that are physically out on the street, so it is a
   * deliberate product decision, not an oversight.
   *
   * Validates that `toSupervisorStaffId` is an active MANAGER in the actor's org
   * before the loop — the same role the dashboard's Supervisor dropdown offers
   * (`useOrgStaffByRole(orgId, 'MANAGER')`), so the UI can never propose a target
   * the backend rejects. A bad target fails ALL rows upfront.
   *
   * Per-SIM in a transaction with the version lock:
   *   - NOT_FOUND if the serial does not resolve in this org
   *   - SIM_SOLD if item.status === 'SOLD' || item.custodyState === 'SOLD'
   *   - NOT_IN_SUPERVISOR_STATE if custodyState !== 'SUPERVISOR_HELD'
   *   - Idempotent no-op if already on the target supervisor (status: ok, no event)
   *   - Otherwise: update assignedSupervisorId + assignedSupervisorAt, KEEP
   *     custodyState, leave every promoter column untouched, bump custodyVersion,
   *     and write a REASSIGNED_SUPERVISOR_TO_SUPERVISOR event.
   *
   * Authorization is gated at the route layer (`sim-custody:reassign-supervisor`,
   * OWNER / ADMIN; SUPERADMIN inherits via `*:*`).
   */
  async reassignSupervisor(input: ReassignSupervisorInput): Promise<BulkResult> {
    const { actor, toSupervisorStaffId, serialNumbers, idempotencyRequestId } = input

    // Validate the target supervisor is an active MANAGER in the actor's org.
    // Checked once before the loop — a bad target fails ALL rows upfront.
    const isSupervisor = await this.db.staffVenue.findFirst({
      where: {
        staffId: toSupervisorStaffId,
        active: true,
        role: 'MANAGER',
        venue: { organizationId: actor.organizationId },
      },
      select: { id: true },
    })

    if (!isSupervisor) {
      const error = new SimCustodyError('SUPERVISOR_NOT_FOUND')
      const results: BulkResultRow[] = serialNumbers.map(serialNumber => ({
        serialNumber,
        status: 'error' as const,
        code: error.code,
        message: error.message,
      }))
      return buildSummary(results)
    }

    const results: BulkResultRow[] = []
    for (const serialNumber of serialNumbers) {
      results.push(
        await this.processOneRow(serialNumber, async tx => {
          const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
          if (!item) throw new SimCustodyError('NOT_FOUND')
          if (item.status === 'SOLD' || item.custodyState === 'SOLD') throw new SimCustodyError('SIM_SOLD')
          if (item.custodyState !== 'SUPERVISOR_HELD') throw new SimCustodyError('NOT_IN_SUPERVISOR_STATE')
          // Idempotent: already on the target supervisor — no write, no event.
          if (item.assignedSupervisorId === toSupervisorStaffId) {
            return { event: 'REASSIGNED_SUPERVISOR_TO_SUPERVISOR' as SerializedItemCustodyEventType, item }
          }

          const updated = await this.updateWithVersion(tx, item, {
            custodyState: item.custodyState, // KEEP current state — this is a handoff, not a chain transition
            assignedSupervisorId: toSupervisorStaffId,
            assignedSupervisorAt: new Date(),
            // Promoter columns are deliberately omitted: updateWithVersion preserves
            // the row's current value for any key absent from the patch.
          })

          await this.writeEvent(tx, {
            item: updated,
            eventType: 'REASSIGNED_SUPERVISOR_TO_SUPERVISOR',
            fromState: item.custodyState,
            toState: item.custodyState,
            fromStaffId: item.assignedSupervisorId,
            toStaffId: toSupervisorStaffId,
            actorStaffId: actor.staffId,
            idempotencyRequestId,
          })

          return { event: 'REASSIGNED_SUPERVISOR_TO_SUPERVISOR' as SerializedItemCustodyEventType, item: updated }
        }),
      )
    }

    return buildSummary(results)
  }

  /**
   * Admin bulk reclassification: moves SIMs from one ItemCategory to another
   * without touching the custody chain (no custody event, no state transition).
   * Partial-success semantics — each row processed in its own short transaction.
   *
   * Validates that `categoryId` exists and belongs to the actor's org before
   * entering the per-row loop; if not, all rows immediately return
   * CATEGORY_NOT_FOUND.
   *
   * Per-SIM:
   *   - NOT_FOUND if the serial cannot be resolved in this org.
   *   - SIM_SOLD if item.status === 'SOLD' AND input.allowSold !== true. When
   *     allowSold is true, sold SIMs are reclassified too (correction path) —
   *     still only categoryId is written, the sale is never touched.
   *   - Idempotent no-op if item.categoryId === categoryId (status: ok).
   *   - Otherwise: updateMany with (id, categoryId) as the optimistic lock;
   *     VERSION_CONFLICT if count !== 1 (concurrent update won the race).
   *
   * Audit: ActivityLog only (no SerializedItemCustodyEvent — category change
   * is not a custody transfer). Fire-and-forget void logAction(...), fired
   * AFTER the per-row tx commits (never inside it — a rollback must not leave a
   * phantom audit row; see .claude/rules/critical-warnings.md).
   *
   * Authorization is gated at the route layer (OWNER / SUPERADMIN).
   */
  async changeCategory(input: ChangeCategoryInput): Promise<BulkResult> {
    const { actor, serialNumbers, categoryId, allowSold = false } = input

    // Load the org's categories once into an id→name map. Serves two purposes:
    //   1. Validate the target category exists & belongs to the actor's org
    //      (checked once before the loop — an invalid target fails ALL rows).
    //   2. Resolve fromCategoryName/toCategoryName for the audit log without a
    //      per-row lookup (category counts are tiny — a handful per org).
    const categories = await this.db.itemCategory.findMany({
      where: {
        OR: [{ organizationId: actor.organizationId }, { venue: { organizationId: actor.organizationId } }],
      },
      select: { id: true, name: true },
    })
    const categoryNameById = new Map(categories.map(c => [c.id, c.name]))

    if (!categoryNameById.has(categoryId)) {
      const error = new SimCustodyError('CATEGORY_NOT_FOUND')
      const results: BulkResultRow[] = serialNumbers.map(serialNumber => ({
        serialNumber,
        status: 'error' as const,
        code: error.code,
        message: error.message,
      }))
      return buildSummary(results)
    }
    const toCategoryName = categoryNameById.get(categoryId) ?? null

    // Audit payload captured per row (see loop).
    type CategoryChangeAudit = {
      entityId: string
      venueId: string | null
      serialNumber: string
      fromCategoryId: string
      fromCategoryName: string | null
      wasSold: boolean
    }

    const results: BulkResultRow[] = []
    for (const serialNumber of serialNumbers) {
      // Per-row audit capture: set inside the tx ONLY when a real category
      // change committed. logAction is then fired AFTER processOneRow resolves
      // (i.e. AFTER the tx commits) so a rollback can't leave a phantom audit
      // row — see .claude/rules/critical-warnings.md ("logAction OUTSIDE tx").
      //
      // Held in a box (object property) rather than a bare `let`: the assignment
      // happens inside the processOneRow closure, which TS control-flow analysis
      // doesn't track for a local — it would keep the outer var narrowed to its
      // `null` initializer and collapse the guard below to `never`. Reading a
      // property after a function call resets to the declared union instead.
      const auditBox: { current: CategoryChangeAudit | null } = { current: null }

      const row = await this.processOneRow(serialNumber, async tx => {
        const item = await this.findOrgItem(tx, actor.organizationId, serialNumber)
        if (!item) throw new SimCustodyError('NOT_FOUND')
        // Sold SIMs are blocked in the normal flow; the correction path
        // (allowSold) reclassifies them too — categoryId only, sale untouched.
        if (item.status === 'SOLD' && !allowSold) throw new SimCustodyError('SIM_SOLD')

        // Idempotent: already in target category — no update, no audit.
        if (item.categoryId === categoryId) {
          return { item }
        }

        const fromCategoryId = item.categoryId
        const upd = await tx.serializedItem.updateMany({
          where: { id: item.id, categoryId: item.categoryId },
          data: { categoryId },
        })
        if (upd.count !== 1) throw new SimCustodyError('VERSION_CONFLICT')

        auditBox.current = {
          entityId: item.id,
          venueId: item.sellingVenueId ?? item.registeredFromVenueId ?? item.venueId ?? null,
          serialNumber: item.serialNumber,
          fromCategoryId,
          fromCategoryName: categoryNameById.get(fromCategoryId) ?? null,
          wasSold: item.status === 'SOLD',
        }
        return { item }
      })
      results.push(row)

      // Audit: ActivityLog only (category change is NOT a custody event).
      // Fire-and-forget, OUTSIDE the transaction; only when a real change
      // committed (auditBox.current stays null for NOT_FOUND/SIM_SOLD/idempotent rows).
      const committedAudit = auditBox.current
      if (row.status === 'ok' && committedAudit) {
        void logAction({
          staffId: actor.staffId,
          venueId: committedAudit.venueId,
          action: 'SERIALIZED_ITEM_CATEGORY_CHANGED',
          entity: 'SerializedItem',
          entityId: committedAudit.entityId,
          data: {
            serialNumber: committedAudit.serialNumber,
            fromCategoryId: committedAudit.fromCategoryId,
            fromCategoryName: committedAudit.fromCategoryName,
            toCategoryId: categoryId,
            toCategoryName,
            wasSold: committedAudit.wasSold,
          },
        })
      }
    }

    return buildSummary(results)
  }

  /**
   * Lists SIMs visible to the current promoter on TPV.
   * Filters to (PROMOTER_PENDING | PROMOTER_HELD | SOLD).
   * Excludes PROMOTER_REJECTED (no longer belongs to the promoter).
   *
   * For SOLD SIMs we also surface the back-office documentation review status
   * (SaleVerification) so the TPV "Mis SIMs" badge can match the dashboard
   * ("Revisar" when the proof-of-sale was rejected, "En revisión" while pending).
   * SerializedItem and SaleVerification are otherwise fully decoupled — this is a
   * read-only join, it does NOT change custody/sale state. The join mirrors
   * GET /serialized-inventory/my-sales (tpv.routes.ts): pick the most recent
   * payment that has a verification. Fields are nullable for backwards compat with
   * older TPV clients (they simply ignore them) and for non-serialized venues.
   */
  async listMySims(actor: CustodyActor) {
    const items = await this.db.serializedItem.findMany({
      where: {
        organizationId: actor.organizationId,
        assignedPromoterId: actor.staffId,
        custodyState: { in: ['PROMOTER_PENDING', 'PROMOTER_HELD', 'SOLD'] },
      },
      include: {
        category: { select: { id: true, name: true, suggestedPrice: true } },
        orderItem: {
          select: {
            order: {
              select: {
                payments: {
                  select: {
                    id: true,
                    saleVerification: {
                      select: {
                        id: true,
                        status: true,
                        rejectionReasons: true,
                        reviewNotes: true,
                        reviewedAt: true,
                        createdAt: true,
                      },
                    },
                  },
                  orderBy: { createdAt: 'desc' },
                },
              },
            },
          },
        },
      },
      orderBy: [{ promoterAcceptedAt: 'asc' }, { assignedPromoterAt: 'asc' }],
    })

    return items.map(item => {
      const { orderItem, ...rest } = item
      const paymentWithVerification = orderItem?.order?.payments?.find(p => p.saleVerification != null) ?? null
      const verification = paymentWithVerification?.saleVerification ?? null
      return {
        ...rest,
        // Back-office documentation review (nullable — no payment yet / non-serialized venue / legacy client)
        paymentId: paymentWithVerification?.id ?? null,
        verificationId: verification?.id ?? null,
        verificationStatus: verification?.status ?? null,
        rejectionReasons: verification?.rejectionReasons ?? null,
        reviewNotes: verification?.reviewNotes ?? null,
        reviewedAt: verification?.reviewedAt ?? null,
        // La hora REAL de la venta (la verificación guarda la del celular, aunque haya subido después sin red; `soldAt` es la
        // de subida). La app de campo agrupa «Mis ventas» por mes con ésta (Codex 26-nov r3 #8). Campo nuevo y opcional.
        saleAt: verification?.createdAt ?? null,
      }
    })
  }

  // ==========================================
  // HELPERS
  // ==========================================

  /**
   * Atomic update that bumps custodyVersion. Throws VERSION_CONFLICT if the
   * row changed between read and write.
   *
   * Implementation uses a single fixed-shape `$executeRaw` call (no
   * `Prisma.join` over a dynamic array). The previous implementation built
   * a variable `SET` list with tagged-template nesting which, under bulk
   * (100+ rows per request) was triggering Postgres `stack depth limit
   * exceeded` from accumulated prepared-statement plans.
   *
   * The WHERE also pins `status` and `custodyState` to what the caller read: some writers change
   * them WITHOUT bumping custodyVersion (markAsSold), and the version alone let a custody move
   * overwrite a SIM sold in between (SOLD + ADMIN_HELD — Codex, 18-oct-2026).
   *
   * Behavior: ALWAYS sets all 7 custody columns — caller passes null
   * explicitly when it wants to clear one. Drops dead-code COALESCE sentinel
   * paths. Also merges the post-update read by using `RETURNING *` via a
   * Prisma raw query so we save one round-trip per row.
   */
  private async updateWithVersion(
    tx: Prisma.TransactionClient,
    item: SerializedItem,
    patch: {
      custodyState: SerializedItemCustodyState
      assignedSupervisorId?: string | null
      assignedSupervisorAt?: Date | null
      assignedPromoterId?: string | null
      assignedPromoterAt?: Date | null
      promoterAcceptedAt?: Date | null
      promoterRejectedAt?: Date | null
    },
  ): Promise<SerializedItem> {
    // Normalise: when a key is missing from patch, preserve current row value.
    // When explicitly null, clear the column. When set, write the value.
    const assignedSupervisorId = 'assignedSupervisorId' in patch ? patch.assignedSupervisorId : item.assignedSupervisorId
    const assignedSupervisorAt = 'assignedSupervisorAt' in patch ? patch.assignedSupervisorAt : item.assignedSupervisorAt
    const assignedPromoterId = 'assignedPromoterId' in patch ? patch.assignedPromoterId : item.assignedPromoterId
    const assignedPromoterAt = 'assignedPromoterAt' in patch ? patch.assignedPromoterAt : item.assignedPromoterAt
    const promoterAcceptedAt = 'promoterAcceptedAt' in patch ? patch.promoterAcceptedAt : item.promoterAcceptedAt
    const promoterRejectedAt = 'promoterRejectedAt' in patch ? patch.promoterRejectedAt : item.promoterRejectedAt

    // The dates go through utcTsOrNull: bound bare, a Date reaches Postgres as timestamptz and is
    // written into the `timestamp` column converted to the SESSION zone — six hours early, and
    // compounding on every transition that preserves the previous value.
    const rows = await tx.$queryRaw<SerializedItem[]>`
      UPDATE "SerializedItem"
         SET "custodyState"         = ${patch.custodyState}::"SerializedItemCustodyState",
             "assignedSupervisorId" = ${assignedSupervisorId},
             "assignedSupervisorAt" = ${utcTsOrNull(assignedSupervisorAt)},
             "assignedPromoterId"   = ${assignedPromoterId},
             "assignedPromoterAt"   = ${utcTsOrNull(assignedPromoterAt)},
             "promoterAcceptedAt"   = ${utcTsOrNull(promoterAcceptedAt)},
             "promoterRejectedAt"   = ${utcTsOrNull(promoterRejectedAt)},
             "custodyVersion"       = "custodyVersion" + 1
       WHERE "id" = ${item.id}
         AND "custodyVersion" = ${item.custodyVersion}
         AND "status" = ${item.status}::"SerializedItemStatus"
         AND "custodyState" = ${item.custodyState}::"SerializedItemCustodyState"
       RETURNING *
    `
    if (rows.length === 0) throw new SimCustodyError('VERSION_CONFLICT')
    return rows[0]
  }

  private async writeEvent(
    tx: Prisma.TransactionClient,
    e: {
      item: SerializedItem
      eventType: SerializedItemCustodyEventType
      fromState: SerializedItemCustodyState | null
      toState: SerializedItemCustodyState
      fromStaffId: string | null
      toStaffId: string | null
      actorStaffId: string
      reason?: SerializedItemCollectionReason
      idempotencyRequestId?: string | null
    },
  ): Promise<string> {
    const row = await tx.serializedItemCustodyEvent.create({
      data: {
        serializedItemId: e.item.id,
        serialNumber: e.item.serialNumber,
        eventType: e.eventType,
        fromState: e.fromState,
        toState: e.toState,
        fromStaffId: e.fromStaffId,
        toStaffId: e.toStaffId,
        actorStaffId: e.actorStaffId,
        reason: e.reason,
        idempotencyRequestId: e.idempotencyRequestId ?? null,
      },
      select: { id: true },
    })

    // Dual-write to ActivityLog so the owner per-venue audit screen (which reads
    // ActivityLog, filtered by venueId) can see the full SIM custody chain.
    // Org-level items have venueId=null, so we prefer the selling/registration
    // venue to keep these events visible on a venue-scoped audit view.
    void logAction({
      staffId: e.actorStaffId ?? null,
      // Without the org, a SIM with no store at all (venueId null) never shows in the org audit log.
      organizationId: e.item.organizationId ?? null,
      venueId: e.item.sellingVenueId ?? e.item.registeredFromVenueId ?? e.item.venueId ?? null,
      action: `SIM_CUSTODY_${String(e.eventType)}`,
      entity: 'SerializedItem',
      entityId: e.item.id,
      data: {
        serialNumber: e.item.serialNumber,
        fromState: e.fromState,
        toState: e.toState,
        fromStaffId: e.fromStaffId,
        toStaffId: e.toStaffId,
        reason: e.reason ?? undefined,
      },
    })

    return row.id
  }

  /**
   * Looks up a serialized item at the org scope. Falls back to venue-scoped
   * lookup (legacy items pre-org-level). Enforces tenant isolation.
   */
  private async findOrgItem(
    tx: Prisma.TransactionClient | PrismaClient,
    organizationId: string,
    serialNumber: string,
  ): Promise<SerializedItem | null> {
    // ICCIDs/barcodes are case-insensitive by spec — the dashboard search
    // (itemCategory.dashboard.service.ts:451) already uses `mode: 'insensitive'`,
    // so a SIM stored as `...082F` must match input `...082f` here too, otherwise
    // the user sees a SIM in the search and gets NOT_FOUND on assign.
    const orgItem = await tx.serializedItem.findFirst({
      where: {
        organizationId,
        serialNumber: mismoNombre(serialNumber),
      },
    })
    if (orgItem) return orgItem

    // Legacy venue-scoped items: find by org via venue relation.
    const venueItem = await tx.serializedItem.findFirst({
      where: {
        serialNumber: mismoNombre(serialNumber),
        venue: { organizationId },
      },
    })
    return venueItem
  }

  /**
   * Whether the owner-approval gate is active for this org. Mirrors
   * SimRegistrationService.isApprovalModeEnabled and the sale-time hard block in
   * applyCustodyPrecheck: the approval feature + the distribution gate share one
   * switch — `simCustodyEnforcementMode === 'ENFORCE'`.
   */
  private async isApprovalEnforced(organizationId: string): Promise<boolean> {
    const org = await this.db.organization.findUnique({
      where: { id: organizationId },
      select: { simCustodyEnforcementMode: true },
    })
    return org?.simCustodyEnforcementMode === 'ENFORCE'
  }

  private async assertStaffBelongsToOrg(staffId: string, organizationId: string): Promise<void> {
    const membership = await this.db.staffOrganization.findFirst({
      where: { staffId, organizationId },
      select: { id: true },
    })
    if (!membership) throw new SimCustodyError('TENANT_MISMATCH')
  }

  /**
   * Builds a "Custodiado por <Nombre>." sentence for an ALREADY_ASSIGNED error
   * so the OWNER knows which person to chase. Returns undefined when the
   * holder can't be resolved — the base error message remains useful on its own.
   */
  private async formatCurrentHolderDetail(
    tx: Prisma.TransactionClient,
    item: Pick<SerializedItem, 'assignedSupervisorId' | 'assignedPromoterId'>,
  ): Promise<string | undefined> {
    const holderId = item.assignedSupervisorId ?? item.assignedPromoterId
    if (!holderId) return undefined
    const staff = await tx.staff.findUnique({
      where: { id: holderId },
      select: { firstName: true, lastName: true },
    })
    if (!staff) return undefined
    const fullName = `${staff.firstName ?? ''} ${staff.lastName ?? ''}`.trim()
    return fullName ? `Custodiado por ${fullName}.` : undefined
  }

  /**
   * Wraps a single-row handler in a transaction + maps SimCustodyError to a BulkResultRow.
   * Other errors (Prisma validation, DB outage) bubble up — handled by controller.
   */
  private async processOneRow(
    serialNumber: string,
    handler: (tx: Prisma.TransactionClient) => Promise<{ event?: SerializedItemCustodyEventType; item: SerializedItem }>,
  ): Promise<BulkResultRow> {
    try {
      const { event } = await this.db.$transaction(handler)
      return { serialNumber, status: 'ok', event }
    } catch (err) {
      if (err instanceof SimCustodyError) {
        return {
          serialNumber,
          status: 'error',
          code: err.code,
          message: err.message,
        }
      }
      throw err
    }
  }
}

/**
 * App de campo (Codex C3): the decision the caller made was about the assignment at `esperada`; after a collect + reassign the
 * version moved, so it does not apply to the new one. Runs inside the transaction, after the «already done» checks (a repeat of
 * the caller's own applied decision is still recognized) and before the write (whose CAS pins this same version).
 */
function exigirVersion(item: SerializedItem, esperada: number | undefined): void {
  if (esperada !== undefined && item.custodyVersion !== esperada) throw new SimCustodyError('ASIGNACION_CAMBIO')
}

function buildSummary(results: BulkResultRow[]): BulkResult {
  const succeeded = results.filter(r => r.status === 'ok').length
  return {
    summary: { total: results.length, succeeded, failed: results.length - succeeded },
    results,
  }
}

export const simCustodyService = new SimCustodyService()
