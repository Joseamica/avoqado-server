// hz:6dab954e:D1 — la integración no manda correo ni WhatsApp de verdad.
// Se corre con las llaves puestas en el entorno (`env RESEND_API_KEY=re_x … jest`): el setup las tiene que quitar.
import emailService from '@/services/email.service'

describe('integración sin llaves de envío', () => {
  it('quita las llaves reales de Resend y de WhatsApp que traiga el entorno o el .env', () => {
    expect(process.env.RESEND_API_KEY).toBeUndefined()
    expect(process.env.WHATSAPP_ACCESS_TOKEN).toBeUndefined()
    expect(process.env.SUPPORT_WHATSAPP_ACCESS_TOKEN).toBeUndefined()
  })

  it('el servicio de correo queda apagado: no manda y lo dice con false', async () => {
    await expect(emailService.sendEmail({ to: 'ana@test.com', subject: 'ITEST', html: '<p>x</p>' })).resolves.toBe(false)
  })
})
