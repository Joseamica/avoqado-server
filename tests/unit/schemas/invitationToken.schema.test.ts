// hz:77148fd2:D1 (Codex r2 #2): las invitaciones del alta asistida anteriores llevan 64 hex y «Reenviar» conserva el código.
import cuid from 'cuid'
import { AcceptInvitationSchema, InvitationTokenParamsSchema } from '@/schemas/invitation.schema'

const hex = 'a'.repeat(32) + '0123456789abcdef'.repeat(2)

it.each([
  ['cuid de la base', cuid(), true],
  ['64 hex del alta asistida vieja', hex, true],
  ['63 hex', hex.slice(1), false],
  ['hex en mayúsculas', hex.toUpperCase(), false],
  ['texto cualquiera', 'hola', false],
])('%s', (_caso, token, valido) => {
  expect(InvitationTokenParamsSchema.safeParse({ params: { token } }).success).toBe(valido)
  expect(AcceptInvitationSchema.safeParse({ params: { token }, body: {} }).success).toBe(valido)
})

it('el error sigue en español', () => {
  const r = InvitationTokenParamsSchema.safeParse({ params: { token: 'x' } })
  expect(!r.success && r.error.issues[0].message).toBe('Formato de token de invitación inválido')
})
