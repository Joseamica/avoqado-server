import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError } from '@/errors/AppError'
import { hashOtpCode } from '@/lib/otp'

// --- Mocks for the side-effecting collaborators ---
jest.mock('@/services/whatsapp.service', () => ({
  __esModule: true,
  sendOtpWhatsApp: jest.fn().mockResolvedValue(true),
}))

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendOtpCodeEmail: jest.fn().mockResolvedValue(true) },
}))

jest.mock('@/jwt.service', () => ({
  __esModule: true,
  generateCustomerToken: jest.fn(() => 'signed.jwt.token'),
}))
// Fase 1: verifyOtp corre dentro de una transacción y decide el estado de aprobación.
// Esta suite prueba el OTP en sí, así que la activación se simula.
jest.mock('@/services/public/customerBookingAccess.service', () => ({
  __esModule: true,
  activateCustomerAccount: jest.fn(async () => ({ approvalStatus: 'APPROVED', requestsApproval: false, approvalVersion: 0 })),
}))

// Imported AFTER the mocks so the service binds to the mocked modules.
import { requestOtp, verifyOtp } from '@/services/public/otpAuth.public.service'
import { sendOtpWhatsApp } from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import { generateCustomerToken } from '@/jwt.service'
import { activateCustomerAccount } from '@/services/public/customerBookingAccess.service'

const VENUE_ID = 'venue-123'
const PHONE_RAW = '+52 (55) 1234-5678'
const PHONE_NORM = '+525512345678'

describe('OTP Auth Public Service', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    process.env.OTP_PEPPER = 'test-pepper'
    // Re-arm the default resolved values that resetAllMocks() wiped.
    ;(sendOtpWhatsApp as jest.Mock).mockResolvedValue(true)
    ;(emailService.sendOtpCodeEmail as jest.Mock).mockResolvedValue(true)
    ;(generateCustomerToken as jest.Mock).mockReturnValue('signed.jwt.token')
    // Fase 1: la identidad se resuelve dentro de una tx; el mock ejecuta el callback igual.
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
    ;(activateCustomerAccount as jest.Mock).mockResolvedValue({ approvalStatus: 'APPROVED', requestsApproval: false, approvalVersion: 0 })
    // Name-backfill lookup (findGuestNameFromPastReservations) runs on every new-customer
    // path. Default to "no past reservation" so tests that don't care about backfill
    // don't have to mock it; tests below override per-case.
    prismaMock.reservation.findMany.mockResolvedValue([])
    prismaMock.reservation.findFirst.mockResolvedValue(null)
    prismaMock.$queryRaw.mockResolvedValue([]) // phone-path backfill now uses $queryRaw
  })

  // ==========================================
  // requestOtp
  // ==========================================
  describe('requestOtp', () => {
    it('expires prior challenges, stores a HASHED code, sends WhatsApp, returns {ok:true}', async () => {
      prismaMock.otpChallenge.count.mockResolvedValue(0) // both rate-limit windows clear
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.otpChallenge.create.mockResolvedValue({ id: 'otp-1' })

      const result = await requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, ip: '1.2.3.4' })

      expect(result).toEqual({ ok: true })

      // Prior unconsumed challenges are invalidated for the normalized destination
      expect(prismaMock.otpChallenge.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ destination: PHONE_NORM, consumedAt: null, purpose: 'CUSTOMER_LOGIN' }),
          data: expect.objectContaining({ consumedAt: expect.any(Date) }),
        }),
      )

      // The stored code must be a sha256 hex hash, never the plaintext
      expect(prismaMock.otpChallenge.create).toHaveBeenCalledTimes(1)
      const createArg = (prismaMock.otpChallenge.create as jest.Mock).mock.calls[0][0]
      expect(createArg.data.channel).toBe('whatsapp')
      expect(createArg.data.destination).toBe(PHONE_NORM)
      expect(createArg.data.codeHash).toMatch(/^[a-f0-9]{64}$/)
      expect(createArg.data.ip).toBe('1.2.3.4')
      expect(createArg.data.expiresAt).toBeInstanceOf(Date)
      // 1b S5 (Q5): nace con el propósito por default (CUSTOMER_LOGIN); la caja usa el suyo.
      expect(createArg.data).not.toHaveProperty('purpose')

      // WhatsApp send fired to the normalized number; email untouched
      expect(sendOtpWhatsApp).toHaveBeenCalledTimes(1)
      expect((sendOtpWhatsApp as jest.Mock).mock.calls[0][0]).toBe(PHONE_NORM)
      expect(emailService.sendOtpCodeEmail).not.toHaveBeenCalled()
    })

    it('rate-limits: throws when the hourly count is >= 5', async () => {
      // 1st count() = 30s window (clear), 2nd count() = 1h window (5 → over limit)
      prismaMock.otpChallenge.count.mockResolvedValueOnce(0).mockResolvedValueOnce(5)

      await expect(requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW })).rejects.toThrow(BadRequestError)

      // No challenge written and no message sent when rate-limited
      expect(prismaMock.otpChallenge.create).not.toHaveBeenCalled()
      expect(sendOtpWhatsApp).not.toHaveBeenCalled()
    })
  })

  // D11 (16-nov): contar y crear eran dos pasos sueltos; dos pedidos simultáneos se saltaban los 30 s y el máximo por hora. Ahora van
  // dentro de UNA transacción con un candado por negocio + teléfono + propósito (sin Redis). La carrera real: integración.
  describe('D11: el tope por teléfono es atómico', () => {
    it('toma el candado del destino ANTES de contar, y cuenta, invalida y crea dentro de la misma transacción', async () => {
      const orden: string[] = []
      prismaMock.$queryRaw.mockImplementation((async (...a: any[]) => {
        orden.push(`lock:${a.slice(1).join('|')}`)
        return []
      }) as any)
      prismaMock.otpChallenge.count.mockImplementation((async () => (orden.push('count'), 0)) as any)
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 0 })
      prismaMock.otpChallenge.create.mockImplementation((async () => (orden.push('create'), { id: 'otp-1' })) as any)

      await requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW })

      expect(prismaMock.$transaction).toHaveBeenCalled()
      // Codex r1 #3: el candado y la cuenta son del DESTINO, no del propósito: «Entrar» y «Cambiar mi número» comparten el tope.
      expect(orden[0]).toBe(`lock:otp:${VENUE_ID}:${PHONE_NORM}`)
      const cuenta = (prismaMock.otpChallenge.count as jest.Mock).mock.calls[0][0]
      expect(cuenta.where.purpose).toEqual({ in: ['CUSTOMER_LOGIN', 'CUSTOMER_PHONE_CHANGE'] })
      expect(orden.slice(1)).toEqual(['count', 'count', 'create'])
      // El WhatsApp sale DESPUÉS de soltar el candado: no se detiene a los demás teléfonos mientras el proveedor contesta.
      expect(sendOtpWhatsApp).toHaveBeenCalledTimes(1)
    })
  })

  // D17 (tienda híbrida): si el proveedor no aceptó el código, la página no puede decir «te lo enviamos». El código se manda a
  // CUALQUIER contacto sin buscar su ficha, así que «no salió» no dice si alguien tiene cuenta.
  describe('D17: el código que no salió', () => {
    beforeEach(() => {
      prismaMock.otpChallenge.count.mockResolvedValue(0)
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 0 })
      prismaMock.otpChallenge.create.mockResolvedValue({ id: 'otp-1' } as any)
      prismaMock.otpChallenge.deleteMany.mockResolvedValue({ count: 1 })
    })

    it('WhatsApp falla ⇒ 503 OTP_SEND_FAILED «por WhatsApp», y el reto se borra (no gasta los 30 s ni los 5 por hora)', async () => {
      ;(sendOtpWhatsApp as jest.Mock).mockRejectedValueOnce(new Error('Error al enviar WhatsApp: (#131000) Something went wrong'))

      await expect(requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW })).rejects.toMatchObject({
        statusCode: 503,
        code: 'OTP_SEND_FAILED',
        message: 'No pudimos mandar el código por WhatsApp. Intenta en un momento.',
      })
      expect(prismaMock.otpChallenge.deleteMany).toHaveBeenCalledWith({ where: { id: 'otp-1' } })
    })

    it('el correo no sale ⇒ 503 OTP_SEND_FAILED «por correo», y el reto se borra', async () => {
      ;(emailService.sendOtpCodeEmail as jest.Mock).mockResolvedValueOnce(false)

      await expect(requestOtp({ venueId: VENUE_ID, channel: 'email', destination: 'Ana@Correo.com' })).rejects.toMatchObject({
        statusCode: 503,
        code: 'OTP_SEND_FAILED',
        message: 'No pudimos mandar el código por correo. Intenta en un momento.',
      })
      expect(prismaMock.otpChallenge.deleteMany).toHaveBeenCalledWith({ where: { id: 'otp-1' } })
    })

    it('si el borrado también falla, sale el MISMO 503 (el intento queda contado, como antes)', async () => {
      ;(sendOtpWhatsApp as jest.Mock).mockRejectedValueOnce(new Error('No se pudo enviar el mensaje de WhatsApp: fetch failed'))
      prismaMock.otpChallenge.deleteMany.mockRejectedValueOnce(new Error('P1001'))

      await expect(requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW })).rejects.toMatchObject({
        statusCode: 503,
        code: 'OTP_SEND_FAILED',
      })
    })

    it('regresión: si salió, responde {ok:true} y el reto NO se borra', async () => {
      await expect(requestOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW })).resolves.toEqual({ ok: true })
      await expect(requestOtp({ venueId: VENUE_ID, channel: 'email', destination: 'ana@correo.com' })).resolves.toEqual({ ok: true })
      expect(prismaMock.otpChallenge.deleteMany).not.toHaveBeenCalled()
    })
  })

  // ==========================================
  // verifyOtp
  // ==========================================
  describe('Fase 0.B: el reto OTP está atado al venue', () => {
    it('requestOtp en venue B NO invalida ni cuenta los retos del mismo teléfono en venue A', async () => {
      prismaMock.otpChallenge.count.mockResolvedValue(0)
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 0 })
      prismaMock.otpChallenge.create.mockResolvedValue({ id: 'otp-B' })

      await requestOtp({ venueId: 'venue-B', channel: 'whatsapp', destination: PHONE_RAW, ip: '1.1.1.1' })

      // rate-limit y la invalidación filtran por venue: el reto de A sobrevive
      for (const call of prismaMock.otpChallenge.count.mock.calls) {
        // Codex r1 #3 (D11): el tope del destino es de «Entrar» y «Cambiar mi número» juntos; sigue siendo del venue.
        expect(call[0].where).toMatchObject({
          venueId: 'venue-B',
          destination: PHONE_NORM,
          purpose: { in: ['CUSTOMER_LOGIN', 'CUSTOMER_PHONE_CHANGE'] },
        })
      }
      expect(prismaMock.otpChallenge.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue-B', destination: PHONE_NORM, channel: 'whatsapp', purpose: 'CUSTOMER_LOGIN' }),
        }),
      )
      expect(prismaMock.otpChallenge.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ venueId: 'venue-B' }) }),
      )
    })

    it('verifyOtp en venue B busca sólo retos de venue B (el de A no verifica en B)', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue(null)

      await expect(verifyOtp({ venueId: 'venue-B', channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toThrow(
        /ya no sirve/,
      )

      expect(prismaMock.otpChallenge.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue-B', destination: PHONE_NORM, channel: 'whatsapp', purpose: 'CUSTOMER_LOGIN' }),
        }),
      )
    })
  })

  describe('verifyOtp — Fase 0.B: Customer.active', () => {
    it('código correcto pero Customer inactivo → 401 CUSTOMER_INACTIVE, challenge consumido, sin token', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('123456'),
        attempts: 0,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      // Fase 1: el consumo del reto es un CAS (`updateMany` con `consumedAt: null`),
      // no un update ciego — así dos verificaciones simultáneas no emiten dos tokens.
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.consumer.findMany.mockResolvedValue([{ id: 'cons-1' }] as any)
      prismaMock.customer.findUnique.mockResolvedValue({
        id: 'cust-1',
        venueId: VENUE_ID,
        phone: PHONE_NORM,
        consumerId: 'cons-1', // ya ligado: no entra al update de consumerId
        active: false,
      } as any)

      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toMatchObject({
        statusCode: 401,
        code: 'CUSTOMER_INACTIVE',
      })
      expect(generateCustomerToken).not.toHaveBeenCalled()
    })
  })

  describe('verifyOtp', () => {
    it('hz:ac771187:D3: un código ya usado (el navegador reenvió solo la petición) no dice que expiró', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue(null)
      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toMatchObject({
        statusCode: 400,
        message: 'Ese código ya no sirve. Pide uno nuevo.',
      })
    })

    it('throws when the challenge is expired', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('123456'),
        attempts: 0,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() - 1000), // already expired
      })

      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toThrow(
        /ya no sirve/,
      )
    })

    // 🔴 Auditoría 2026-10-01: el intento se aparta en la base ANTES de comparar. Antes se escribía `attempts + 1` sobre un valor
    // leído fuera de transacción, y varias verificaciones simultáneas probaban más de 5 códigos dejando el contador en 1.
    it('wrong code: aparta el intento de forma atómica (incremento condicionado) y lanza', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('123456'), // correct code is 123456
        attempts: 0,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })

      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '000000' })).rejects.toThrow(
        /incorrecto/i,
      )

      expect(prismaMock.otpChallenge.updateMany).toHaveBeenCalledWith({
        where: { id: 'otp-1', consumedAt: null, attempts: { lt: 5 } },
        data: { attempts: { increment: 1 } },
      })
      expect(prismaMock.otpChallenge.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { attempts: 1 } }))
    })

    it('🔴 si otra verificación simultánea gastó el último intento, rechaza aunque el código sea correcto', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('123456'),
        attempts: 4, // lectura vieja: la base ya va en 5
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      prismaMock.otpChallenge.updateMany.mockResolvedValueOnce({ count: 0 }) // no se pudo apartar el intento

      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toThrow(
        /intentos/i,
      )
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      // 🔴 No toca el reto: si marcara `consumedAt`, una petición de más le quemaría el quinto intento correcto a quien sí lo
      // apartó y va a mitad de su verificación (auditoría de Codex, 1-oct).
      expect(prismaMock.otpChallenge.update).not.toHaveBeenCalled()
    })

    it('attempts >= maxAttempts: rechaza sin tocar el reto (ya no admite más pruebas)', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('123456'),
        attempts: 5,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      // Fase 1: el consumo del reto es un CAS (`updateMany` con `consumedAt: null`),
      // no un update ciego — así dos verificaciones simultáneas no emiten dos tokens.
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })

      await expect(verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })).rejects.toThrow(
        /intentos/i,
      )

      // Con `attempts = maxAttempts` el reto ya no se puede usar: no hace falta (ni conviene) escribirle nada.
      expect(prismaMock.otpChallenge.update).not.toHaveBeenCalled()
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('valid code: consumes the challenge, resolves Consumer+Customer, mints a customer token', async () => {
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-1',
        destination: PHONE_NORM,
        codeHash: hashOtpCode('654321'),
        attempts: 0,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      // Fase 1: el consumo del reto es un CAS (`updateMany` con `consumedAt: null`),
      // no un update ciego — así dos verificaciones simultáneas no emiten dos tokens.
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })

      // Identity resolution: no existing Consumer → create one, then no existing Customer → create one
      prismaMock.consumer.findMany.mockResolvedValue([]) // phone path uses findMany
      prismaMock.consumer.create.mockResolvedValue({ id: 'consumer-1', phone: PHONE_NORM, createdAt: new Date() })
      prismaMock.customer.findUnique.mockResolvedValue(null)
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue({
        id: 'customer-1',
        firstName: null,
        lastName: null,
        email: null,
        phone: PHONE_NORM,
        consumerId: 'consumer-1',
      })

      const result = await verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '654321' })

      // Challenge consumed — con CAS sobre `consumedAt: null` (Fase 1): un `update` por id
      // consumía el reto aunque otra petición simultánea ya lo hubiera consumido, y ambas
      // emitían token.
      expect(prismaMock.otpChallenge.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'otp-1', consumedAt: null }, data: { consumedAt: expect.any(Date) } }),
      )

      // New Consumer + Customer created on the phone path
      expect(prismaMock.consumer.create).toHaveBeenCalledWith(expect.objectContaining({ data: { phone: PHONE_NORM } }))
      expect(prismaMock.customer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: VENUE_ID, consumerId: 'consumer-1', provider: 'PHONE', phone: PHONE_NORM }),
        }),
      )

      // Token minted with (customerId, venueId)
      expect(generateCustomerToken).toHaveBeenCalledWith('customer-1', VENUE_ID)

      expect(result).toEqual({
        token: 'signed.jwt.token',
        // Fase 1: la respuesta lleva el estado de aprobación de la activación.
        approvalStatus: 'APPROVED',
        customer: { id: 'customer-1', firstName: null, lastName: null, email: null, phone: PHONE_NORM },
      })
    })

    it('valid code (email channel): reuses an existing Consumer and Customer by compound key', async () => {
      const EMAIL = 'User@Example.com'
      const EMAIL_NORM = 'user@example.com'

      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'otp-2',
        destination: EMAIL_NORM,
        codeHash: hashOtpCode('111222'),
        attempts: 0,
        maxAttempts: 5,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      // Fase 1: el consumo del reto es un CAS (`updateMany` con `consumedAt: null`),
      // no un update ciego — así dos verificaciones simultáneas no emiten dos tokens.
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })

      prismaMock.consumer.findFirst.mockResolvedValue({ id: 'consumer-9', email: EMAIL_NORM, createdAt: new Date() })
      prismaMock.customer.findUnique.mockResolvedValue({
        id: 'customer-9',
        firstName: 'Ana',
        lastName: 'Lopez',
        email: EMAIL_NORM,
        phone: null,
        consumerId: 'consumer-9',
      })

      const result = await verifyOtp({ venueId: VENUE_ID, channel: 'email', destination: EMAIL, code: '111222' })

      // Email path normalizes the destination before lookups
      expect(prismaMock.consumer.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { email: EMAIL_NORM } }))
      expect(prismaMock.customer.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { venueId_email: { venueId: VENUE_ID, email: EMAIL_NORM } } }),
      )
      // No new rows created since both already exist
      expect(prismaMock.consumer.create).not.toHaveBeenCalled()
      expect(prismaMock.customer.create).not.toHaveBeenCalled()

      expect(generateCustomerToken).toHaveBeenCalledWith('customer-9', VENUE_ID)
      expect(result.customer.id).toBe('customer-9')
      expect(result.token).toBe('signed.jwt.token')
    })
  })

  // ==========================================
  // verifyOtp — name backfill on new customer
  // ==========================================
  describe('verifyOtp — name backfill on new customer', () => {
    beforeEach(() => {
      // Valid, unconsumed, matching challenge
      prismaMock.otpChallenge.findFirst.mockResolvedValue({
        id: 'ch1',
        destination: PHONE_NORM,
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        attempts: 0,
        maxAttempts: 5,
        codeHash: hashOtpCode('123456'),
      })
      prismaMock.otpChallenge.update.mockResolvedValue({})
      // Fase 1: el consumo del reto es un CAS (`updateMany` con `consumedAt: null`),
      // no un update ciego — así dos verificaciones simultáneas no emiten dos tokens.
      prismaMock.otpChallenge.updateMany.mockResolvedValue({ count: 1 })
      // No existing Consumer or Customer → create paths
      prismaMock.consumer.findMany.mockResolvedValue([])
      prismaMock.consumer.create.mockResolvedValue({ id: 'cons1' })
      prismaMock.customer.findUnique.mockResolvedValue(null)
      prismaMock.customer.findFirst.mockResolvedValue(null)
    })

    it('seeds firstName/lastName from the most recent past guest reservation', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ guestName: 'Juan Pérez López', guestPhone: '5512345678' }])
      prismaMock.customer.create.mockImplementation(({ data }: any) =>
        Promise.resolve({
          id: 'cust1',
          firstName: data.firstName ?? null,
          lastName: data.lastName ?? null,
          email: null,
          phone: data.phone ?? null,
        }),
      )

      const res = await verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })

      expect(prismaMock.customer.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ firstName: 'Juan', lastName: 'Pérez López' }) }),
      )
      expect(res.customer.firstName).toBe('Juan')
    })

    it('creates a nameless customer when no past named reservation exists', async () => {
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.customer.create.mockImplementation(({ data }: any) =>
        Promise.resolve({
          id: 'cust1',
          firstName: data.firstName ?? null,
          lastName: data.lastName ?? null,
          email: null,
          phone: data.phone ?? null,
        }),
      )

      const res = await verifyOtp({ venueId: VENUE_ID, channel: 'whatsapp', destination: PHONE_RAW, code: '123456' })

      expect(res.customer.firstName).toBeNull()
    })
  })
})
