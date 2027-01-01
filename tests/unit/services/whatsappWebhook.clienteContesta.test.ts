/**
 * hz:b59097b3:D1: un CLIENTE contesta un aviso que Avoqado le mandó desde el número central. Antes recibía los textos hechos para el
 * negocio («¿A qué cliente le contestas?»), y si citaba el mensaje no recibía nada.
 * `isRelayOperatorPhone` va sin mock a propósito: es quien distingue al negocio del cliente, y si desaparece esto debe tronar.
 */
jest.mock('@/services/whatsapp.service', () => ({
  sendServiceMessage: jest.fn().mockResolvedValue({ messageId: 'wamid.RESPUESTA' }),
  WhatsappCloudApiError: class WhatsappCloudApiError extends Error {},
}))
jest.mock('@/services/giftCards/giftCardDelivery.service', () => ({ marcarEntregaFallidaPorMensaje: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/venueChatActivation.service', () => ({ handleActivationCommand: jest.fn().mockResolvedValue({ outcome: 'OK' }) }))
jest.mock('@/services/venueChatEmail.service', () => ({ maybeSendVenueReplyEmail: jest.fn().mockResolvedValue(undefined) }))

import { handleActivationCommand } from '@/services/venueChatActivation.service'
import { sendServiceMessage } from '@/services/whatsapp.service'
import { processWhatsappWebhook } from '@/services/whatsappWebhook.service'
import prisma from '@/utils/prismaClient'

const CENTRAL = '111000111'
const CLIENTA = '5215511112222'
const LLEGO = new Date()
const db = prisma as any
const enviar = sendServiceMessage as jest.Mock

const entra = (msg: Record<string, unknown>) =>
  processWhatsappWebhook({
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: { metadata: { phone_number_id: CENTRAL }, messages: [{ id: 'wamid.X', from: CLIENTA, timestamp: '1', ...msg }] } as any,
          },
        ],
      },
    ],
  })
const texto = (body: string, extra: Record<string, unknown> = {}) => entra({ type: 'text', text: { body }, ...extra })
const respuesta = (): string => enviar.mock.calls[0][1]
const ruta = () => db.whatsappInboundEvent.update.mock.calls.map((c: any[]) => c[0].data.routedAs).filter(Boolean)

beforeEach(() => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = CENTRAL
  db.whatsappInboundEvent.upsert.mockResolvedValue({ id: 'ev1', processedAt: null })
  db.whatsappInboundEvent.update.mockResolvedValue({})
  db.whatsappInboundEvent.findUnique.mockResolvedValue({ id: 'ev1', replySentAt: null, receivedAt: LLEGO })
  db.whatsappInboundEvent.findFirst.mockResolvedValue(null) // nada contestado en la última hora
  db.whatsappContactWindow.upsert.mockResolvedValue({})
  db.venueChatMessage.findUnique.mockResolvedValue(null)
  db.venue.findFirst.mockResolvedValue(null) // no es el teléfono de un negocio
  db.reservation.findFirst.mockResolvedValue(null)
  db.customer.findFirst.mockResolvedValue(null)
  db.digitalReceipt.findFirst.mockResolvedValue(null)
})

describe('un cliente contesta al número central', () => {
  it.each([
    ['un texto suelto', () => texto('ya no puedo ir')],
    ['un texto que cita el aviso', () => texto('Sí, confirmo', { context: { id: 'wamid.RECORDATORIO' } })],
    ['una foto', () => entra({ type: 'image', image: {} })],
    ['una nota de voz', () => entra({ type: 'audio', audio: {} })],
    ['«desactivar» los avisos', () => texto('Desactivar mensajes')],
  ])('%s: le dice que nadie lo lee, nunca el texto del negocio', async (_caso, mandar) => {
    await mandar()

    expect(enviar).toHaveBeenCalledTimes(1)
    expect(respuesta()).toContain('sólo manda avisos')
    expect(respuesta()).toContain('no le llegó al negocio')
    expect(respuesta()).not.toMatch(/cliente|dashboard|reenviar/i)
    expect(ruta()).toEqual(['IGNORED'])
  })

  it('con una cita próxima le da el nombre y el teléfono de ese negocio', async () => {
    db.reservation.findFirst.mockResolvedValueOnce({ venue: { name: 'Estética Luna', phone: '55 1234 5678' } })
    await texto('ya no puedo ir')

    expect(respuesta()).toContain('*Estética Luna*')
    expect(respuesta()).toContain('+525512345678')
    // El teléfono se guardó de varias formas: todas son la misma persona.
    const donde = db.reservation.findFirst.mock.calls[0][0].where
    expect(donde.OR[0].guestPhone.in).toEqual(expect.arrayContaining(['+525511112222', '5511112222', '525511112222', '+5215511112222']))
    expect(donde.venue).toEqual({ status: { not: 'LIVE_DEMO' } })
  })

  it('una cita cancelada no le gana a la vigente: sólo cuenta si no hay otra', async () => {
    await texto('hola')
    const [vigente, respaldo] = db.reservation.findFirst.mock.calls.map((c: any[]) => c[0].where)
    expect(vigente.status).toEqual({ not: 'CANCELLED' })
    expect(vigente.endsAt).toEqual({ gte: expect.any(Date) }) // la que ya empezó también es la suya: «voy tarde»
    expect(respaldo.status).toBeUndefined() // también se contesta el aviso de cancelación
    expect(respaldo.startsAt).toEqual({ gte: expect.any(Date) })
  })

  it('a quien sólo se le mandó el ticket, sin ficha ni cita, le da el negocio de ese ticket', async () => {
    db.digitalReceipt.findFirst.mockResolvedValueOnce({ payment: { venue: { name: 'Café Mar', phone: '5587654321' } } })
    await texto('¿me mandan la factura?')

    expect(respuesta()).toContain('*Café Mar*, comunícate directo al +525587654321')
    const donde = db.digitalReceipt.findFirst.mock.calls[0][0].where
    expect(donde.recipientPhone.in).toEqual(expect.arrayContaining(['5511112222', '+525511112222']))
    expect(donde.payment).toEqual({ venue: { status: { not: 'LIVE_DEMO' } } })
  })

  it('sin cita próxima usa la de estos días; sin citas, su última compra de estos días', async () => {
    db.reservation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ venue: { name: 'Estudio Sol', phone: null } })
    await texto('gracias')
    expect(respuesta()).toContain('*Estudio Sol*')
    expect(respuesta()).not.toMatch(/null|undefined/)

    enviar.mockClear()
    db.customer.findFirst.mockResolvedValueOnce({ venue: { name: 'Café Mar', phone: '+525587654321' } })
    await texto('gracias')
    expect(respuesta()).toContain('*Café Mar*')
    expect(respuesta()).toContain('+525587654321')
  })

  it('si no se sabe de qué negocio es, no inventa uno', async () => {
    await texto('hola')
    expect(respuesta()).toContain('comunícate directo con el negocio')
    expect(respuesta()).not.toMatch(/\*|\+52/)
  })

  it('si ya se le contestó en la última hora, no insiste (dos contestadoras no se quedan hablando solas)', async () => {
    db.whatsappInboundEvent.findFirst.mockResolvedValue({ id: 'ev0' })
    await texto('¿hola?')

    expect(enviar).not.toHaveBeenCalled()
    expect(ruta()).toEqual(['IGNORED'])
    const donde = db.whatsappInboundEvent.findFirst.mock.calls[0][0].where
    expect(donde.fromPhone).toBe(db.whatsappInboundEvent.upsert.mock.calls[0][0].create.fromPhone)
    const [contestado, enCamino] = donde.OR
    expect(Date.now() - contestado.replySentAt.gt.getTime()).toBeGreaterThanOrEqual(3600_000 - 5_000)
    // Tres fotos juntas llegan a la vez: contesta la primera y las demás callan. Un tipo que nunca contesta (reacción, contacto) no cuenta: callaría al que sí.
    expect(enCamino.processedAt).toBeNull()
    expect(enCamino.messageType.in).toEqual(expect.arrayContaining(['text', 'image', 'audio']))
    expect(enCamino.messageType.in).not.toEqual(expect.arrayContaining(['reaction']))
    expect(enCamino.messageType.in).not.toEqual(expect.arrayContaining(['contacts']))
    expect(enCamino.OR).toEqual([{ receivedAt: { lt: LLEGO, gt: expect.any(Date) } }, { receivedAt: LLEGO, id: { lt: 'ev1' } }])
  })

  it('una reacción sigue sin contestarse', async () => {
    await entra({ type: 'reaction', reaction: { emoji: '👍' } })
    expect(enviar).not.toHaveBeenCalled()
  })
})

describe('el negocio ligado al chat sigue igual', () => {
  beforeEach(() => db.venue.findFirst.mockResolvedValue({ id: 'v1' }))

  it.each([
    ['un texto sin citar', () => texto('ya le contesto'), '¿A qué cliente le contestas?', 'VENUE_REPLY_NO_CONTEXT'],
    ['una foto', () => entra({ type: 'image', image: {} }), 'solo puedo reenviar texto', 'NON_TEXT_REJECTED'],
    ['DESACTIVAR', () => texto('DESACTIVAR'), 'Para desactivar el chat', 'DEACTIVATION_REDIRECT'],
    [
      'DESACTIVAR citando un mensaje (no se le reenvía a la clienta)',
      () => texto('DESACTIVAR', { context: { id: 'wamid.RELAY' } }),
      'Para desactivar el chat',
      'DEACTIVATION_REDIRECT',
    ],
  ])('%s', async (_caso, mandar, esperado, rutaEsperada) => {
    await mandar()
    expect(respuesta()).toContain(esperado)
    expect(ruta()).toEqual([rutaEsperada])
    expect(db.reservation.findFirst).not.toHaveBeenCalled()
  })

  it('citar un mensaje que no es del chat sigue callado', async () => {
    await texto('ok', { context: { id: 'wamid.OTRO' } })
    expect(enviar).not.toHaveBeenCalled()
    expect(ruta()).toEqual(['VENUE_REPLY_ORPHAN'])
  })
})

it('ACTIVAR se atiende antes de saber si es negocio: quien se está ligando todavía no lo es', async () => {
  await texto('ACTIVAR ABCDEF123456')
  expect(handleActivationCommand).toHaveBeenCalledTimes(1)
  expect(ruta()).toEqual(['ACTIVATION_CONSUMED'])
})

it('citar un mensaje del chat desde otro teléfono sigue callado: no se le dice nada a quien no es el negocio', async () => {
  db.venueChatMessage.findUnique.mockResolvedValue({
    sessionId: 's1',
    session: { status: 'OPEN', venue: { whatsappContactMode: 'RELAY', whatsappOptInPhone: '+525599998888' } },
  })
  await texto('No soy el negocio', { context: { id: 'wamid.RELAY' } })
  expect(enviar).not.toHaveBeenCalled()
  expect(ruta()).toEqual(['VENUE_REPLY_ORPHAN'])
})
