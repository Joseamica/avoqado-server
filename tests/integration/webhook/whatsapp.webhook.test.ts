import { createHmac } from 'crypto'

import request from 'supertest'

import app from '@/app'
import { sendServiceMessage } from '@/services/whatsapp.service'
import prisma from '@/utils/prismaClient'
import { hashActivationToken } from '@/utils/activationToken'

jest.mock('@/services/venueChatEmail.service', () => ({ maybeSendVenueReplyEmail: jest.fn().mockResolvedValue(undefined) }))

jest.mock('@/services/whatsapp.service', () => ({
  sendServiceMessage: jest.fn().mockResolvedValue({ messageId: 'wamid.TEST_REPLY' }),
  WhatsappCloudApiError: class WhatsappCloudApiError extends Error {
    cloudApiErrorCode = 'TEST'
  },
}))

const APP_SECRET = 'test-app-secret'
const CENTRAL = '111000111'
const VENTAS = '172120185993202'
const TOKEN = 'SUPPORTTEST1'
let orgId: string
let venueId: string
let sessionId: string
// Meta stamps every `messages` delivery with the number that received it; only the central one is ever answered.
const metadata = (phoneNumberId = CENTRAL) => ({ display_phone_number: '525640070001', phone_number_id: phoneNumberId })

function postWebhook(payload: unknown) {
  const body = JSON.stringify(payload)
  const sig = 'sha256=' + createHmac('sha256', APP_SECRET).update(body).digest('hex')
  return request(app).post('/api/v1/webhooks/whatsapp').set('X-Hub-Signature-256', sig).set('Content-Type', 'application/json').send(body)
}

const textMessagePayload = (wamid: string, fromPhone = '525511112222', body = 'hola') => ({
  entry: [
    {
      changes: [
        {
          field: 'messages',
          value: {
            metadata: metadata(),
            messages: [
              {
                id: wamid,
                from: fromPhone,
                type: 'text',
                text: { body },
                timestamp: String(Math.floor(Date.now() / 1000)),
              },
            ],
          },
        },
      ],
    },
  ],
})

describe('POST /api/v1/webhooks/whatsapp (dispatch — integration with real DB)', () => {
  beforeAll(async () => {
    process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token'
    process.env.WHATSAPP_APP_SECRET = APP_SECRET
    process.env.WHATSAPP_PHONE_NUMBER_ID = CENTRAL
    process.env.WHATSAPP_SALES_PHONE_NUMBER_ID = VENTAS
    const org = await prisma.organization.create({
      data: { name: 'Soporte baseline', email: 'support-baseline@test.local', phone: '0000000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { organizationId: orgId, name: 'Soporte baseline', slug: `support-baseline-${orgId}` },
    })
    venueId = venue.id
    const session = await prisma.venueChatSession.create({
      data: { venueId, shortCode: 'S001', customerName: 'Cliente de prueba', requestFingerprintHash: 'test', accessTokenHash: 'test' },
    })
    sessionId = session.id
    await prisma.venueChatMessage.create({
      data: { sessionId, direction: 'INBOUND_FROM_CUSTOMER', body: 'Consulta ficticia', whatsappMessageId: 'wamid.BASELINE_RELAY' },
    })
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    await prisma.venueChatMessage.deleteMany({ where: { sessionId, direction: 'INBOUND_FROM_VENUE' } })
    await prisma.venueWhatsappActivation.deleteMany({ where: { venueId } })
    await prisma.venue.update({ where: { id: venueId }, data: { whatsappContactMode: 'WA_ME_FALLBACK', whatsappOptInPhone: null } })
    await prisma.crmWhatsappMessage.deleteMany({ where: { wamid: { startsWith: 'wamid.TEST_' } } })
    await prisma.whatsappInboundEvent.deleteMany({
      where: { wamid: { startsWith: 'wamid.TEST_' } },
    })
    await prisma.whatsappContactWindow.deleteMany({
      where: { phone: { in: ['+525511112222', '+525500001111'] } },
    })
  })

  afterAll(async () => {
    delete process.env.WHATSAPP_SALES_PHONE_NUMBER_ID
    await prisma.crmWhatsappMessage.deleteMany({ where: { wamid: { startsWith: 'wamid.TEST_' } } })
    await prisma.whatsappInboundEvent.deleteMany({
      where: { wamid: { startsWith: 'wamid.TEST_' } },
    })
    await prisma.whatsappContactWindow.deleteMany({
      where: { phone: { in: ['+525511112222', '+525500001111'] } },
    })
    if (venueId) {
      await prisma.venueChatMessage.deleteMany({ where: { session: { venueId } } })
      await prisma.venueChatSession.deleteMany({ where: { venueId } })
      await prisma.venueWhatsappActivation.deleteMany({ where: { venueId } })
      await prisma.venue.delete({ where: { id: venueId } })
    }
    if (orgId) await prisma.organization.delete({ where: { id: orgId } })
    await prisma.$disconnect()
  })

  it('rejects POST without HMAC signature with 403', async () => {
    const res = await request(app).post('/api/v1/webhooks/whatsapp').set('Content-Type', 'application/json').send({})
    expect(res.status).toBe(403)
  })

  it('activation/deactivation and a relay quote keep their real DB behavior, including a whole-body retry', async () => {
    await prisma.venueWhatsappActivation.create({
      data: { venueId, tokenHash: hashActivationToken(TOKEN), tokenLast4: 'EST1', expiresAt: new Date(Date.now() + 600_000) },
    })
    const payload = textMessagePayload('wamid.TEST_ACTIVATE', '525511112222', `ACTIVAR ${TOKEN}`)
    const change = payload.entry[0].changes[0]
    change.value.messages.push({ ...change.value.messages[0], id: 'wamid.TEST_DEACTIVATE', text: { body: 'DESACTIVAR' } })
    expect((await postWebhook(payload)).status).toBe(200)
    expect((await postWebhook(payload)).status).toBe(200)
    expect(await prisma.venue.findUnique({ where: { id: venueId } })).toMatchObject({
      whatsappContactMode: 'RELAY',
      whatsappOptInPhone: '+525511112222',
    })
    const quote = textMessagePayload('wamid.TEST_QUOTE', '525511112222', 'Respuesta ficticia')
    Object.assign(quote.entry[0].changes[0].value.messages[0], { context: { id: 'wamid.BASELINE_RELAY' } })
    expect((await postWebhook(quote)).status).toBe(200)
    expect((await postWebhook(quote)).status).toBe(200)
    const stored = await prisma.venueChatMessage.findMany({ where: { sessionId, direction: 'INBOUND_FROM_VENUE' }, take: 10 })
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ sessionId, body: 'Respuesta ficticia', whatsappMessageId: 'wamid.TEST_QUOTE' })
    const stranger = textMessagePayload('wamid.TEST_FOREIGN', '525500001111', 'No es el negocio')
    Object.assign(stranger.entry[0].changes[0].value.messages[0], { context: { id: 'wamid.BASELINE_RELAY' } })
    expect((await postWebhook(stranger)).status).toBe(200)
    expect(await prisma.venueChatMessage.count({ where: { sessionId, direction: 'INBOUND_FROM_VENUE' } })).toBe(1)
  })

  it('a mixed delivery only archives SALES AYUDA; SALES wins a receiver collision; OTHER stays ignored', async () => {
    const { sendServiceMessage } = jest.requireMock('@/services/whatsapp.service') as { sendServiceMessage: jest.Mock }
    const sales = textMessagePayload('wamid.TEST_SALES_HELP', '525500001111', 'AYUDA')
    sales.entry[0].changes[0].value.metadata = metadata(VENTAS)
    Object.assign(sales.entry[0].changes[0].value.messages[0], { context: { id: 'wamid.BASELINE_RELAY' } })
    const other = textMessagePayload('wamid.TEST_OTHER_HELP', '525500001111', 'AYUDA')
    other.entry[0].changes[0].value.metadata = metadata('other')
    sales.entry[0].changes.push(other.entry[0].changes[0])
    process.env.WHATSAPP_PHONE_NUMBER_ID = VENTAS
    try {
      expect((await postWebhook(sales)).status).toBe(200)
      expect((await postWebhook(sales)).status).toBe(200)
      expect(await prisma.crmWhatsappMessage.count({ where: { wamid: 'wamid.TEST_SALES_HELP' } })).toBe(1)
      expect(
        await prisma.whatsappInboundEvent.count({ where: { wamid: { in: ['wamid.TEST_SALES_HELP', 'wamid.TEST_OTHER_HELP'] } } }),
      ).toBe(0)
      expect(sendServiceMessage).not.toHaveBeenCalled()
    } finally {
      process.env.WHATSAPP_PHONE_NUMBER_ID = CENTRAL
    }
  })

  it('inserts WhatsappInboundEvent for a new wamid and returns 200', async () => {
    const res = await postWebhook(textMessagePayload('wamid.TEST_NEW1'))
    expect(res.status).toBe(200)
    const ev = await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_NEW1' } })
    expect(ev).not.toBeNull()
    expect(ev?.messageType).toBe('text')
    expect(ev?.processedAt).not.toBeNull()
    // Nobody linked this phone to a venue chat: it is a customer, so the venue nudge is not for them (hz:b59097b3:D1).
    expect(ev?.routedAs).toBe('IGNORED')
    expect(ev?.replySentAt).not.toBeNull()
  })

  it('a phone linked to the venue chat still gets the "no context" nudge', async () => {
    await prisma.venue.update({ where: { id: venueId }, data: { whatsappContactMode: 'RELAY', whatsappOptInPhone: '+525511112222' } })
    await postWebhook(textMessagePayload('wamid.TEST_VENUE1'))
    expect(await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_VENUE1' } })).toMatchObject({
      routedAs: 'VENUE_REPLY_NO_CONTEXT',
    })
    expect((sendServiceMessage as jest.Mock).mock.calls[0][1]).toContain('¿A qué cliente le contestas?')
  })

  it('a customer answering their reminder is told which business to contact, once per hour', async () => {
    const HORA = 3600_000
    const enviar = sendServiceMessage as jest.Mock
    const cita = (dias: number, guestPhone: string, venue: string) =>
      prisma.reservation.create({
        data: {
          venueId: venue,
          confirmationCode: `D1-${dias}-${Date.now()}`,
          startsAt: new Date(Date.now() + dias * 24 * HORA),
          endsAt: new Date(Date.now() + dias * 24 * HORA + HORA),
          blockedEndsAt: new Date(Date.now() + dias * 24 * HORA + HORA),
          duration: 60,
          guestPhone,
        },
      })
    const otro = await prisma.venue.create({
      data: { organizationId: orgId, name: 'Estudio Sol', slug: `support-baseline-sol-${orgId}`, phone: '55 8765 4321' },
    })
    try {
      // Saved without country code, as most reservations are. The next one wins over the far one and over the past one.
      await cita(30, '5500001111', venueId)
      await cita(-2, '5500001111', venueId)
      await cita(1, '5500001111', otro.id)
      const quote = textMessagePayload('wamid.TEST_CLIENTE1', '5215500001111', 'ya no puedo ir')
      Object.assign(quote.entry[0].changes[0].value.messages[0], { context: { id: 'wamid.RECORDATORIO' } })
      expect((await postWebhook(quote)).status).toBe(200)
      expect((await postWebhook(quote)).status).toBe(200) // Meta retries the same delivery
      expect((await postWebhook(textMessagePayload('wamid.TEST_CLIENTE2', '5215500001111', '¿hola?'))).status).toBe(200)

      expect(enviar).toHaveBeenCalledTimes(1)
      expect(enviar.mock.calls[0][1]).toContain('*Estudio Sol*, comunícate directo al +525587654321')
      expect(await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_CLIENTE2' } })).toMatchObject({
        routedAs: 'IGNORED',
        replySentAt: null,
      })

      // Several photos sent together arrive as separate deliveries at the same time: one notice, not one per photo.
      enviar.mockClear()
      enviar.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 150))
        return { messageId: `wamid.OUT_${Date.now()}` }
      })
      const juntas = await Promise.all(
        [1, 2, 3].map(n => postWebhook(textMessagePayload(`wamid.TEST_JUNTAS${n}`, '5215500002222', `foto ${n}`))),
      )
      expect(juntas.map(r => r.status)).toEqual([200, 200, 200])
      expect(enviar).toHaveBeenCalledTimes(1)
    } finally {
      enviar.mockReset().mockResolvedValue({ messageId: 'wamid.TEST_REPLY' })
      await prisma.reservation.deleteMany({ where: { venueId: { in: [venueId, otro.id] } } })
      await prisma.venue.delete({ where: { id: otro.id } })
      await prisma.whatsappContactWindow.deleteMany({ where: { phone: { in: ['+5215500001111', '+5215500002222'] } } })
    }
  })

  it('skips duplicate wamid and returns 200', async () => {
    await postWebhook(textMessagePayload('wamid.TEST_DUP1'))
    const res = await postWebhook(textMessagePayload('wamid.TEST_DUP1'))
    expect(res.status).toBe(200)
    const count = await prisma.whatsappInboundEvent.count({ where: { wamid: 'wamid.TEST_DUP1' } })
    expect(count).toBe(1)
  })

  it('upserts WhatsappContactWindow for the sender phone', async () => {
    await postWebhook(textMessagePayload('wamid.TEST_WIN1', '525500001111'))
    const w = await prisma.whatsappContactWindow.findUnique({ where: { phone: '+525500001111' } })
    expect(w).not.toBeNull()
    expect(w?.lastInboundAt).not.toBeNull()
  })

  it('processes batched messages — duplicate of one does not skip the others', async () => {
    await postWebhook(textMessagePayload('wamid.TEST_BATCH_A'))
    const payload = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: metadata(),
                messages: [
                  { id: 'wamid.TEST_BATCH_A', from: '525511112222', type: 'text', text: { body: 'a' }, timestamp: '1' },
                  { id: 'wamid.TEST_BATCH_B', from: '525511112222', type: 'text', text: { body: 'b' }, timestamp: '1' },
                ],
              },
            },
          ],
        },
      ],
    }
    const res = await postWebhook(payload)
    expect(res.status).toBe(200)
    const b = await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_BATCH_B' } })
    expect(b).not.toBeNull()
  })

  it('handles statuses-only payload (no messages array) — does not persist statuses', async () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                statuses: [{ id: 'wamid.TEST_STATUS_X', status: 'delivered', timestamp: '1', recipient_id: '525511112222' }],
              },
            },
          ],
        },
      ],
    }
    const res = await postWebhook(payload)
    expect(res.status).toBe(200)
    const ev = await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_STATUS_X' } })
    expect(ev).toBeNull()
  })

  // CRM fase 3: the sales number in coexistence. Stored once in the CRM, never answered, and it never touches the central
  // number's tables (its 24 h window would let the central think it may write to a prospect).
  it('sales number: a loose text is stored once in the CRM (also on a Meta retry) and never answered', async () => {
    const { sendServiceMessage } = jest.requireMock('@/services/whatsapp.service') as { sendServiceMessage: jest.Mock }
    sendServiceMessage.mockClear()
    const payload = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: metadata(VENTAS),
                contacts: [{ profile: { name: 'Prospecto' }, wa_id: '5215500001111' }],
                messages: [
                  { id: 'wamid.TEST_SALES1', from: '5215500001111', type: 'text', text: { body: 'hola' }, timestamp: '1762100000' },
                ],
              },
            },
          ],
        },
      ],
    }

    expect((await postWebhook(payload)).status).toBe(200)
    expect((await postWebhook(payload)).status).toBe(200)

    const rows = await prisma.crmWhatsappMessage.findMany({ where: { wamid: 'wamid.TEST_SALES1' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      phoneNumberId: VENTAS,
      contactPhone: '+525500001111',
      contactName: 'Prospecto',
      direction: 'ENTRA',
      body: 'hola',
    })
    expect(sendServiceMessage).not.toHaveBeenCalled()
    expect(await prisma.whatsappInboundEvent.findUnique({ where: { wamid: 'wamid.TEST_SALES1' } })).toBeNull()
    expect(await prisma.whatsappContactWindow.findUnique({ where: { phone: '+525500001111' } })).toBeNull()
  })

  it('sales number: an echo of what the founder sent from his phone is stored as SALE', async () => {
    const res = await postWebhook({
      entry: [
        {
          changes: [
            {
              field: 'smb_message_echoes',
              value: {
                metadata: metadata(VENTAS),
                message_echoes: [
                  {
                    from: '525640070001',
                    to: '5215500001111',
                    id: 'wamid.TEST_ECHO1',
                    timestamp: '1762100001',
                    type: 'text',
                    text: { body: 'te llamo' },
                  },
                ],
              },
            },
          ],
        },
      ],
    })

    expect(res.status).toBe(200)
    const row = await prisma.crmWhatsappMessage.findUnique({ where: { wamid: 'wamid.TEST_ECHO1' } })
    expect(row).toMatchObject({ direction: 'SALE', origin: 'ECO', contactPhone: '+525500001111', body: 'te llamo' })
  })
})
