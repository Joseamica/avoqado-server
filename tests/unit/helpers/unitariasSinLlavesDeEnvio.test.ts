// hz:a5e98202:D1 — una prueba UNITARIA tampoco manda correo ni WhatsApp de verdad, aunque el .env de la Mac traiga las llaves.
// Se corre con las llaves puestas (`env RESEND_API_KEY=re_x WHATSAPP_ACCESS_TOKEN=x … jest`): setup.ts las tiene que vaciar.
// Vacías y no borradas: al cargar @prisma/client se relee el .env y una llave borrada revive; una vacía no se pisa.
import { PrismaClient } from '@prisma/client'
import { LLAVES_DE_ENVIO } from '../../__helpers__/sinLlavesDeEnvio'

describe('unitarias sin llaves de envío', () => {
  it('las llaves quedan vacías antes de cualquier import, y siguen vacías tras cargar @prisma/client', () => {
    expect(typeof PrismaClient).toBe('function')
    for (const llave of LLAVES_DE_ENVIO) expect(process.env[llave]).toBe('')
  })
})
