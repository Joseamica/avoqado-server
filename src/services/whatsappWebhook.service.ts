import logger from '@/config/logger'
import { getWhatsappAdminAlertEmail } from '@/config/whatsappCloud'
import { Prisma } from '@prisma/client'

import { canonicalPhoneE164, normalizePhoneE164 } from '@/utils/phone'
import prisma from '@/utils/prismaClient'

import { marcarEntregaFallidaPorMensaje } from './giftCards/giftCardDelivery.service'
import { handleActivationCommand } from './venueChatActivation.service'
import { maybeSendVenueReplyEmail } from './venueChatEmail.service'
import { sendServiceMessage, WhatsappCloudApiError } from './whatsapp.service'
import { tryRouteSupport } from './support/router.service'
import { recordSupportDeliveryFailure } from './support/delivery.service'
import { isRelayOperatorPhone } from './support/registeredPhone.service'
import { avisoParaElCliente } from './whatsappAvisoAlCliente.service'
import { supportPhoneNumberId } from '@/config/supportWhatsapp'

// Meta Cloud API inbound message shape (only fields we read; rest preserved as rawBody).
interface CloudApiInboundMessage {
  id: string
  from: string
  type: string
  text?: { body: string }
  context?: { id: string }
  timestamp: string
  [key: string]: unknown
}

interface CloudApiStatusEvent {
  id: string
  status: string
  [key: string]: unknown
}

interface CloudApiChange {
  field: string
  value: {
    metadata?: { phone_number_id?: string; display_phone_number?: string }
    messages?: CloudApiInboundMessage[]
    statuses?: CloudApiStatusEvent[]
    [key: string]: unknown
  }
}

interface CloudApiWebhookPayload {
  entry?: { changes?: CloudApiChange[] }[]
}

// Reply templates kept as constants so tests can match them with substring asserts.
const REPLY_ACTIVATION_OK =
  '✅ Listo. A partir de ahora recibirás aquí los mensajes que te manden los clientes desde tu sitio Avoqado.\n\nPara contestarle a un cliente, mantén presionado su mensaje y toca "Responder".'
const REPLY_ACTIVATION_INVALID =
  '❌ Ese código no es válido o ya expiró. Genera uno nuevo desde tu dashboard de Avoqado en Configuración → Chat con clientes.'
const REPLY_DEACTIVATE_REDIRECT = 'Para desactivar el chat, hazlo desde tu dashboard de Avoqado en Configuración → Chat con clientes.'
const REPLY_SESSION_CLOSED = 'Esta conversación ya cerró. El cliente ya no está esperando una respuesta.'
const REPLY_NO_CONTEXT = '⚠️ ¿A qué cliente le contestas? Mantén presionado el mensaje del cliente y toca "Responder".'
const REPLY_NON_TEXT =
  'Por ahora solo puedo reenviar texto. Por favor escribe tu respuesta como texto y mantén presionado el mensaje del cliente para citarlo.'

const ACTIVAR_REGEX = /^ACTIVAR\s+([A-Z0-9]{12})\s*$/i
const DESACTIVAR_REGEX = /^DESACTIVAR\b/i
const NON_TEXT_TYPES = new Set(['image', 'audio', 'video', 'sticker', 'document', 'location'])

// Process an entire Meta webhook delivery. Returns once all entries are processed.
// Throws if any individual message throws — caller should return 5xx so Meta retries.
export async function processWhatsappWebhook(payload: CloudApiWebhookPayload): Promise<void> {
  const entries = payload?.entry ?? []
  const failures: unknown[] = []
  for (const entry of entries) {
    const changes = entry.changes ?? []
    for (const change of changes) {
      try {
        if (change.field === 'messages') {
          await processMessagesChange(change)
        } else if (change.field === 'smb_message_echoes' || change.field === 'history') {
          // Coexistence-only fields: they only ever exist for the sales number.
          if (whichNumber(change) === 'SALES') await storeSalesMessages(change)
          else logger.warn('WhatsApp coexistence field from a number that is not the sales one; ignored', fieldInfo(change))
        } else if (change.field === 'message_template_status_update') {
          await handleTemplateStatusUpdate(change.value)
        } else {
          // account_update carries PARTNER_REMOVED (the sales number lost its API connection).
          logger.warn('Unknown webhook field', { field: change.field, event: change.value?.event })
        }
      } catch (err) {
        failures.push(err)
      }
    }
  }
  if (failures.length) throw failures[0]
}

async function processMessagesChange(change: CloudApiChange) {
  const statuses = change.value.statuses ?? []
  const failures: unknown[] = []
  for (const s of statuses) {
    try {
      logger.info('WhatsApp status event', { wamid: s.id, status: s.status })
      // Tarjetas de regalo (1b S3, Q2/Q103): Meta no pudo entregar ESE mensaje ⇒ la tarjeta pasa a «No se entregó». Si truena,
      // el error sube y el controlador responde 500: Meta reintenta y el CAS lo vuelve idempotente.
      if (s.status === 'failed') {
        const results = await Promise.allSettled([
          marcarEntregaFallidaPorMensaje(s.id),
          recordSupportDeliveryFailure(s.id, change.value.metadata?.phone_number_id ?? ''),
        ])
        for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
      }
    } catch (err) {
      failures.push(err)
    }
  }

  const messages = change.value.messages ?? []
  if (!messages.length) {
    if (failures.length) throw failures[0]
    return
  }
  const number = whichNumber(change)
  if (number === 'SALES') {
    await storeSalesMessages(change)
    if (failures.length) throw failures[0]
    return
  }
  if (number === 'OTHER') {
    // Fail closed: only the central and the support numbers ever auto-reply.
    logger.warn('WhatsApp messages for a number that is neither central, sales nor support; not answered', fieldInfo(change))
    if (failures.length) throw failures[0]
    return
  }
  for (const msg of messages) {
    try {
      const receiverId = change.value.metadata!.phone_number_id!
      if (number === 'SUPPORT') await processSupportMessage(msg, receiverId)
      else await processInboundMessage(msg, receiverId)
    } catch (err) {
      failures.push(err)
    }
  }
  if (failures.length) throw failures[0]
}

// Which of OUR numbers a change belongs to, by the id Meta stamps on every delivery. Sales is checked first: if both env
// vars ever hold the same id, the central goes quiet instead of auto-replying to a prospect. T-F14 (ruling T-P1): the support
// has its own number; supportPhoneNumberId() is null when it is unset or equal to the central or sales one (support off).
function whichNumber(change: CloudApiChange): 'SALES' | 'CENTRAL' | 'SUPPORT' | 'OTHER' {
  const id = change.value?.metadata?.phone_number_id
  if (!id) return 'OTHER'
  if (id === process.env.WHATSAPP_SALES_PHONE_NUMBER_ID) return 'SALES'
  if (id === supportPhoneNumberId()) return 'SUPPORT'
  if (id === process.env.WHATSAPP_PHONE_NUMBER_ID) return 'CENTRAL'
  return 'OTHER'
}

const fieldInfo = (change: CloudApiChange) => ({ field: change.field, phoneNumberId: change.value?.metadata?.phone_number_id ?? null })

interface MetaMessage {
  id?: string
  from?: string
  to?: string
  timestamp?: string
  type?: string
  [key: string]: unknown
}

interface HistoryChunk {
  errors?: unknown[]
  threads?: { id?: string; messages?: MetaMessage[] }[]
}

const SALES_BATCH = 500

// Sales number (CRM phase 3, coexistence): store and NEVER reply. Nothing here may call a sender. The wamid is unique, so a
// Meta retry, a history chunk sent twice or a message seen live and in history land once. One history delivery can hold
// thousands of messages, hence the batches; a failed batch throws, the controller answers 500 and Meta retries the rest.
async function storeSalesMessages(change: CloudApiChange): Promise<void> {
  const value = change.value
  const phoneNumberId = value.metadata!.phone_number_id!
  const rows: Prisma.CrmWhatsappMessageCreateManyInput[] = []
  const add = (m: MetaMessage, contact: string | undefined, direction: 'ENTRA' | 'SALE', origin: string, contactName?: string) => {
    if (!m.id || !contact) return logger.warn('WhatsApp sales message without id or contact; skipped', { origin, wamid: m.id })
    const content = m[m.type ?? ''] as { body?: string; caption?: string } | undefined
    const seconds = Number(m.timestamp)
    rows.push({
      wamid: m.id,
      phoneNumberId,
      contactPhone: canonicalPhoneE164(contact) ?? `+${contact.replace(/\D/g, '')}`,
      contactName: contactName ?? null,
      direction,
      origin,
      type: m.type ?? 'unknown',
      body: content?.body ?? content?.caption ?? null,
      sentAt: seconds > 0 ? new Date(seconds * 1000) : new Date(),
      raw: m as Prisma.InputJsonValue,
    })
  }

  if (change.field === 'messages') {
    const contacts = (value.contacts as { wa_id?: string; profile?: { name?: string } }[] | undefined) ?? []
    const names = new Map(contacts.map(c => [c.wa_id, c.profile?.name]))
    for (const m of value.messages ?? []) add(m, m.from, 'ENTRA', 'MENSAJE', names.get(m.from))
  } else if (change.field === 'smb_message_echoes') {
    // What the founder sent from the WhatsApp Business app on his phone.
    for (const m of (value.message_echoes as MetaMessage[] | undefined) ?? []) add(m, m.to, 'SALE', 'ECO')
  } else {
    for (const chunk of (value.history as HistoryChunk[] | undefined) ?? []) {
      // 2593109 = the business turned history sharing off in the app: there is nothing to store.
      if (chunk.errors?.length) logger.warn('WhatsApp sales history not shared by Meta', { errors: chunk.errors })
      for (const thread of chunk.threads ?? []) {
        for (const m of thread.messages ?? []) add(m, thread.id, m.from === thread.id ? 'ENTRA' : 'SALE', 'HISTORIAL')
      }
    }
  }

  for (let i = 0; i < rows.length; i += SALES_BATCH) {
    await prisma.crmWhatsappMessage.createMany({ data: rows.slice(i, i + SALES_BATCH), skipDuplicates: true })
  }
  logger.info('WhatsApp sales messages stored', { field: change.field, count: rows.length })
}

// T-F14 (ruling T-P1): the support number only ever reaches the support router, and its raw text is never stored. Since T-F15
// the router never answers 'LEGACY' to a person's message on this number (a relay operator, a non-text message, ACTIVAR or a
// relay quote are support messages here). This fallback is only for a sender that is not a phone, or an event already stored
// under another route: recorded as ignored, never handed to the relay, whose replies would leave from the central number.
async function processSupportMessage(msg: CloudApiInboundMessage, receiverId: string): Promise<void> {
  if (typeof msg.id !== 'string' || typeof msg.from !== 'string' || typeof msg.type !== 'string') return
  const phone = canonicalPhoneE164(msg.from)
  const routed = phone
    ? await tryRouteSupport({
        receiverId,
        wamid: msg.id,
        phone,
        type: msg.type,
        body: typeof msg.text?.body === 'string' ? msg.text.body : '',
        timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : '',
        ...(typeof msg.context?.id === 'string' ? { contextId: msg.context.id } : {}),
      })
    : 'LEGACY'
  if (routed !== 'LEGACY') return
  const now = new Date()
  const ignored = {
    routedAs: 'SUPPORT_IGNORED' as const,
    processedAt: now,
    supportTombstoneUntil: new Date(now.getTime() + 90 * 86400_000),
  }
  // An event already stored keeps what it stored (a retry, or an old route): only a new one is written.
  await prisma.whatsappInboundEvent.upsert({
    where: { wamid: msg.id },
    update: {},
    create: {
      wamid: msg.id,
      receiverId,
      fromPhone: phone ?? '',
      messageType: msg.type,
      rawBody: { id: msg.id, type: msg.type },
      ...ignored,
    },
  })
}

async function processInboundMessage(msg: CloudApiInboundMessage, receiverId: string): Promise<void> {
  if (typeof msg.id !== 'string' || typeof msg.from !== 'string' || typeof msg.type !== 'string') return
  const fromPhone = normalizePhoneE164(msg.from) || `+${msg.from}`

  // Idempotency: upsert by wamid (unique). If we've seen this wamid before,
  // we still want the record to exist but skip routing on the retry.
  const event = await prisma.whatsappInboundEvent.upsert({
    where: { wamid: msg.id },
    update: {},
    create: {
      wamid: msg.id,
      receiverId,
      fromPhone,
      messageType: msg.type,
      rawBody: msg as unknown as object,
    },
  })

  if (event.processedAt) {
    logger.info('Skipping fully-processed inbound message', { wamid: msg.id })
    return
  }

  // Window upsert unconditional — every inbound refreshes the 24h service window.
  await prisma.whatsappContactWindow.upsert({
    where: { phone: fromPhone },
    create: { phone: fromPhone, lastInboundAt: new Date() },
    update: { lastInboundAt: new Date() },
  })

  await routeAndReply(msg, fromPhone, event.id)

  await prisma.whatsappInboundEvent.update({
    where: { id: event.id },
    data: { processedAt: new Date() },
  })
}

async function routeAndReply(msg: CloudApiInboundMessage, fromPhone: string, eventId: string): Promise<void> {
  // The central number also sends reminders, receipts and codes to END CUSTOMERS, and they write back. The replies below are wording
  // for the business: they only go to a phone linked to the venue chat (hz:b59097b3:D1).
  const isVenue = await isRelayOperatorPhone(fromPhone, prisma)

  if (msg.type === 'text' && msg.text?.body) {
    const body = msg.text.body

    // ACTIVAR <12-char token> — onboarding command.
    const activarMatch = body.match(ACTIVAR_REGEX)
    if (activarMatch) {
      const token = activarMatch[1].toUpperCase()
      const res = await handleActivationCommand({ token, senderPhone: fromPhone })
      const replyBody = res.outcome === 'INVALID' ? REPLY_ACTIVATION_INVALID : REPLY_ACTIVATION_OK
      await idempotentReply(eventId, fromPhone, replyBody)
      await prisma.whatsappInboundEvent.update({
        where: { id: eventId },
        data: { routedAs: res.outcome === 'INVALID' ? 'ACTIVATION_FAILED' : 'ACTIVATION_CONSUMED' },
      })
      return
    }

    // DESACTIVAR — redirect to dashboard (no destructive action via WhatsApp).
    if (isVenue && DESACTIVAR_REGEX.test(body)) {
      await idempotentReply(eventId, fromPhone, REPLY_DEACTIVATE_REDIRECT)
      await prisma.whatsappInboundEvent.update({
        where: { id: eventId },
        data: { routedAs: 'DEACTIVATION_REDIRECT' },
      })
      return
    }

    // Quote-reply (context.id present): venue replied by quoting a relay template.
    if (msg.context?.id) {
      await routeQuoteReply(msg, fromPhone, eventId, isVenue)
      return
    }

    if (!isVenue) {
      await replyToCustomer(fromPhone, eventId)
      return
    }

    // Text without context.id from a venue — they typed without quoting.
    await idempotentReply(eventId, fromPhone, REPLY_NO_CONTEXT)
    await prisma.whatsappInboundEvent.update({
      where: { id: eventId },
      data: { routedAs: 'VENUE_REPLY_NO_CONTEXT' },
    })
    return
  }

  // Non-text media types — politely reject (v1 is text-only).
  if (NON_TEXT_TYPES.has(msg.type)) {
    if (!isVenue) {
      await replyToCustomer(fromPhone, eventId)
      return
    }
    await idempotentReply(eventId, fromPhone, REPLY_NON_TEXT)
    await prisma.whatsappInboundEvent.update({
      where: { id: eventId },
      data: { routedAs: 'NON_TEXT_REJECTED' },
    })
    return
  }

  // Anything else (unknown types, system messages, reactions): log, no reply
  // (avoids accidental reply loops on unknown payload shapes).
  await prisma.whatsappInboundEvent.update({
    where: { id: eventId },
    data: { routedAs: 'IGNORED' },
  })
}

// A customer, not a venue: say nobody reads this number and where to ask. Routed as IGNORED (it reaches no venue); `replySentAt` tells
// whether they were answered.
async function replyToCustomer(fromPhone: string, eventId: string): Promise<void> {
  const aviso = await avisoParaElCliente(eventId, fromPhone)
  if (aviso) await idempotentReply(eventId, fromPhone, aviso)
  await prisma.whatsappInboundEvent.update({ where: { id: eventId }, data: { routedAs: 'IGNORED' } })
}

async function routeQuoteReply(msg: CloudApiInboundMessage, fromPhone: string, eventId: string, isVenue: boolean): Promise<void> {
  const contextId = msg.context!.id
  const original = await prisma.venueChatMessage.findUnique({
    where: { whatsappMessageId: contextId },
    include: { session: { include: { venue: true } } },
  })

  // Quoting something that never was a relay message: a customer answering their reminder or receipt.
  if (!original && !isVenue) {
    await replyToCustomer(fromPhone, eventId)
    return
  }

  const sessionOk =
    original && original.session.venue.whatsappContactMode === 'RELAY' && original.session.venue.whatsappOptInPhone === fromPhone

  if (!sessionOk) {
    // Either: no such relay message, or venue is no longer in RELAY mode, or
    // sender phone doesn't match the venue's opt-in phone (potential hijack).
    await prisma.whatsappInboundEvent.update({
      where: { id: eventId },
      data: { routedAs: 'VENUE_REPLY_ORPHAN' },
    })
    return
  }

  if (original.session.status !== 'OPEN') {
    await idempotentReply(eventId, fromPhone, REPLY_SESSION_CLOSED)
    await prisma.whatsappInboundEvent.update({
      where: { id: eventId },
      data: { routedAs: 'VENUE_REPLY_ROUTED', routedSessionId: original.sessionId },
    })
    return
  }

  // Persist the venue reply. @unique on whatsappMessageId makes the insert
  // idempotent — Meta retries land on P2002 and we swallow it.
  let persisted = true
  try {
    await prisma.venueChatMessage.create({
      data: {
        sessionId: original.sessionId,
        direction: 'INBOUND_FROM_VENUE',
        body: msg.text?.body ?? '',
        whatsappMessageId: msg.id,
        whatsappContextId: contextId,
      },
    })
    await prisma.venueChatSession.update({
      where: { id: original.sessionId },
      data: { lastActivityAt: new Date() },
    })
  } catch (err: unknown) {
    if ((err as { code?: string }).code !== 'P2002') throw err
    persisted = false
  }

  await prisma.whatsappInboundEvent.update({
    where: { id: eventId },
    data: { routedAs: 'VENUE_REPLY_ROUTED', routedSessionId: original.sessionId },
  })

  // Fire-and-forget email notification to the customer. Idempotent on
  // Meta-retry: P2002 path above sets persisted=false so we don't re-notify
  // when the venue reply was already stored on an earlier delivery.
  if (persisted) {
    maybeSendVenueReplyEmail(original.sessionId).catch(err => {
      logger.error('[Webhook] maybeSendVenueReplyEmail failed', { sessionId: original.sessionId, err })
    })
  }
}

// Idempotent reply: skip the Cloud API call if a reply was already sent for
// this event. Meta retries the same wamid on transient 5xx; without this
// guard we would send the same reply N times.
async function idempotentReply(eventId: string, toPhone: string, body: string): Promise<void> {
  const event = await prisma.whatsappInboundEvent.findUnique({ where: { id: eventId } })
  if (event?.replySentAt) return
  try {
    const { messageId } = await sendServiceMessage(toPhone, body)
    await prisma.whatsappInboundEvent.update({
      where: { id: eventId },
      data: { replyWamid: messageId, replySentAt: new Date() },
    })
  } catch (err) {
    if (err instanceof WhatsappCloudApiError) {
      logger.error('Bot reply failed', { eventId, code: err.cloudApiErrorCode, msg: err.message })
    }
    throw err
  }
}

interface TemplateStatusValue {
  event?: string
  message_template_name?: string
  reason?: string
  [key: string]: unknown
}

// Surface REJECTED/FLAGGED/PAUSED template status events to ops. APPROVED is
// only logged (informational). Email dispatch is best-effort — never throws
// because Meta retries 5xx and we don't want re-alerts.
async function handleTemplateStatusUpdate(value: unknown): Promise<void> {
  const v = (value || {}) as TemplateStatusValue
  const event = v.event ?? 'UNKNOWN'
  const template = v.message_template_name ?? 'unknown'
  const reason = v.reason ?? 'none'

  logger.warn('WhatsApp template status update', { template, event, reason })

  if (['REJECTED', 'FLAGGED', 'PAUSED'].includes(event)) {
    const email = getWhatsappAdminAlertEmail()
    if (email) {
      // TODO(venue-chat): replace this log with a real email send via the
      // existing email service once the API is identified. For now the WARN
      // log + monitoring on the WhatsApp template state in Meta BM are the
      // safety net.
      logger.error(`[ADMIN ALERT] Template ${template} ${event}: ${reason} → notify ${email}`)
    } else {
      logger.error(`[ADMIN ALERT] Template ${template} ${event}: ${reason} (no WHATSAPP_ADMIN_ALERT_EMAIL set)`)
    }
  }
}
