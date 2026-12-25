/**
 * Los correos de reservación escapan en el HTML lo que escribió una persona (hz:6dab954e:D3): el nombre de quien reserva,
 * el motivo, la nota del negocio, el nombre del servicio y el del negocio. Antes, un nombre con `<a href>` salía como liga
 * viva en un correo de Avoqado. El texto plano no se escapa (ahí no hay HTML).
 */
import { createHash } from 'crypto'
import emailService from '@/services/email.service'

const LIGA = '<a href="https://x.example">FT</a>'
const ESCAPADA = '&lt;a href=&quot;https://x.example&quot;&gt;FT&lt;/a&gt;'

let envio: jest.SpyInstance
let envioConResultado: jest.SpyInstance
beforeEach(() => {
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
  envioConResultado = jest.spyOn(emailService, 'sendEmailWithResult').mockResolvedValue({ ok: true, resendId: 're_1', transient: false })
})
afterEach(() => {
  envio.mockRestore()
  envioConResultado.mockRestore()
})

function mandado(): { html: string; text: string } {
  const llamada = envio.mock.calls[0]?.[0] ?? envioConResultado.mock.calls[0]?.[0]
  return llamada
}

function revisa({ html, text }: { html: string; text: string }) {
  expect(html).not.toContain('<a href="https://x.example"')
  expect(html).toContain(ESCAPADA)
  expect(text).toContain(LIGA)
}

const base = {
  customerName: LIGA,
  venueName: LIGA,
  venueSlug: 'estudio',
  confirmationCode: 'ABC123',
  dateLong: 'Martes, 13 de mayo de 2026',
  time: '12:45',
}

describe('correos de reservación: escapan lo que escribió una persona', () => {
  it('cancelada: nombre, negocio y motivo', async () => {
    await emailService.sendReservationCancelledEmail('a@correo.mx', { ...base, reason: LIGA, cancelledBy: 'STAFF' })
    const m = mandado()
    revisa(m)
    expect(m.html).not.toContain(`<p style="font-size: 15px; color: #000; margin: 0; white-space: pre-wrap;">${LIGA}`)
  })

  it('confirmada: nombre, negocio y servicios con extras', async () => {
    await emailService.sendReservationConfirmedEmail('a@correo.mx', {
      ...base,
      cancelSecret: null,
      services: [{ name: LIGA, modifiers: [{ name: LIGA, quantity: 1, price: 0 }] }],
    })
    revisa(mandado())
  })

  it('cambio de horario: nombre, negocio, servicio y nota', async () => {
    await emailService.sendReservationRescheduledEmail('a@correo.mx', {
      customerName: LIGA,
      venueName: LIGA,
      serviceName: LIGA,
      customMessage: LIGA,
      oldDateTime: '16 de marzo de 2026, 11:00',
      newDateTime: '17 de marzo de 2026, 11:00',
      confirmationCode: 'ABC123',
    })
    revisa(mandado())
  })

  it('recordatorio: nombre y negocio', async () => {
    await emailService.sendReservationReminderEmail('a@correo.mx', { ...base, cancelSecret: null, offsetMinutes: 1440 })
    revisa(mandado())
  })

  it.each([
    [60, 'Tu cita es en 1 hora.'],
    [120, 'Tu cita es en 2 horas.'],
  ])('recordatorio de %i min: «%s»', async (offsetMinutes, frase) => {
    await emailService.sendReservationReminderEmail('a@correo.mx', { ...base, cancelSecret: null, offsetMinutes })
    expect(mandado().html).toContain(frase)
  })

  // Regresión: lo normal sigue saliendo igual.
  it('un nombre sin HTML sale tal cual, con acentos', async () => {
    await emailService.sendReservationCancelledEmail('a@correo.mx', { ...base, customerName: 'Ana Núñez', venueName: 'Estudio Sol' })
    const m = mandado()
    expect(m.html).toContain('Hola Ana Núñez,')
    expect(m.html).toContain('Estudio Sol')
  })

  // hz:0e9fdf20:D4
  describe('qué pasó con lo que pagó en línea', () => {
    const datos = { ...base, customerName: 'Ana', venueName: 'Estudio Demo', bookAgainUrl: 'https://reservar.example/estudio' }
    const cancelada = async (extra: object) => {
      await emailService.sendReservationCancelledEmail('a@correo.mx', { ...datos, ...extra })
      return mandado()
    }

    // La huella del correo completo antes de `intro`. Si cambias el correo a propósito, cámbiala también.
    it.each([
      ['STAFF', 'Estudio Demo canceló la clase.', '4fb364258055d36e1ac298ef0d29a902733600cf52cf693a388226a4a73c9e26'],
      ['CUSTOMER', null, '8d988ed9ab126734c2d935f1eeec6a7d464be5ea1286fada008319f3e40b8ee0'],
      ['SYSTEM', undefined, 'cd5d77bc2c4ca878917aa453bd8887b9f17796f76f8d5e821a4e0180031a2a65'],
    ] as const)('sin `intro`, el de cancelar es el de siempre (%s)', async (cancelledBy, reason, foto) => {
      const { html, text } = await cancelada({ cancelledBy, reason })
      expect(createHash('sha256').update(`${html}\n${text}`).digest('hex')).toBe(foto)
    })

    it('con `intro` lo dice, y «Motivo» sólo sale si se le regresó la clase a su paquete', async () => {
      const intro = 'Estudio Demo canceló tu reservación. Te regresamos los $300 a tu tarjeta.'
      const sinPaquete = await cancelada({ cancelledBy: 'STAFF', intro, reason: null })
      for (const parte of [sinPaquete.html, sinPaquete.text]) {
        expect(parte.split(intro)).toHaveLength(2)
        expect(parte).not.toContain('Motivo')
      }
      envio.mockClear()
      const conPaquete = await cancelada({ cancelledBy: 'STAFF', intro, reason: 'Ya regresamos la clase a tu paquete.' })
      expect(conPaquete.text).toContain('Motivo: Ya regresamos la clase a tu paquete.')
    })

    it('decidido después: un correo corto, sin ofrecer otro horario, que escapa lo que escribió una persona', async () => {
      const mensaje = 'Te regresamos los $300 de tu cita del martes 13 de mayo.'
      await emailService.sendDepositDecisionEmail('a@correo.mx', {
        customerName: LIGA,
        venueName: LIGA,
        confirmationCode: 'ABC123',
        asunto: 'Tu depósito',
        mensaje,
      })
      const m = mandado()
      revisa(m)
      expect(envio.mock.calls[0][0]).toMatchObject({ to: 'a@correo.mx', subject: `Tu depósito: ${LIGA} – ABC123` })
      for (const parte of [m.html, m.text]) {
        expect(parte).toContain(mensaje)
        expect(parte).not.toContain('Reservar nuevo horario')
      }
    })
  })
})
