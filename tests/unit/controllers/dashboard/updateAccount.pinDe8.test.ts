/**
 * «Mi perfil» y el PIN de 8 (Codex r4 #3).
 *
 * El DASHBOARD anterior reenvía el PIN guardado aunque la persona sólo cambie su teléfono. Un PIN histórico de 8 debe seguir
 * dejando guardar: la regla del PIN nuevo (4 a 10 dígitos, nunca 8) aplica sólo cuando el PIN de verdad cambia.
 */
import prisma from '../../../../src/utils/prismaClient'
import { updateAccountController } from '../../../../src/controllers/dashboard/auth.dashboard.controller'
import { updateAccountSchema } from '../../../../src/schemas/dashboard/auth.schema'
import { PIN_NUEVO_8_MESSAGE } from '../../../../src/schemas/common/pin.schema'

const p = prisma as any

function llamar(body: Record<string, unknown>) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const req = { body, authContext: { userId: 'staff-1', venueId: 'v-1' } } as never
  return updateAccountController(req, res as never, next).then(() => ({ res, next }))
}

/** El PIN guardado de esta persona en esta sucursal; nadie más usa el PIN. */
function conPinGuardado(pin: string | null, otrasSucursales: string[] = []) {
  p.staffVenue.findFirst.mockReset().mockImplementation(({ where }: any) => {
    // La búsqueda de choque excluye a la propia persona (`staffId: { not }`): nadie más usa el PIN.
    if (typeof where.staffId !== 'string') return Promise.resolve(null)
    // «¿Es un PIN suyo en alguna sucursal?»: el de esta o el de otra.
    if (where.pin !== undefined) return Promise.resolve([pin, ...otrasSucursales].includes(where.pin) ? { id: 'sv-x' } : null)
    // El PIN guardado en la sucursal de la sesión.
    return Promise.resolve({ pin })
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  p.staff.findUnique.mockReset().mockResolvedValue({ password: 'h', email: 'yo@test.mx' })
  p.staff.update.mockReset().mockResolvedValue({ id: 'staff-1', email: 'yo@test.mx' })
  p.staffVenue.updateMany.mockReset().mockResolvedValue({ count: 1 })
})

describe('el esquema sólo revisa la forma del PIN (como los lectores)', () => {
  it('un PIN de 8 pasa el esquema: si cambia o no lo decide el controlador con el PIN guardado', () => {
    expect(updateAccountSchema.safeParse({ body: { phone: '5512345678', pin: '12345678' } }).success).toBe(true)
  })

  it('letras o menos de 4 siguen sin pasar (regresión)', () => {
    expect(updateAccountSchema.safeParse({ body: { pin: '12ab' } }).success).toBe(false)
    expect(updateAccountSchema.safeParse({ body: { pin: '123' } }).success).toBe(false)
  })
})

describe('el controlador aplica la regla del PIN nuevo sólo si el PIN cambia', () => {
  it('🔴 un PIN histórico de 8 que se reenvía SIN cambio deja guardar el teléfono y no se toca', async () => {
    conPinGuardado('12345678')
    const { res, next } = await llamar({ phone: '5598765432', pin: '12345678' })
    expect(next).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalledWith(400)
    expect(p.staff.update.mock.calls[0][0].data.phone).toBe('5598765432')
    expect(p.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 cambiar a un PIN nuevo de 8 se rechaza con 400 y el texto exacto, sin guardar nada', async () => {
    conPinGuardado('1234')
    const { res } = await llamar({ phone: '5598765432', pin: '87654321' })
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ success: false, message: PIN_NUEVO_8_MESSAGE })
    expect(p.staff.update).not.toHaveBeenCalled()
    expect(p.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('quien no tenía PIN y pone uno de 8 también se rechaza', async () => {
    conPinGuardado(null)
    const { res } = await llamar({ pin: '87654321' })
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ success: false, message: PIN_NUEVO_8_MESSAGE })
  })

  it('cambiar a un PIN válido lo guarda (regresión)', async () => {
    conPinGuardado('1234')
    const { res } = await llamar({ pin: '123456' })
    expect(res.status).not.toHaveBeenCalledWith(400)
    expect(p.staffVenue.updateMany).toHaveBeenCalledWith({ where: { staffId: 'staff-1', venueId: 'v-1' }, data: { pin: '123456' } })
  })

  it('🔴 pestaña vieja de OTRA sucursal reenvía su PIN de 8: guarda el teléfono y no escribe ese PIN aquí (Codex r5 #1)', async () => {
    conPinGuardado('4821', ['12345678'])
    const { res, next } = await llamar({ phone: '5598765432', pin: '12345678' })
    expect(next).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalledWith(400)
    expect(p.staff.update.mock.calls[0][0].data.phone).toBe('5598765432')
    expect(p.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('borrar el PIN sigue funcionando (regresión)', async () => {
    conPinGuardado('12345678')
    await llamar({ pin: '' })
    expect(p.staffVenue.updateMany).toHaveBeenCalledWith({ where: { staffId: 'staff-1', venueId: 'v-1' }, data: { pin: null } })
  })
})
