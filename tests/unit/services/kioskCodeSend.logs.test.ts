/**
 * Kiosco de llegadas: el código viaja por correo o WhatsApp y NO debe quedar en los logs, ni el destinatario completo ni el asunto.
 * Se espía el logger real; `07` es el código de la prueba.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'

const mockSend = jest.fn()
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...a: unknown[]) => mockSend(...a) } })) }))

const db = prisma as unknown as { venue: { findUnique: jest.Mock } }
let email: any
let whatsapp: any
let olvidarDemos: () => void

const CORREO = 'ana.lopez@gmail.com'
const TELEFONO = '+525512345665'
const registrado = () => {
  const todo = (['info', 'warn', 'error', 'debug'] as const).flatMap(n => (logger[n] as unknown as jest.SpyInstance).mock.calls)
  return JSON.stringify(todo)
}

beforeAll(() => {
  process.env.RESEND_API_KEY = 're_test_kiosco_logs'
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-phone-id'
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token'
  jest.isolateModules(() => {
    email = require('@/services/email.service').default
    whatsapp = require('@/services/whatsapp.service')
    olvidarDemos = require('@/services/demo/candadoDemo').__olvidarNegociosDemoParaPruebas
  })
})

beforeEach(() => {
  for (const n of ['info', 'warn', 'error', 'debug'] as const) jest.spyOn(logger, n).mockImplementation((() => logger) as any)
  olvidarDemos()
  db.venue.findUnique.mockResolvedValue({ status: 'ACTIVE' })
  mockSend.mockReset().mockResolvedValue({ data: { id: 'msg_1' }, error: null })
})
afterEach(() => jest.restoreAllMocks())

describe('sendKioskCodeEmail', () => {
  it('manda el código en el cuerpo y no en el asunto', async () => {
    await expect(email.sendKioskCodeEmail(CORREO, '07')).resolves.toBe(true)
    const enviado = mockSend.mock.calls[0][0]
    expect(enviado.subject).toBe('Tu código de llegada')
    expect(enviado.html).toContain('07')
    expect(enviado.text).toBe('Tu código para registrar tu llegada es 07. Sirve mientras esté abierto el registro de tu clase.')
  })

  it.each([
    ['con éxito', () => mockSend.mockResolvedValue({ data: { id: 'msg_1' }, error: null }), CORREO],
    [
      'con rechazo de Resend',
      () =>
        mockSend.mockResolvedValue({ data: null, error: { name: 'validation_error', message: `bad ${CORREO} Tu código de llegada 07` } }),
      CORREO,
    ],
    ['con una excepción', () => mockSend.mockRejectedValue(new Error(`boom ${CORREO} 07`)), CORREO],
    ['con el correo descartado por el filtro', () => undefined, 'ana@example.com'],
  ])('%s: ningún log lleva el correo completo, el asunto ni el código', async (_n, preparar, destino) => {
    preparar()
    await email.sendKioskCodeEmail(destino, '07')
    const log = registrado()
    expect(log).not.toContain(destino)
    expect(log).not.toContain('llegada')
    expect(log).not.toContain('07')
    expect(log).toContain('•••@')
  })

  it('sin logSeguro, los logs de sendEmail son los de hoy', async () => {
    await email.sendEmail({ to: CORREO, subject: 'Asunto normal', html: '<p>x</p>' })
    expect(logger.info).toHaveBeenCalledWith('📧 Email sent successfully:', { id: 'msg_1', to: CORREO })

    mockSend.mockResolvedValue({ data: null, error: { name: 'x', message: 'rechazado' } })
    await email.sendEmail({ to: 'ana@example.com', subject: 'Asunto normal', html: '<p>x</p>' })
    expect(logger.warn).toHaveBeenCalledWith('📧 Skipped undeliverable recipient', {
      to: 'ana@example.com',
      reason: 'RESERVED_DOMAIN',
      source: 'emailService.sendEmail',
      subject: 'Asunto normal',
    })
    await email.sendEmail({ to: CORREO, subject: 'Asunto normal', html: '<p>x</p>' })
    expect(logger.error).toHaveBeenCalledWith('📧 Failed to send email:', { name: 'x', message: 'rechazado' })
  })
})

describe('sendOtpWhatsApp con logSeguro', () => {
  const fetchReal = global.fetch
  afterAll(() => {
    global.fetch = fetchReal
  })

  it('con éxito: ningún log lleva el teléfono completo ni el código', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ messages: [{ id: 'wamid.OTP1' }] }) }) as any
    await expect(whatsapp.sendOtpWhatsApp(TELEFONO, '07', { logSeguro: true })).resolves.toBe(true)
    const log = registrado()
    expect(log).not.toContain('5512345665')
    expect(log).not.toContain('07')
    expect(log).toContain('…65')
  })

  it('con rechazo de Meta: ningún log lleva el teléfono completo ni el código', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: `bad ${TELEFONO} 07`, code: 131000 } }) }) as any
    await expect(whatsapp.sendOtpWhatsApp(TELEFONO, '07', { logSeguro: true })).rejects.toThrow(/Error al enviar WhatsApp/)
    const log = registrado()
    expect(log).not.toContain('5512345665')
    expect(log).not.toContain('07')
  })

  it('sin logSeguro, el log de rechazo dice qué contestó Meta, con el teléfono tapado', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'bad', code: 1 } }) }) as any
    await expect(whatsapp.sendOtpWhatsApp(TELEFONO, '123456')).rejects.toThrow()
    expect(logger.error).toHaveBeenCalledWith('WhatsApp API error: bad', { phone: '…65', template: 'otp_verify', status: 400 })
  })
})

// hz:aadb4841:D3: quien leía el registro sabía a qué teléfono le salió un código, un recibo o una tarjeta de regalo.
describe('🔴 ningún envío de WhatsApp deja el teléfono completo en el registro, tampoco sin logSeguro', () => {
  const fetchReal = global.fetch
  afterAll(() => {
    global.fetch = fetchReal
  })
  const conNumero = { contacts: [{ input: '525512345665', wa_id: '525512345665' }] }
  const RESPUESTAS: [string, () => jest.Mock][] = [
    ['con éxito', () => jest.fn().mockResolvedValue({ ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) })],
    [
      'con rechazo de Meta',
      () => jest.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'bad' } }) }),
    ],
    ['sin folio en la respuesta', () => jest.fn().mockResolvedValue({ ok: true, json: async () => conNumero })],
    ['sin red', () => jest.fn().mockRejectedValue(new Error('fetch failed'))],
  ]
  const ENVIOS: [string, () => Promise<unknown>][] = [
    ['código', () => whatsapp.sendOtpWhatsApp(TELEFONO, '123456')],
    ['recibo', () => whatsapp.sendReceiptWhatsApp(TELEFONO, { venueName: 'V', totalAmount: '1', receiptUrl: 'https://x.io/r' })],
    ['texto', () => whatsapp.sendServiceMessage(TELEFONO, 'hola')],
  ]
  for (const [envio, mandar] of ENVIOS) {
    it.each(RESPUESTAS)(`${envio}, %s`, async (caso, respuesta) => {
      global.fetch = respuesta() as any
      await mandar().catch(() => undefined)
      const log = registrado()
      expect(log).not.toContain('5512345665')
      if (!(envio === 'texto' && caso === 'sin red')) expect(log).toContain('…65') // ese fallo lo registra quien llama
    })
  }
})
