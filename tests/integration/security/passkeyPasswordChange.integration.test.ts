import bcrypt from 'bcryptjs'
import { createHash, randomBytes } from 'crypto'
import prisma from '@/utils/prismaClient'
import { resetPassword as recuperar } from '@/services/dashboard/auth.service'
import { resetPassword as soporte } from '@/services/superadmin/staff.superadmin.service'
import { updateAccountController } from '@/controllers/dashboard/auth.dashboard.controller'
import { generatePasskeyRegistrationOptions } from '@/services/mobile/auth.mobile.service'

const personas: string[] = []
const clave = 'Prueba-local-123'
async function cuenta() {
  const token = randomBytes(32).toString('hex')
  const staff = await prisma.staff.create({
    data: {
      email: `qa-${token.slice(0, 16)}@example.com`,
      firstName: 'Test',
      lastName: 'QA',
      emailVerified: true,
      password: await bcrypt.hash(clave, 4),
      resetToken: createHash('sha256').update(token).digest('hex'),
      resetTokenExpiry: new Date(Date.now() + 60000),
      passkeys: { create: [1, 2].map(n => ({ credentialId: `qa-${token.slice(0, 16)}-${n}`, publicKey: 'cWE=' })) },
    },
  })
  personas.push(staff.id)
  return { id: staff.id, token }
}

afterEach(async () => {
  if (personas.length) await prisma.staff.deleteMany({ where: { id: { in: personas.splice(0) } } })
})

it.each(['perfil', 'correo', 'soporte'])('%s actualiza la contraseña y retira sólo las llaves de esa persona', async via => {
  const { id, token } = await cuenta()
  const otra = await cuenta()
  const nueva = 'Prueba-nueva-456'
  if (via === 'correo') {
    await recuperar({ token, newPassword: nueva })
  } else if (via === 'soporte') {
    await soporte(id, nueva)
  } else {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    await updateAccountController(
      { authContext: { userId: id }, body: { old_password: clave, password: nueva } } as never,
      res as never,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
  }
  expect(await prisma.staffPasskey.count({ where: { staffId: id } })).toBe(0)
  expect(await prisma.staffPasskey.count({ where: { staffId: otra.id } })).toBe(2)
  const persona = await prisma.staff.findUniqueOrThrow({ where: { id } })
  expect(await bcrypt.compare(nueva, persona.password!)).toBe(true)
})

it('el alta acepta la contraseña vigente y cuenta un intento incorrecto', async () => {
  const { id } = await cuenta()
  await expect(generatePasskeyRegistrationOptions(id, 'equivocada')).rejects.toThrow('contraseña')
  expect((await prisma.staff.findUniqueOrThrow({ where: { id } })).failedLoginAttempts).toBe(1)
  await expect(generatePasskeyRegistrationOptions(id, clave)).resolves.toMatchObject({ challengeKey: expect.any(String) })
})
