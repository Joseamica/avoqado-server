/**
 * The CRM from the MCP (spec 2026-10-30 §5.8, plan task 10): the founder's Claude routine (`seguimiento-prospectos`)
 * writes WhatsApp prospects and their follow-ups here instead of HubSpot.
 *
 * 🔴 SUPERADMIN only, three times over: `server.ts` registers them only for a SUPERADMIN connection, this file registers
 * nothing otherwise, and every handler checks again — then asks `getCrmAccess` for the same keys the CRM screens ask
 * for. Holding `crm:*` never widens `scope.isSuperAdmin`. Free catalog only: they are NOT in `directory/catalog.ts`.
 *
 * Everything goes through the CRM services (they check the scope, lock the row and write the timeline). What is added
 * here: one business per person on WhatsApp (ruling 38), a note only for a message the CRM has not seen (44), empty
 * fields filled and never overwritten (45), «sólo avanza» except to «Perdido» (46), reasons resolved by name, and writes
 * that a re-run of the routine does not repeat.
 *
 * Email (phase 2, plan task 8): three READ-ONLY tools: the templates, the status of the campaigns, and who one did not reach. Sending a campaign or an
 * email is NOT here on purpose — it is mass and cannot be undone, so only a person does it, from the screens.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { ForbiddenError } from '@/errors/AppError'
import type { CrmKey } from '@/lib/permissions'
import { ACTIVITY_TYPES } from '@/schemas/crm.schema'
import { getCrmAccess, hasCrmKey, scopeWhere, type CrmAccess } from '@/services/crm/access.service'
import {
  addNote,
  findDuplicates,
  getInitialStage,
  getPending,
  listAccounts,
  listContacts,
  listLostReasons,
  listStages,
  lose,
  moveStage,
  type AccountRow,
  type MiActividad,
  type Pending,
} from '@/services/crm/accounts.service'
import { addActivity } from '@/services/crm/activities.service'
import {
  ESTADOS,
  INGRESOS,
  MOTIVOS_DEL_ALTA,
  NIVELES,
  PISTAS_DE_INGRESO,
  USA,
  type Condicion,
  type Estado,
  type Nivel,
  type Usa,
} from '@/services/crm/clientCodes'
import { listClients } from '@/services/crm/clients.service'
import { getCampaign, listCampaigns, listDeliveries } from '@/services/crm/email/campaigns.service'
import { listTemplates } from '@/services/crm/email/templates.service'
import { deleteAccount, ErasedIdentityError, sameName } from '@/services/crm/erase.service'
import { addContact, removeContact, updateAccount, updateContact, type PersonaVista } from '@/services/crm/ficha.service'
import { accountForTx } from '@/services/crm/inbound.service'
import { getReports } from '@/services/crm/reports.service'
import { addEvent } from '@/services/crm/timeline.service'
import { getThread, listChats } from '@/services/crm/whatsapp.service'
import { DEFAULT_TIMEZONE, formatInVenueTimezone, venueStartOfDay } from '@/utils/datetime'
import { canonicalPhoneE164 } from '@/utils/phone'
import prisma from '@/utils/prismaClient'
import { auditMcpWrite } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import type { McpScope } from '../scope'
import { yaCambio } from '../loQueSeVio'
import { text } from '../respond'

const WHATSAPP = 'WHATSAPP'
const FIND_CAP = 20
const SOLO_AVOQADO = 'Sólo el equipo de Avoqado puede usar el CRM de ventas.'
const GANAR = 'Para ganarlo usa la ficha en el SUPERADMIN: pide ligar su negocio de Avoqado.'
const VOLVIO = 'Volvió a escribir por WhatsApp'
const SOLO = 'Sólo para el equipo de Avoqado.'
/** How far ahead of our clock a message's date may be (another device's clock) and still count as a message. */
const FUTURE_SKEW_MS = 5 * 60_000

/** Mexico City, like every date of the CRM. */
const fecha = (date: Date | null, format = 'yyyy-MM-dd HH:mm') => (date ? formatInVenueTimezone(date, DEFAULT_TIMEZONE, format) : null)

/** For matching a name the routine typed: no accents, no capitals, single spaces. */
const normal = (value: string) =>
  value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

/** The one item with that name, or null when none or several match: resolve, never guess. */
function porNombre<T extends { name: string }>(items: T[], name: string | undefined): T | null {
  if (!name) return null
  const matches = items.filter(item => normal(item.name) === normal(name))
  return matches.length === 1 ? matches[0] : null
}

// ── «Clientes» (C1): lo que el SUPERADMIN pinta, dicho en texto ─────────────────────────────────────────────────────

const USA_TEXTO: Record<Usa, string> = {
  AMBOS: 'Terminal y POS',
  TERMINAL: 'Sólo terminal',
  POS: 'Sólo POS',
  NO_IDENTIFICADO: 'Vendió · aparato no identificado (30 días)',
  NINGUNO: 'Sin ventas en 30 días',
}
const CONDICION_TEXTO: Record<Condicion, string> = {
  PAGADO: 'pagado',
  CAMPANA: 'campaña',
  POR_RENOVAR: 'en sus 3 días para renovar',
  PRUEBA_CON_TARJETA: 'prueba con tarjeta',
  PRUEBA_SIN_TARJETA: 'prueba sin tarjeta',
  CORTESIA: 'cortesía',
  PRORROGA: 'prórroga',
  DE_ANTES: 'cliente de antes',
  GRATIS: 'gratis',
}
const NIVEL_TEXTO: Record<Nivel, string> = {
  FREE: 'Gratis',
  PRO: 'Pro',
  PREMIUM: 'Premium',
  OTRO: 'Otro plan',
  POR_CONFIRMAR: 'Plan por confirmar',
}
const ESTADO_TEXTO: Record<Estado, string> = {
  ALTA_SIN_TARJETA: 'Alta sin tarjeta',
  COBRA: 'Cobra (último cobro en 30 días)',
  SIN_COBROS: 'Cobró alguna vez, ya no en 30 días',
  NUNCA: 'Nunca ha cobrado',
}
const usaTexto = (value: string) => USA_TEXTO[value as Usa] ?? value
/** C1b: what the client leaves Avoqado, said in words (the plan only: the monthly amount is known only to Stripe). */
function ingresoTexto(ingreso: FilaDeClientes['ingreso'] | undefined): string | null {
  if (!ingreso) return null
  const mensualidad = ingreso.mensualidad
    ? `Mensualidad (${ingreso.mensualidadNombre ?? NIVEL_TEXTO[ingreso.mensualidad as Nivel] ?? NIVEL_TEXTO.OTRO})`
    : ''
  switch (ingreso.codigo) {
    case 'AMBOS':
      return `${mensualidad} y transacciones con tarjeta por Avoqado`
    case 'MENSUALIDAD':
      return mensualidad
    case 'TRANSACCIONES':
      return 'Transacciones con tarjeta por Avoqado'
    default:
      // Sin saber su plan no se afirma que no paga: pudo contratar hace un minuto.
      return ingreso.porConfirmar ? 'Ingreso por confirmar' : 'Sin ingreso (ni plan pagado ni tarjeta por Avoqado en 30 días)'
  }
}
const OPORTUNIDAD_TEXTO: Record<string, string> = {
  TARJETA_OTRA_TERMINAL: 'Cobra con tarjeta en otra terminal',
  SOLO_EFECTIVO: 'Sólo cobró en efectivo en 30 días',
}

type FilaDeClientes = Awaited<ReturnType<typeof listClients>>['rows'][number]

function cliente(row: FilaDeClientes) {
  const { usa, plan, estado, alta } = row
  const condicion = plan.condicion ? ` · ${CONDICION_TEXTO[plan.condicion]}` : ''
  const aceptada = plan.campanaAceptada
  // Sólo qué aceptó y cuándo; nunca «vigente» ni «hasta» (el fin del descuento lo sabe Stripe).
  const campana = aceptada
    ? ` · aceptó la campaña «${aceptada.nombre}» ($${aceptada.precioMensual}/mes × ${aceptada.meses} meses) el ${fecha(aceptada.aceptadaEl, 'yyyy-MM-dd')}`
    : ''
  return {
    id: row.id,
    organizacion: row.name,
    usa: usaTexto(usa.visto),
    aviso: usa.aviso ? `Escrito a mano: ${usaTexto(usa.visto)}; lo medido dice: ${usaTexto(usa.medido)}` : null,
    plan: `${plan.nombre ?? NIVEL_TEXTO[plan.nivel]}${condicion}${plan.pagoVencido ? ' · pago vencido' : ''}${plan.variaPorSucursal ? ' · varía por sucursal' : ''}${campana}`,
    estado: ESTADO_TEXTO[estado.codigo as Estado] ?? estado.codigo,
    ultimoCobro: fecha(estado.ultimoCobroAt, 'yyyy-MM-dd'),
    dueno: row.cuenta ? (row.cuenta.owner?.name ?? 'Sin dueño') : row.cuentaAjena ? 'De otra persona' : 'Sin cuenta en el CRM',
    motivo: alta?.motivo ?? null,
    perdido: alta?.perdido ?? false,
    ingreso: ingresoTexto(row.ingreso),
    // MXN pesos, gross and without tips, over the last 30 days. Another currency is never converted nor added: only flagged.
    transaccionesConTarjeta30Dias: row.ingreso?.transacciones30d ?? null,
    moneda: row.ingreso?.transacciones30d != null ? 'MXN' : null,
    transaccionesEnOtraMoneda: row.ingreso?.otraMoneda ?? null,
    oportunidad: (row.ingreso?.pista && OPORTUNIDAD_TEXTO[row.ingreso.pista]) ?? null,
  }
}

/** One business as the routine reads it. In «Vencidas» and «Hoy» it also says which activity is the caller's (ruling 61). */
function negocio(row: AccountRow & { miActividad?: MiActividad | null }) {
  const mine = row.miActividad
  return {
    id: row.id,
    nombre: row.name,
    giro: row.giro,
    fuente: row.source,
    etapa: row.stage.name,
    dueno: row.owner?.name ?? 'Sin dueño',
    semaforo: row.semaforo,
    estancadoDias: row.estancadoDias,
    proximaActividad: row.nextActivity
      ? { tipo: row.nextActivity.type, titulo: row.nextActivity.title, vence: fecha(row.nextActivity.dueAt) }
      : null,
    yaCobro: row.firstMoneyAt !== null,
    archivado: row.archivedAt !== null,
    ...(mine === undefined ? {} : { miActividad: mine && { tipo: mine.type, titulo: mine.title, vence: fecha(mine.dueAt) } }),
  }
}

/**
 * Every handler: SUPERADMIN, the write grant for a write, the person's CRM keys read now from the database, and the
 * service's refusals written for the operator back as `ok:false` with their code. Anything else is thrown, and
 * `instrument.ts` handles it. With several keys, any one opens it (like the screens' `requireCrm([...])`).
 */
export async function conLlave(scope: McpScope, key: CrmKey | CrmKey[], run: (access: CrmAccess) => Promise<unknown>) {
  if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
  const keys = Array.isArray(key) ? key : [key]
  // «Editar» escribe: aunque venga dentro de una lista, el token necesita mcp:write.
  if (keys.includes('crm:editar')) requireWriteScopeAlways(scope, 'crm:editar', 'escribe en el CRM de ventas')
  const access = await getCrmAccess(scope.staffId)
  if (!access) return text({ ok: false, error: 'Tu usuario no tiene acceso al CRM: está inactivo o ya no es SUPERADMIN.' })
  if (!keys.some(one => hasCrmKey(access, one))) {
    const names = keys.map(one => `«${one}»`)
    return text({
      ok: false,
      error: keys.length === 1 ? `Te falta la llave ${names[0]} del CRM.` : `Te falta una de las llaves del CRM: ${names.join(', ')}.`,
    })
  }
  try {
    return text(await run(access))
  } catch (error) {
    const refusal = error as { isOperational?: unknown; message?: string; code?: string }
    if (typeof error !== 'object' || error === null || refusal.isOperational !== true) throw error
    return text({ ok: false, error: refusal.message, code: refusal.code })
  }
}

type Llenable = 'name' | 'giro' | 'ventasRango'

interface WhatsappInput {
  phone: string
  name?: string
  giro?: string
  ventasRango?: string
  campaign?: string
  ultimoMensajeAt?: Date
}

/** The transaction found another business than the one the ambiguity check verified (Codex autorización H3). */
class ChangedMeanwhile extends Error {}

type Upsert =
  | { ok: true; accountId: string; creado: boolean; yaExistia: boolean; reactivado: boolean; notaNueva: boolean; actualizados: Llenable[] }
  // Without candidates: a prospect the superadmin deleted (D7), which nobody picks among.
  | { ok: false; error: string; candidatos?: Awaited<ReturnType<typeof findDuplicates>> }

/**
 * Ruling 45: what the routine learned fills only what the business still lacks — the name while it is the phone (or
 * empty), the giro and the sales range while they are empty. Never overwrites.
 */
function vacios(row: { name: string; giro: string | null; ventasRango: string | null }, input: WhatsappInput) {
  const isPhone = (value: string) => canonicalPhoneE164(value) === input.phone
  const changes: Array<{ field: Llenable; from: string | null; to: string }> = []
  if (input.name && !isPhone(input.name) && (!row.name.trim() || isPhone(row.name))) {
    changes.push({ field: 'name', from: row.name, to: input.name })
  }
  if (input.giro && !row.giro?.trim()) changes.push({ field: 'giro', from: row.giro, to: input.giro })
  if (input.ventasRango && !row.ventasRango?.trim()) changes.push({ field: 'ventasRango', from: row.ventasRango, to: input.ventasRango })
  return changes
}

/**
 * Rulings 38, 44 and 45, in one transaction.
 *
 * The note «Volvió a escribir» is keyed by the message it is about — `whatsapp:<account>:<ultimoMensajeAt to the
 * minute>` — and the creation takes the same key, so re-reading a chat (the routine reads the last 4 days, every day)
 * writes nothing. Only a NEW note touches the business (it restarts «Estancado») and brings it back from the archive.
 * Without the message: its own WhatsApp business gets no note at all; one from another source gets one in its whole life
 * (`whatsapp:<account>`). Filling the empty fields does not depend on the note and is not a touch.
 */
async function upsertWhatsapp(access: CrmAccess, input: WhatsappInput): Promise<Upsert> {
  const now = new Date()
  const message = input.ultimoMensajeAt?.toISOString().slice(0, 16) // UTC, to the minute
  const keyOf = (accountId: string) => (message ? `whatsapp:${accountId}:${message}` : `whatsapp:${accountId}`)
  const extra = {
    ...(input.campaign ? { campaign: input.campaign } : {}),
    ...(input.ultimoMensajeAt ? { ultimoMensajeAt: input.ultimoMensajeAt.toISOString() } : {}),
  }
  // When what it fills was said (ruling 65 e): the message the routine read, never later than now. Like a landing form's
  // `receivedAt`, it stamps `qualifiedAt`, so an older form the sweep repairs late does not overwrite it.
  const learnedAt = input.ultimoMensajeAt && input.ultimoMensajeAt < now ? input.ultimoMensajeAt : now

  // Resolve, don't guess (the MCP's rule for writes, ruling 46): without its own WhatsApp business, a phone that is in
  // two or more businesses comes back with its candidates. What this check saw is what the transaction must find.
  const own = await prisma.crmAccount.findUnique({
    where: { source_externalKey: { source: WHATSAPP, externalKey: input.phone } },
    select: { id: true },
  })
  let verified: string | null = null
  if (!own) {
    const matches = await findDuplicates(access, { phone: input.phone })
    const ids = matches.flatMap(match => ('id' in match ? [match.id] : []))
    if (matches.length > 1 || ids.length !== matches.length) {
      return { ok: false, error: 'Ese teléfono está en varios negocios del CRM: elige uno y agrégale la nota.', candidatos: matches }
    }
    verified = ids[0] ?? null
  }
  const stageId = (await getInitialStage()).id

  try {
    return await prisma.$transaction(async (tx): Promise<Upsert> => {
      // The person's business by the resolver every writer shares (ruling 65 a): the WhatsApp one of this phone or, from any
      // other source, the one with a person of it — locked. Created only when the CRM has nobody with this phone.
      const name = input.name || input.phone
      const { account, created, via } = await accountForTx(
        tx,
        { emails: [], phones: [input.phone], organizationId: null },
        {
          source: WHATSAPP,
          externalKey: input.phone,
          data: {
            name,
            giro: input.giro || null,
            ventasRango: input.ventasRango || null,
            sourceDetail: input.campaign ? { campaign: input.campaign } : undefined,
            ownerStaffId: null,
            stageId,
            ...(input.giro || input.ventasRango ? { qualifiedAt: learnedAt } : {}),
          },
          contact: { name, phoneE164: input.phone, isPrimary: true },
        },
        // D7: a chat re-read from before the superadmin deleted this business does not create it again; a newer message
        // does. A date in the future proves no new message: it counts as none (Codex r4 H3).
        input.ultimoMensajeAt && input.ultimoMensajeAt.getTime() <= now.getTime() + FUTURE_SKEW_MS ? input.ultimoMensajeAt : undefined,
      )
      // Its own WhatsApp business (by its key) is never ambiguous; anything else must be what the check verified — the one
      // business with this phone, or none. Thrown, so a creation rolls back too.
      if (via !== 'KEY' && (created ? verified !== null : account.id !== verified)) throw new ChangedMeanwhile()
      if (created) {
        await addEvent(tx, {
          accountId: account.id,
          kind: 'SYSTEM',
          actorStaffId: access.staffId,
          sourceKey: keyOf(account.id),
          data: { event: 'CREATED', source: WHATSAPP, ...extra },
        })
        return { ok: true, accountId: account.id, creado: true, yaExistia: false, reactivado: false, notaNueva: false, actualizados: [] }
      }
      const accountId = account.id
      const ownKey = via === 'KEY'

      // Its row lock is the resolver's (two calls on the same business queue there); then the edit scope — everything, for
      // a SUPERADMIN.
      const row = await tx.crmAccount.findFirst({
        where: { AND: [{ id: accountId }, scopeWhere(access, 'editar')] },
        select: {
          name: true,
          giro: true,
          ventasRango: true,
          archivedAt: true,
          lastTouchAt: true,
          qualifiedAt: true,
          stage: { select: { kind: true } },
        },
      })
      if (!row) throw new ForbiddenError('Sólo puedes cambiar tus negocios y los que no tienen dueño', 'CRM_NO_ES_TUYO')

      // Ruling 44: the note is the gate of everything a message does.
      const text = `${VOLVIO}${input.ultimoMensajeAt ? ` el ${fecha(input.ultimoMensajeAt)}` : ''}${input.campaign ? ` (campaña ${input.campaign})` : ''}.`
      const notaNueva =
        !(ownKey && !message) &&
        (await addEvent(tx, {
          accountId,
          kind: 'NOTE',
          actorStaffId: access.staffId,
          sourceKey: keyOf(accountId),
          data: { text, via: WHATSAPP, ...extra },
        }))
      // Rulings 31/33/36: an archived business comes back — not a lost one, which stays lost.
      const reactivado = notaNueva && row.archivedAt !== null && row.stage.kind !== 'PERDIDA'
      const changes = vacios(row, input)

      const data: Prisma.CrmAccountUpdateInput = {}
      // A touch never moves back (ruling 65 e): another writer may have touched it while this call waited for the lock.
      if (notaNueva && row.lastTouchAt < now) data.lastTouchAt = now
      if (reactivado) data.archivedAt = null
      for (const { field, to } of changes) data[field] = to
      if (changes.some(({ field }) => field !== 'name')) {
        data.qualificationAvailable = true
        if (!row.qualifiedAt || row.qualifiedAt < learnedAt) data.qualifiedAt = learnedAt
      }
      if (Object.keys(data).length) await tx.crmAccount.update({ where: { id: accountId }, data })
      if (reactivado) {
        await addEvent(tx, { accountId, kind: 'REACTIVATED', actorStaffId: access.staffId, data: { via: WHATSAPP, ...extra } })
      }
      // Like the landing's qualification changes: by the system, saying where it came from.
      if (changes.length) await addEvent(tx, { accountId, kind: 'FIELD_CHANGE', actorStaffId: null, data: { via: WHATSAPP, changes } })
      return { ok: true, accountId, creado: false, yaExistia: true, reactivado, notaNueva, actualizados: changes.map(({ field }) => field) }
    })
  } catch (error) {
    if (error instanceof ErasedIdentityError) {
      return {
        ok: false,
        error: `Ese prospecto se eliminó del CRM el ${fecha(error.erasedAt)} y no se vuelve a crear con mensajes de antes. Si escribe de nuevo, entra solo; si de verdad es un prospecto, créalo a mano en el SUPERADMIN.`,
      }
    }
    if (!(error instanceof ChangedMeanwhile)) throw error
    // Another business with this phone appeared between the check and the lock (Codex autorización H3): nothing was
    // written, and the routine chooses — never a silent switch to the newest one.
    const candidatos = await findDuplicates(access, { phone: input.phone })
    return { ok: false, error: 'Ese teléfono cambió de negocio mientras se registraba: elige uno y agrégale la nota.', candidatos }
  }
}

/**
 * «Sólo avanza» (ruling 38), except to «Perdido» (spec §5.3-2, ruling 46): «Perdido» works from any open stage, whatever
 * the orders. Everything else only to a higher order, and only an open business; «Ganado» goes through the ficha. The
 * stage it decided from travels to the service, which answers 409 if someone changed it meanwhile — nothing reopened.
 */
async function advance(access: CrmAccess, input: { accountId: string; stageName: string; lostReason?: string; lostNote?: string }) {
  const [stages, account] = await Promise.all([
    listStages(),
    prisma.crmAccount.findFirst({
      where: { AND: [{ id: input.accountId }, scopeWhere(access, 'ver')] },
      select: { id: true, stage: { select: { id: true, name: true, order: true, kind: true } } },
    }),
  ])
  if (!account) return { ok: false, error: 'No encontramos ese negocio.' }
  const target = porNombre(stages, input.stageName)
  if (!target) return { ok: false, error: `No hay una etapa «${input.stageName}».`, etapas: stages.map(stage => stage.name) }
  if (target.kind === 'GANADA') return { ok: false, error: GANAR }
  const current = account.stage
  if (current.kind !== 'ABIERTA') {
    return { ok: false, error: `Está en «${current.name}» y ya se cerró: si hay que reabrirlo, hazlo en su ficha del SUPERADMIN.` }
  }

  if (target.kind === 'PERDIDA') {
    const reasons = (await listLostReasons()).filter(reason => reason.active)
    const reason = porNombre(reasons, input.lostReason)
    if (!reason) {
      return {
        ok: false,
        error: input.lostReason ? `«${input.lostReason}» no es uno de los motivos.` : 'Para perderlo di el motivo.',
        motivos: reasons.map(r => r.name),
      }
    }
    const row = await lose(access, account.id, { lostReasonId: reason.id, note: input.lostNote, expectedStageId: current.id })
    return { ok: true, negocio: negocio(row), audit: { action: 'CRM_ACCOUNT_LOST', data: { from: current.name, motivo: reason.name } } }
  }

  if (target.order <= current.order) {
    return {
      ok: false,
      error:
        target.id === current.id
          ? `Ya está en «${current.name}».`
          : `No retrocede: está en «${current.name}», después de «${target.name}».`,
    }
  }
  const row = await moveStage(access, account.id, target.id, current.id)
  return { ok: true, negocio: negocio(row), audit: { action: 'CRM_STAGE_MOVED', data: { from: current.name, to: target.name } } }
}

/** A page of the email lists: the service caps it at 100 too, this refuses a hostile number before it gets there. */
const pageLimit = z.number().int('El límite es un número entero').min(1, 'El límite es de 1 a 100').max(100, 'El límite es de 1 a 100')
const pageCursor = z.string().cuid('El cursor no es válido')

/** One template as the routine reads it: name, subject and dates. Never the content (the blocks). */
function plantilla(row: Awaited<ReturnType<typeof listTemplates>>['rows'][number]) {
  return {
    id: row.id,
    nombre: row.name,
    asunto: row.subject,
    creada: fecha(row.createdAt),
    actualizada: fecha(row.updatedAt),
    archivada: row.archivedAt !== null,
  }
}

/** The delivery states, in the words of the screen. ENVIANDO is a delivery the sender holds right now. */
const CONTADORES = {
  PENDIENTE: 'pendientes',
  ENVIANDO: 'enCurso',
  ENVIADO: 'enviados',
  REINTENTO: 'reintentos',
  FALLIDO: 'fallidos',
  OMITIDO: 'omitidos',
  DESCONOCIDO: 'desconocidos',
} as const

/**
 * One campaign as the routine reads it: where it stands and how many emails are in each state. Never the content, and of the people
 * removed or added by hand only how many (never who). The publics come from `publico`: `audience` is the old screen's copy.
 */
function campana(row: Awaited<ReturnType<typeof getCampaign>>) {
  return {
    id: row.id,
    nombre: row.name,
    estado: row.status,
    asunto: row.subject,
    publicos: row.publico.segmentos.map(segmento => segmento.tipo),
    personasAgregadas: row.publico.incluir.length,
    personasQuitadas: row.publico.excluir.length,
    total: row.total,
    pruebaVigente: row.pruebaVigente,
    pausadaPorCupo: row.pausadaPorCupo,
    contadores: Object.fromEntries(Object.entries(CONTADORES).map(([estado, nombre]) => [nombre, row.contadores[estado] ?? 0])) as Record<
      (typeof CONTADORES)[keyof typeof CONTADORES],
      number
    >,
    creada: fecha(row.createdAt),
    encolada: fecha(row.enqueuedAt),
    terminada: fecha(row.finishedAt),
    cancelada: fecha(row.cancelledAt),
  }
}

const accountId = z.string().cuid('El id del negocio no es válido')

// ── C2: la ficha editable por MCP ─────────────────────────────────────────────────────────────────────────────────────

type CampoMcp = 'nombre' | 'giro' | 'ventasRango' | 'sucursales' | 'modulos' | 'referidoPor'
const aServicio = (campo: CampoMcp) => (campo === 'nombre' ? 'name' : campo)
const aMcp = (campo: string) => (campo === 'name' ? 'nombre' : campo)

/** Los datos del negocio con los nombres del MCP; con `campos`, sólo ésos. */
function datosMcp(datos: Record<string, unknown>, campos: string[] = Object.keys(datos)) {
  return Object.fromEntries(campos.filter(campo => campo in datos).map(campo => [aMcp(campo), datos[campo]]))
}

const personaMcp = (p: PersonaVista) => ({ nombre: p.name, telefono: p.phoneE164, correo: p.email, puesto: p.role, principal: p.isPrimary })

/**
 * Los rechazos del servicio que traen algo que contestar (`conLlave` sólo devuelve el mensaje y el código): el código, sus
 * detalles y la base `{ ok:false, code, error }`. null para cualquier otro error, que sigue su camino.
 */
function rechazoConDetalles(error: unknown) {
  const e = error as { isOperational?: unknown; code?: string; message?: string; details?: Record<string, unknown> }
  if (typeof error !== 'object' || error === null || e.isOperational !== true || !e.code || !e.details) return null
  return { code: e.code, details: e.details, base: { ok: false as const, code: e.code, error: e.message } }
}

export function registerCrmTools(server: McpServer, scope: McpScope): void {
  if (!scope.isSuperAdmin) return

  const audit = (action: string, entityId: string, data?: Record<string, unknown>) =>
    auditMcpWrite(scope, { action, entity: 'CrmAccount', entityId, venueId: null, data })

  server.tool(
    'crm_find_account',
    'Busca negocios en el CRM de ventas de Avoqado por teléfono, correo o texto (nombre del negocio o de su contacto). ' +
      'Con varios, gana el teléfono y luego el correo. Hasta 20 resultados con el total; también encuentra los archivados. ' +
      SOLO,
    {
      phone: z.string().max(40).optional().describe('Teléfono, en cualquier formato; sin lada se toma de México'),
      email: z.string().max(200).optional().describe('Correo del contacto'),
      q: z.string().max(200).optional().describe('Texto: nombre del negocio o de su contacto'),
    },
    async ({ phone, email, q }) =>
      conLlave(scope, 'crm:ver', async access => {
        // By phone, its canonical form; by email, the exact email (never the text search, which also matches phone digits).
        let filters: { q: string } | { email: string } | null = q?.trim() ? { q: q.trim() } : null
        if (email?.trim()) filters = { email: email.trim().toLowerCase() }
        if (phone) {
          const canonical = canonicalPhoneE164(phone)
          if (!canonical) return { ok: false, error: 'Ese teléfono no es válido.' }
          filters = { q: canonical }
        }
        if (!filters) return { ok: false, error: 'Di el teléfono, el correo o el texto a buscar.' }
        const { rows, nextCursor, total } = await listAccounts(access, { ...filters, limit: FIND_CAP })
        return { ok: true, total, hayMas: nextCursor !== null, negocios: rows.map(negocio) }
      }),
  )

  server.tool(
    'crm_upsert_whatsapp_prospect',
    'Registra en el CRM de ventas a un prospecto que escribió por WhatsApp. Si ese teléfono ya está en el CRM (por la ' +
      'landing, HubSpot, a mano o WhatsApp) no crea otro negocio. Manda ultimoMensajeAt, la hora del último mensaje del ' +
      'prospecto que viste: con un mensaje nuevo deja la nota «Volvió a escribir por WhatsApp», cuenta como contacto y, si ' +
      'estaba archivado y no perdido, lo reactiva; releer el mismo chat no escribe nada. El nombre, el giro y las ventas sólo ' +
      'se llenan si faltaban, nunca se sobrescriben. Si no está, lo crea sin dueño en la primera etapa. ' +
      SOLO,
    {
      phoneE164: z.string().min(1, 'Di el teléfono').max(40).describe('Teléfono del prospecto; sin lada se toma de México'),
      name: z.string().trim().max(200).optional().describe('Nombre del negocio o de la persona'),
      giro: z.string().trim().max(100).optional().describe('Giro del negocio, p. ej. cafetería'),
      ventasRango: z.string().trim().max(100).optional().describe('Cuánto vende al mes, como lo dijo'),
      campaign: z.string().trim().max(200).optional().describe('La campaña del anuncio por el que llegó'),
      ultimoMensajeAt: z
        .string()
        .datetime({ offset: true, message: 'La fecha va con su zona, p. ej. 2026-11-03T10:00:00-06:00' })
        .optional()
        .describe('Fecha y hora con zona del último mensaje del prospecto que viste en el chat'),
    },
    async ({ phoneE164, ultimoMensajeAt, ...input }) =>
      conLlave(scope, 'crm:editar', async access => {
        const phone = canonicalPhoneE164(phoneE164)
        if (!phone) return { ok: false, error: 'Ese teléfono no es válido.' }
        const result = await upsertWhatsapp(access, {
          phone,
          ...input,
          ultimoMensajeAt: ultimoMensajeAt ? new Date(ultimoMensajeAt) : undefined,
        })
        if (!result.ok) return result
        // A re-read that changed nothing leaves no trail.
        if (result.creado || result.notaNueva || result.actualizados.length) {
          const action = result.creado
            ? 'CRM_WHATSAPP_PROSPECT_CREATED'
            : result.notaNueva
              ? 'CRM_WHATSAPP_PROSPECT_RETURNED'
              : 'CRM_WHATSAPP_PROSPECT_UPDATED'
          await audit(action, result.accountId, {
            reactivado: result.reactivado,
            actualizados: result.actualizados,
            campaign: input.campaign ?? null,
          })
        }
        return result
      }),
  )

  server.tool(
    'crm_advance_stage',
    'Avanza un negocio del CRM a una etapa posterior, por su nombre (p. ej. «Demo»). Nunca retrocede ni mueve un negocio ' +
      'cerrado. «Perdido» se puede desde cualquier etapa abierta, pide la llave «Cerrar negocios» y el motivo, de la lista que se devuelve; para ' +
      '«Ganado» se usa la ficha del SUPERADMIN, que liga su negocio de Avoqado. Si el nombre no coincide, devuelve las ' +
      'opciones. ' +
      SOLO,
    {
      accountId,
      stageName: z.string().min(1, 'Di la etapa').max(100).describe('Nombre de la etapa destino'),
      lostReason: z.string().max(100).optional().describe('Para «Perdido»: el motivo, por su nombre'),
      lostNote: z.string().trim().max(1000).optional().describe('Para «Perdido»: una nota opcional'),
    },
    async input =>
      conLlave(scope, 'crm:editar', async access => {
        const { audit: what, ...answer } = await advance(access, input)
        if (what) await audit(what.action, input.accountId, what.data)
        return answer
      }),
  )

  server.tool(
    'crm_add_note',
    'Agrega una nota a la línea de tiempo de un negocio del CRM. La misma nota repetida el mismo día no se duplica. ' + SOLO,
    { accountId, text: z.string().trim().min(1, 'Escribe la nota').max(5000) },
    async ({ accountId: id, text: note }) =>
      conLlave(scope, 'crm:editar', async access => {
        // A retry of the routine: the same note by the same person on the same business today is already there.
        // ponytail: check-then-write; two identical calls in the same instant could both write.
        const already = await prisma.crmTimelineEvent.findFirst({
          where: {
            accountId: id,
            kind: 'NOTE',
            actorStaffId: access.staffId,
            createdAt: { gte: venueStartOfDay(DEFAULT_TIMEZONE, new Date()) },
            data: { path: ['text'], equals: note },
          },
          select: { id: true },
        })
        if (already) return { ok: true, accountId: id, yaEstaba: true }
        await addNote(access, id, { text: note })
        await audit('CRM_NOTE_ADDED', id)
        return { ok: true, accountId: id, yaEstaba: false }
      }),
  )

  // ── C2 · Ficha editable: capa delgada sobre los MISMOS servicios de la ficha (Tareas 1–4). Ninguna regla propia: «lo que
  // se vio», «¿ya está hecho?», duplicados y llaves son del servicio; aquí sólo se traducen argumentos y respuestas.

  server.tool(
    'crm_update_account',
    'Cambia los datos de un negocio del CRM: nombre, giro, ventas al mes, sucursales, módulos que le interesan y «Lo ' +
      'recomendó». DOS PASOS: sin «vio» (lo que tenías de cada dato que cambias) contesta lo que hay ahora y no cambia nada; ' +
      'con «vio», guarda sólo si nadie lo cambió mientras tanto (si no, contesta lo de ahora). null borra un dato, salvo el ' +
      'nombre. ' +
      SOLO,
    {
      accountId,
      cambios: z
        .object({
          nombre: z.string().trim().min(1, 'El nombre del negocio es obligatorio').max(200).optional(),
          giro: z.string().trim().max(100).nullable().optional(),
          ventasRango: z.string().trim().max(60).nullable().optional(),
          sucursales: z.number().int().min(0, 'Las sucursales no pueden ser negativas').max(10000).nullable().optional(),
          modulos: z.array(z.string().trim().max(500)).max(20, 'Máximo 20 módulos').optional(),
          referidoPor: z.string().trim().max(200).nullable().optional(),
        })
        .describe('Sólo los datos que cambias'),
      vio: z
        .object({
          // Sin tope propio (Codex código r2): lo que la base tenga.
          nombre: z.string().nullable().optional(),
          giro: z.string().nullable().optional(),
          ventasRango: z.string().nullable().optional(),
          sucursales: z.number().int().nullable().optional(),
          modulos: z.array(z.string()).nullable().optional(),
          referidoPor: z.string().nullable().optional(),
        })
        .optional()
        .describe('Lo que tenías de cada dato que cambias, tal como lo contestó la primera llamada'),
    },
    async ({ accountId: id, cambios, vio }) =>
      conLlave(scope, 'crm:editar', async access => {
        const pedidos = Object.keys(cambios) as Array<keyof typeof cambios>
        if (!pedidos.length) return { ok: false, error: 'Di qué cambias.' }
        if (!vio || pedidos.some(campo => !(campo in vio))) {
          const guardado = await prisma.crmAccount.findFirst({
            where: { AND: [{ id }, scopeWhere(access, 'ver')] },
            select: { name: true, giro: true, ventasRango: true, sucursales: true, modulos: true, referidoPor: true },
          })
          if (!guardado) return { ok: false, error: 'No encontramos ese negocio.', code: 'CRM_ACCOUNT_NOT_FOUND' }
          return { ok: false, requiereVio: true, ahora: datosMcp(guardado, pedidos.map(aServicio)) }
        }
        try {
          const r = await updateAccount(access, id, {
            cambios: Object.fromEntries(pedidos.map(campo => [aServicio(campo), cambios[campo]])),
            vio: Object.fromEntries(pedidos.map(campo => [aServicio(campo), vio[campo]])),
          })
          if (r.cambiados.length) await audit('CRM_ACCOUNT_UPDATED_BY_MCP', id, { campos: r.cambiados })
          return { ok: true, accountId: id, cambiados: r.cambiados.map(aMcp) }
        } catch (error) {
          const conflicto = rechazoConDetalles(error)
          if (conflicto?.code === 'CRM_CAMBIO_AL_EDITAR') {
            return { ...conflicto.base, ahora: datosMcp(conflicto.details.ahora as Record<string, unknown>) }
          }
          throw error
        }
      }),
  )

  server.tool(
    'crm_set_contact',
    'Agrega, cambia o quita una persona de un negocio del CRM. AGREGAR pide el nombre y el teléfono o el correo; «llave» ' +
      'es opcional (un identificador UUID tuyo: repetir la misma llave con lo mismo no la duplica). CAMBIAR y QUITAR piden ' +
      'el id de la persona y «vio» (cómo estaba): sin ellos contestan las personas del negocio, de 50 en 50, y no cambian ' +
      'nada. Si el teléfono o el correo ya es de otro negocio, avisa de quién es y sólo se guarda con esOtroNegocio. No ' +
      'marca el permiso de correos: eso lo afirma una persona en la ficha. ' +
      SOLO,
    {
      accountId,
      accion: z.enum(['AGREGAR', 'CAMBIAR', 'QUITAR']).describe('Qué hacer con la persona'),
      contactId: z.string().cuid('El id de la persona no es válido').optional().describe('Para CAMBIAR y QUITAR'),
      nombre: z.string().trim().min(1, 'El nombre de la persona es obligatorio').max(200).optional(),
      telefono: z
        .string()
        .trim()
        .max(30)
        .refine(value => canonicalPhoneE164(value) !== null, 'El teléfono no es válido')
        .nullable()
        .optional(),
      correo: z.string().trim().toLowerCase().email('El correo no es válido').max(254).nullable().optional(),
      puesto: z.string().trim().max(100).nullable().optional(),
      principal: z.boolean().optional(),
      esOtroNegocio: z.boolean().optional().describe('Sí, es otro negocio: guardar aunque el teléfono o el correo ya sea de otro'),
      vio: z
        .object({
          // Sin tope propio (Codex código r2): lo que la base tenga.
          nombre: z.string(),
          telefono: z.string().nullable(),
          correo: z.string().nullable(),
          puesto: z.string().nullable(),
          principal: z.boolean(),
        })
        .optional()
        .describe('Cómo estaba la persona, tal como lo contestó la lista'),
      cursor: z.string().cuid().optional().describe('Para la siguiente página de personas'),
      llave: z.string().uuid('La llave es un UUID').optional().describe('Para AGREGAR: el mismo intento repetido no se duplica'),
    },
    async input =>
      conLlave(scope, 'crm:editar', async access => {
        const { accountId: id, accion } = input
        try {
          if (accion === 'AGREGAR') {
            if (!input.nombre) return { ok: false, error: 'Di el nombre de la persona.' }
            if (!input.telefono && !input.correo) return { ok: false, error: 'Para agregar a alguien, di el teléfono o el correo.' }
            const r = await addContact(access, id, {
              name: input.nombre,
              phone: input.telefono ?? null,
              email: input.correo ?? null,
              role: input.puesto ?? null,
              isPrimary: input.principal,
              esOtroNegocio: input.esOtroNegocio,
              // Opaca: nunca sale del correo, el teléfono ni el nombre. Sin ella, cada llamada es un intento nuevo.
              clientRequestId: input.llave ?? randomUUID(),
            })
            if (!r.repetido) await audit('CRM_CONTACT_ADDED_BY_MCP', id, { contactId: r.contactId })
            return { ok: true, contactId: r.contactId, ...(r.repetido ? { repetido: true } : {}) }
          }
          if (!input.contactId || !input.vio) {
            const pagina = await listContacts(access, id, { cursor: input.cursor })
            return {
              ok: false,
              requiereVio: true,
              total: pagina.total,
              hayMas: pagina.nextCursor !== null,
              nextCursor: pagina.nextCursor,
              personas: pagina.rows.map(persona => ({ id: persona.id, ...personaMcp(persona) })),
            }
          }
          const vio: PersonaVista = {
            name: input.vio.nombre,
            phoneE164: input.vio.telefono,
            email: input.vio.correo,
            role: input.vio.puesto,
            isPrimary: input.vio.principal,
          }
          if (accion === 'QUITAR') {
            const r = await removeContact(access, id, input.contactId, { vio })
            if (!r.yaNoEstaba) await audit('CRM_CONTACT_REMOVED_BY_MCP', id, { contactId: r.contactId })
            return { ok: true, contactId: r.contactId, yaNoEstaba: r.yaNoEstaba }
          }
          const cambios = Object.fromEntries(
            (
              [
                ['name', input.nombre],
                ['phone', input.telefono],
                ['email', input.correo],
                ['role', input.puesto],
                ['isPrimary', input.principal],
              ] as const
            ).filter(([, valor]) => valor !== undefined),
          )
          if (!Object.keys(cambios).length) return { ok: false, error: 'Di qué cambias.' }
          const r = await updateContact(access, id, input.contactId, { cambios, vio, esOtroNegocio: input.esOtroNegocio })
          if (r.cambiados.length) await audit('CRM_CONTACT_UPDATED_BY_MCP', id, { contactId: r.contactId })
          return { ok: true, contactId: r.contactId, cambiados: r.cambiados }
        } catch (error) {
          const rechazo = rechazoConDetalles(error)
          if (!rechazo) throw error
          const { code, details, base } = rechazo
          if (code === 'CRM_PERSONA_YA_ESTA') return { ...base, contactId: details.contactId }
          if (code === 'CRM_POSIBLE_DUPLICADO') return { ...base, candidatos: details.duplicates }
          if (code === 'CRM_CAMBIO_AL_EDITAR' || code === 'CRM_LLAVE_CON_OTRO_CONTENIDO') {
            return { ...base, ahora: personaMcp(details.ahora as PersonaVista) }
          }
          throw error
        }
      }),
  )

  server.tool(
    'crm_delete_account',
    'ELIMINA para siempre un negocio del CRM de ventas: sus contactos, notas, actividades e historia. No se puede deshacer; ' +
      'para sólo sacarlo del embudo se archiva en su ficha. Sólo el superadmin real. DOS PASOS: la primera llamada dice qué ' +
      'se borraría y pide confirmar; nada se borra hasta llamar otra vez con confirm:true. confirmName es el nombre del ' +
      'negocio tal como aparece. Lo eliminado no vuelve con datos de antes (landing, altas, HubSpot o esta rutina): vuelve ' +
      'sólo si la persona escribe o llena la landing después, o si alguien lo crea a mano. ' +
      SOLO,
    {
      accountId,
      // No maximum: it is the whole name of the business, whatever its length (Codex r3 H3).
      confirmName: z.string().trim().min(1, 'Escribe el nombre del negocio').describe('El nombre del negocio, tal como aparece'),
      confirm: z.boolean().optional().describe('true sólo en la SEGUNDA llamada, tras la autorización del usuario'),
    },
    async ({ accountId: id, confirmName, confirm }) =>
      // La misma puerta que la ruta (L7): «Configurar el CRM»; eliminar sigue siendo sólo del superadmin real.
      conLlave(scope, 'crm:configurar', async access => {
        requireWriteScopeAlways(scope, 'crm:configurar', 'elimina un negocio del CRM de ventas')
        if (!access.isSuperadmin) return { ok: false, error: 'Sólo el superadmin puede eliminar un negocio del CRM.' }
        const account = await prisma.crmAccount.findUnique({
          where: { id },
          select: {
            name: true,
            source: true,
            stage: { select: { name: true } },
            _count: { select: { contacts: true, activities: true, timelineEvents: true } },
          },
        })
        if (!account) return { ok: false, error: 'Ese negocio ya no está en el CRM.' }
        // The token signs `confirmName`: it must be the name this preview shows, or a name that changed afterwards could
        // be confirmed without anybody seeing it (Codex r2 H4). The deletion compares it again under the lock.
        if (!sameName(confirmName, account.name)) {
          return { ok: false, error: `El nombre no coincide: este negocio se llama «${account.name}».` }
        }
        const otro = yaCambio([id, account._count])
        if (otro) return otro
        if (confirm !== true) {
          return {
            requiresConfirmation: true,
            negocio: account.name,
            fuente: account.source,
            etapa: account.stage.name,
            seBorran: {
              contactos: account._count.contacts,
              actividades: account._count.activities,
              eventos: account._count.timelineEvents,
            },
            aviso: 'Se borra para siempre y no se puede deshacer.',
          }
        }
        const result = await deleteAccount(access, id, confirmName)
        // The deletion's own ActivityLog is written in its transaction; this one adds which assistant did it.
        await audit('CRM_ACCOUNT_DELETED_BY_MCP', id)
        return { ok: true, ...result }
      }),
  )

  server.tool(
    'crm_add_activity',
    'Agenda el siguiente paso de un negocio del CRM (llamada, WhatsApp, correo, reunión, demo o tarea) con fecha y hora; ' +
      'queda a cargo del dueño del negocio o, si no tiene, de quien la agenda. Si ya hay una igual pendiente, no la duplica. ' +
      SOLO,
    {
      accountId,
      type: z.enum(ACTIVITY_TYPES, { errorMap: () => ({ message: 'El tipo es LLAMADA, WHATSAPP, CORREO, REUNION, DEMO o TAREA' }) }),
      title: z.string().trim().min(1, 'Escribe qué hay que hacer').max(200),
      dueAt: z
        .string()
        .datetime({ offset: true, message: 'La fecha va con su zona, p. ej. 2026-11-03T10:00:00-06:00' })
        .describe('Fecha y hora con zona; la Ciudad de México es -06:00'),
    },
    async ({ accountId: id, type, title, dueAt }) =>
      conLlave(scope, 'crm:editar', async access => {
        const due = new Date(dueAt)
        // The same activity still pending is the one a retry already scheduled.
        const already = await prisma.crmActivity.findFirst({
          where: { accountId: id, type, title, dueAt: due, doneAt: null, account: scopeWhere(access, 'ver') },
          select: { id: true, dueAt: true },
        })
        if (already) return { ok: true, activityId: already.id, vence: fecha(already.dueAt), yaEstaba: true }
        const activity = await addActivity(access, id, { type, title, dueAt: due })
        // Sin el título (D1): puede nombrar a la persona; la actividad lo guarda y el borrado lo limpia ahí.
        await audit('CRM_ACTIVITY_SCHEDULED', id, { activityId: activity.id, type })
        return { ok: true, activityId: activity.id, vence: fecha(activity.dueAt), yaEstaba: false }
      }),
  )

  server.tool(
    'crm_pending',
    '«Mis pendientes» del CRM de ventas: lo vencido, lo de hoy, mis negocios sin siguiente paso, mis estancados y los ' +
      'nuevos sin dueño. Hasta 50 por sección, con el total. Fechas en hora de la Ciudad de México. ' +
      SOLO,
    {},
    async () =>
      conLlave(scope, 'crm:ver', async access => {
        const pending = await getPending(access)
        const sections = Object.entries(pending) as Array<[keyof Pending, Pending[keyof Pending]]>
        return {
          ok: true,
          ...Object.fromEntries(sections.map(([name, section]) => [name, { total: section.total, negocios: section.rows.map(negocio) }])),
        }
      }),
  )

  server.tool(
    'crm_list_clients',
    'Lista los clientes de Avoqado (negocios con plan, con un cobro real o ganados en el CRM) y también las altas que se ' +
      'quedaron sin poner tarjeta: por cada uno, qué usa (terminal, POS o ninguno en 30 días, con aviso si alguien lo escribió a ' +
      'mano), su plan (nivel y condición), su estado (cobra, dejó de cobrar, nunca cobró o alta sin tarjeta), la fecha de su ' +
      'último cobro (Ciudad de México), su dueño y su ingreso: si paga mensualidad (nivel), cuánto cobró con tarjeta por ' +
      'Avoqado en 30 días (sólo MXN, bruto, sin propinas; lo de otra moneda sólo se marca) y la oportunidad (tarjeta en otra terminal o sólo efectivo). Sirve ' +
      'para preguntas como «clientes que dejaron de cobrar» (estado SIN_COBROS) o «quién cobra con otra terminal» (ingreso ' +
      'TARJETA_OTRA_TERMINAL). Filtros: q (nombre), usa, nivel, estado, motivo (por qué se quedó un alta sin tarjeta), ' +
      'ingreso y dueno (SIN_DUENO o el id de una persona del equipo). De 20 en 20 (hasta 50) con el total, los conteos de altas sin tarjeta y ' +
      'el cursor para la siguiente página. Sólo lectura. ' +
      SOLO,
    {
      q: z.string().trim().max(100).optional().describe('Texto a buscar en el nombre del negocio'),
      usa: z
        .enum([...USA, 'AVISO'], { errorMap: () => ({ message: `Usa es ${[...USA, 'AVISO'].join(', ')}` }) })
        .optional()
        .describe('Qué usa: AMBOS, TERMINAL, POS, NO_IDENTIFICADO, NINGUNO, o AVISO (alguien lo escribió a mano y difiere de lo medido)'),
      nivel: z
        .enum(NIVELES, { errorMap: () => ({ message: `El nivel es ${NIVELES.join(', ')}` }) })
        .optional()
        .describe(
          'FREE, PRO, PREMIUM, OTRO (otro plan de pago: su nombre sale en «plan») o POR_CONFIRMAR (acaba de contratar o no se pudo leer)',
        ),
      estado: z
        .enum(ESTADOS, { errorMap: () => ({ message: `El estado es ${ESTADOS.join(', ')}` }) })
        .optional()
        .describe('COBRA, SIN_COBROS (cobró alguna vez, ya no), NUNCA o ALTA_SIN_TARJETA'),
      motivo: z
        .enum([...MOTIVOS_DEL_ALTA, 'SIN_MOTIVO'], { errorMap: () => ({ message: 'Ese motivo no existe' }) })
        .optional()
        .describe('Por qué se quedó un alta sin tarjeta; SIN_MOTIVO = nadie le ha hablado'),
      ingreso: z
        .enum([...INGRESOS, ...PISTAS_DE_INGRESO], {
          errorMap: () => ({ message: `Ingreso es ${[...INGRESOS, ...PISTAS_DE_INGRESO].join(', ')}` }),
        })
        .optional()
        .describe(
          'Lo que deja a Avoqado: MENSUALIDAD, TRANSACCIONES (tarjeta por Avoqado en 30 días), AMBOS o NINGUNO; o la oportunidad: ' +
            'TARJETA_OTRA_TERMINAL o SOLO_EFECTIVO',
        ),
      // C13: «MIOS» no tiene sentido para el superadmin del MCP.
      dueno: z
        .union([z.literal('SIN_DUENO'), z.string().cuid('El dueño es SIN_DUENO o el id de una persona del equipo')])
        .optional()
        .describe('SIN_DUENO o el id de la persona del equipo dueña de la cuenta'),
      cursor: z.string().trim().min(1).max(100).optional().describe('El «siguiente» de la página anterior'),
      limit: z.number().int('El límite es un número entero').min(1, 'El límite es de 1 a 50').max(50, 'El límite es de 1 a 50').optional(),
    },
    async ({ limit, ...filters }) =>
      conLlave(scope, 'crm:ver', async access => {
        const page = await listClients(access, { ...filters, limit: limit ?? 20, altas: true })
        return {
          ok: true,
          total: page.total,
          hayMas: page.nextCursor !== null,
          nextCursor: page.nextCursor,
          conteos: page.conteos,
          clientes: page.rows.map(cliente),
        }
      }),
  )

  server.tool(
    'crm_pipeline_summary',
    'Resumen del embudo de ventas: cuántos negocios hay en cada etapa y cuántos están estancados hoy, más los ganados y ' +
      'perdidos del mes en curso (Ciudad de México). ' +
      SOLO,
    {},
    async () =>
      conLlave(scope, 'crm:ver', async access => {
        const now = new Date()
        const desde = `${fecha(now, 'yyyy-MM')}-01`
        const hasta = fecha(now, 'yyyy-MM-dd') as string
        const reports = await getReports(access, { desde, hasta })
        return {
          ok: true,
          porEtapa: reports.porEtapa.map(stage => ({
            etapa: stage.name,
            tipo: stage.kind,
            total: stage.total,
            estancados: stage.estancados,
          })),
          abiertos: reports.abiertos,
          estancados: reports.estancados,
          mes: { desde, hasta, ganados: reports.ganados.total, perdidos: reports.perdidos.total },
        }
      }),
  )

  server.tool(
    'crm_list_email_templates',
    'Lista las plantillas de correo del CRM de ventas: nombre, asunto y fechas (no trae el contenido). Por default las vivas; ' +
      'archivadas:true trae las archivadas. De 50 en 50 (hasta 100) con el total; para la página siguiente manda el cursor que ' +
      'devolvió. Sólo lectura: esta herramienta no manda correos ni campañas (es masivo y no se deshace) ni crea plantillas; ' +
      'eso se hace en las pantallas del SUPERADMIN. ' +
      SOLO,
    {
      cursor: pageCursor.optional().describe('El «siguiente» de la página anterior'),
      limit: pageLimit.optional().describe('Cuántas traer, de 1 a 100 (50 si no lo dices)'),
      archivadas: z.boolean().optional().describe('true = sólo las archivadas; si no, sólo las vivas'),
    },
    async ({ cursor, limit, archivadas }) =>
      // Las mismas llaves que leer plantillas en las pantallas (L4).
      conLlave(scope, ['crm:contactar', 'crm:plantillas', 'crm:preparar'], async () => {
        const { rows, nextCursor, total } = await listTemplates({ cursor, limit, archivadas })
        return { ok: true, total, hayMas: nextCursor !== null, siguiente: nextCursor, plantillas: rows.map(plantilla) }
      }),
  )

  server.tool(
    'crm_campaign_status',
    'Estado de las campañas de correo del CRM de ventas: de cada una su estado (BORRADOR, ENVIANDO, ENVIADA o CANCELADA), el ' +
      'asunto, los públicos, a cuántas personas se encoló y cuántos correos van en cada estado (pendientes, en curso, enviados, ' +
      'reintentos, fallidos, omitidos y desconocidos: no sabemos si salieron, porque Resend los aceptó y no alcanzamos a guardarlo, ' +
      'porque pasaron más de 23 h desde el primer intento, porque se agotaron los intentos sin confirmación o porque se rechazó ' +
      'un reintento cuando el intento anterior pudo salir; los fallidos son sólo ' +
      'los que se sabe que no salieron). pausadaPorCupo dice si la campaña espera a las 18:00 de Ciudad de México porque ' +
      'el cupo diario de correos está por acabarse (el login y los recibos siguen saliendo). personasAgregadas y ' +
      'personasQuitadas dicen a cuántas personas se agregaron o se quitaron a mano del público (0 si a nadie). Sin ' +
      'campaignId lista las campañas, de 50 en 50 (hasta 100) con el total, y status filtra por estado; con campaignId trae ' +
      'esa campaña. No trae el contenido del correo. Sólo lectura: esta herramienta no manda correos ni campañas (es masivo y ' +
      'no se deshace); eso lo hace una persona desde las pantallas del SUPERADMIN. ' +
      SOLO,
    {
      campaignId: z.string().cuid('El id de la campaña no es válido').optional().describe('Una campaña en particular'),
      cursor: pageCursor.optional().describe('El «siguiente» de la página anterior (sólo en la lista)'),
      limit: pageLimit.optional().describe('Cuántas traer, de 1 a 100 (50 si no lo dices; sólo en la lista)'),
      status: z
        .enum(['BORRADOR', 'ENVIANDO', 'ENVIADA', 'CANCELADA'], {
          errorMap: () => ({ message: 'El estado es BORRADOR, ENVIANDO, ENVIADA o CANCELADA' }),
        })
        .optional()
        .describe('Sólo las campañas en ese estado (sólo en la lista)'),
    },
    async ({ campaignId, cursor, limit, status }) =>
      // Las mismas que la lista y el detalle de campañas (L5): «Ver campañas», que también traen «Preparar» y «Mandar».
      conLlave(scope, 'crm:ver-campanas', async () => {
        if (campaignId) return { ok: true, campana: campana(await getCampaign(campaignId)) }
        const { rows, nextCursor, total } = await listCampaigns({ cursor, limit, status })
        return { ok: true, total, hayMas: nextCursor !== null, siguiente: nextCursor, campanas: rows.map(campana) }
      }),
  )

  server.tool(
    'crm_campaign_undelivered',
    'A quién no le llegó una campaña de correo del CRM ya mandada, y por qué: nombre, negocio, correo y motivo de cada persona, de ' +
      '50 en 50 (hasta 100). estado elige cuáles: FALLIDO (los fallidos de crm_campaign_status: no salió o rebotó), OMITIDO (no se ' +
      'le mandó: baja, rebote anterior o campaña cancelada) o DESCONOCIDO (no sabemos si salió). Quien se eliminó del CRM sale sin ' +
      'datos. Sólo lectura: esta herramienta no manda correos ni campañas; eso lo hace una persona desde las pantallas del ' +
      'SUPERADMIN. ' +
      SOLO,
    {
      campaignId: z.string().cuid('El id de la campaña no es válido').describe('La campaña (su id sale en crm_campaign_status)'),
      estado: z
        .enum(['FALLIDO', 'OMITIDO', 'DESCONOCIDO'], { errorMap: () => ({ message: 'El estado es FALLIDO, OMITIDO o DESCONOCIDO' }) })
        .describe('FALLIDO, OMITIDO o DESCONOCIDO'),
      cursor: pageCursor.optional().describe('El «siguiente» de la página anterior'),
      limit: pageLimit.optional().describe('Cuántas personas traer, de 1 a 100 (50 si no lo dices)'),
    },
    async ({ campaignId, estado, cursor, limit }) =>
      // La misma llave que tocar el número en la pantalla.
      conLlave(scope, 'crm:ver-campanas', async () => {
        const { rows, nextCursor, hasMore } = await listDeliveries(campaignId, { estado, cursor, limit })
        return { ok: true, hayMas: hasMore, siguiente: nextCursor, personas: rows }
      }),
  )

  // ── WhatsApp de ventas: sólo lectura, con la llave «WhatsApp» (el servicio la revisa otra vez) ────────────────────────

  const chatTexto = (tipo: string | null, texto: string | null) => texto ?? (tipo && tipo !== 'text' ? `(${tipo})` : null)

  server.tool(
    'crm_whatsapp_chats',
    'Lista los chats del WhatsApp de ventas de Avoqado (+52 56 4007 0001): uno por teléfono, el más reciente primero, con ' +
      'el último mensaje (quién lo mandó: ENTRA = el prospecto, SALE = el founder desde su celular), cuántos mensajes hay, el ' +
      'nombre de perfil de WhatsApp y el negocio del CRM que tiene ese teléfono (null si todavía no es prospecto; otrosNegocios ' +
      'dice cuántos negocios más lo tienen; telefonoValido=false es un número que el CRM no acepta para una persona). ' +
      'sinProspecto=true trae sólo los que no son prospecto. q busca por dígitos del teléfono o por el nombre de perfil. De 50 ' +
      'en 50 (hasta 100) con el total. Sólo hay chats desde el 20-nov-2026 (Meta no dio el historial). Sólo lectura: no manda ' +
      'mensajes. Pide la llave «WhatsApp». ' +
      SOLO,
    {
      sinProspecto: z.boolean().optional().describe('true = sólo los chats que todavía no son prospecto en el CRM'),
      q: z.string().trim().max(100).optional().describe('Dígitos del teléfono (4 o más) o nombre de perfil'),
      cursor: z.string().max(300).optional().describe('El «siguiente» de la página anterior'),
      limit: pageLimit.optional().describe('Cuántos traer, de 1 a 100 (50 si no lo dices)'),
    },
    async ({ sinProspecto, q, cursor, limit }) =>
      conLlave(scope, 'crm:whatsapp', async access => {
        const { rows, total, nextCursor } = await listChats(access, { sinProspecto, q, cursor, limit })
        return {
          ok: true,
          total,
          hayMas: nextCursor !== null,
          siguiente: nextCursor,
          chats: rows.map(chat => ({
            telefono: chat.telefono,
            telefonoValido: chat.telefonoValido,
            nombre: chat.nombre,
            mensajes: chat.mensajes,
            ultimo: {
              cuando: fecha(chat.ultimo.at),
              quien: chat.ultimo.direccion,
              texto: chatTexto(chat.ultimo.tipo, chat.ultimo.texto),
            },
            negocio: chat.negocio,
            otrosNegocios: chat.otrosNegocios,
          })),
        }
      }),
  )

  server.tool(
    'crm_whatsapp_thread',
    'Lee la conversación del WhatsApp de ventas de Avoqado con un teléfono, o con todas las personas de un negocio del CRM ' +
      '(accountId). Los mensajes van del más viejo al más nuevo, 50 por página (hasta 200), empezando por los más recientes; ' +
      'con siguiente trae los anteriores. Cada mensaje dice quien (ENTRA = el prospecto, SALE = el founder desde su celular), ' +
      'origen (MENSAJE, ECO = lo mandó el founder desde la app, HISTORIAL), tipo y texto (una foto o un audio sale sólo como su ' +
      'tipo, sin el archivo). Sólo hay mensajes desde el 20-nov-2026. Sólo lectura: no manda mensajes. Pide la llave «WhatsApp». ' +
      SOLO,
    {
      phone: z.string().trim().max(30).optional().describe('Teléfono del chat, en cualquier formato; sin lada se toma de México'),
      accountId: z
        .string()
        .cuid('El id del negocio no es válido')
        .optional()
        .describe('Un negocio del CRM: junta los chats de sus personas'),
      cursor: z.string().max(300).optional().describe('El «siguiente» de la página anterior: trae mensajes más viejos'),
      limit: z.number().int().min(1, 'El límite es de 1 a 200').max(200, 'El límite es de 1 a 200').optional(),
    },
    async ({ phone, accountId, cursor, limit }) =>
      conLlave(scope, 'crm:whatsapp', async access => {
        const { rows, total, nextCursor } = await getThread(access, { phone, accountId, cursor, limit })
        return {
          ok: true,
          total,
          hayMasViejos: nextCursor !== null,
          siguiente: nextCursor,
          mensajes: rows.map(m => ({
            cuando: fecha(m.sentAt),
            telefono: m.contactPhone,
            quien: m.direction,
            origen: m.origin,
            tipo: m.type,
            texto: chatTexto(m.type, m.body),
          })),
        }
      }),
  )
}
