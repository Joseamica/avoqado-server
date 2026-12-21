// hz:6dab954e:D1 y hz:77c9a361:D1 — la integración no manda correo ni WhatsApp de verdad.
// Se corre con las llaves puestas en el entorno o en el .env (`env RESEND_API_KEY=re_x … jest`): el setup las tiene que VACIAR.
// Vacías y no borradas: al cargar @prisma/client se relee el .env y una llave borrada revive con su valor real (14-dic: 185
// correos a @test.com desde una corrida en la Mac agotaron el cupo diario de Resend que usa producción).
import { PrismaClient } from '@prisma/client'
import emailService from '@/services/email.service'
import { LLAVES_DE_ENVIO } from '../../__helpers__/sinLlavesDeEnvio'

describe('integración sin llaves de envío', () => {
  it('las llaves de Resend y de WhatsApp quedan vacías, también tras cargar @prisma/client', () => {
    expect(typeof PrismaClient).toBe('function')
    for (const llave of LLAVES_DE_ENVIO) expect(process.env[llave]).toBe('')
  })

  it('el servicio de correo queda apagado: no manda y lo dice con false', async () => {
    await expect(emailService.sendEmail({ to: 'ana@test.com', subject: 'ITEST', html: '<p>x</p>' })).resolves.toBe(false)
  })
})
