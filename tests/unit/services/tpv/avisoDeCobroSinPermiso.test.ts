/**
 * D8 (hz:1d10e3f9:D8): el efecto `AVISO_COBRO_SIN_PERMISO` deja UNA fila de bitácora por cobro y le avisa UNA vez al dueño y a los
 * gerentes (campanita `PAYMENT_RECEIVED` en la misma transacción; en vivo y correo después). Si no puede escribir, LANZA: el barrido
 * de efectos lo reintenta (Codex r1 #5).
 */
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
const mockCorreo = jest.fn().mockResolvedValue(true)
jest.mock('@/services/resend.service', () => ({ sendNotificationEmail: (...a: unknown[]) => mockCorreo(...(a as [])) }))

import prisma from '@/utils/prismaClient'
import { ACCION_COBRO_SIN_PERMISO, escribirAvisoDeCobroSinPermiso } from '@/services/tpv/avisoDeCobroSinPermiso'

const db = prisma as any
const MARCA = { staffId: 'cajera', rol: 'CASHIER', permiso: 'payments:create', terminalSerial: 'SERIAL-PAX-1' }
const escribir = () => escribirAvisoDeCobroSinPermiso('v1', 'pay-1', MARCA)
const notificaciones = () => db.notification.create.mock.calls.map((c: any[]) => c[0].data)

beforeEach(() => {
  jest.clearAllMocks()
  db.payment.findFirst.mockResolvedValue({
    amount: 450,
    tipAmount: 45,
    method: 'CREDIT_CARD',
    terminalId: 't1',
    orderId: 'o1',
    processedById: 'cajera',
  })
  db.staff.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === 'cajera' ? { firstName: 'Ana', lastName: 'López' } : { firstName: 'Beto', lastName: 'Ruiz' },
  )
  db.activityLog.findFirst.mockResolvedValue(null)
  db.staffVenue.findMany.mockResolvedValue([
    { staffId: 'duena', staff: { email: 'duena@negocio.test' } },
    { staffId: 'gerente', staff: { email: null } },
  ])
  db.staffOrganization.findMany.mockResolvedValue([])
  db.notification.create.mockImplementation(async ({ data }: any) => ({ id: `n-${data.recipientId}`, ...data }))
})

describe('escribirAvisoDeCobroSinPermiso', () => {
  it('una fila de bitácora con quién, puesto, monto y terminal, bajo un candado por cobro', async () => {
    await escribir()

    expect(db.$queryRaw.mock.calls[0][1]).toBe('card-without-permission:pay-1')
    expect(db.activityLog.create).toHaveBeenCalledWith({
      data: {
        action: ACCION_COBRO_SIN_PERMISO,
        entity: 'Payment',
        entityId: 'pay-1',
        venueId: 'v1',
        staffId: 'cajera',
        data: {
          paymentId: 'pay-1',
          orderId: 'o1',
          permission: 'payments:create',
          role: 'CASHIER',
          processedById: 'cajera',
          method: 'CREDIT_CARD',
          amount: 450,
          tipAmount: 45,
          terminalId: 't1',
          terminalSerial: 'SERIAL-PAX-1',
        },
      },
    })
  })

  it('avisa al dueño y a los gerentes con el nombre, el monto con propina y la terminal', async () => {
    await escribir()

    const avisos = notificaciones()
    expect(avisos.map((n: any) => n.recipientId).sort()).toEqual(['duena', 'gerente'])
    expect(avisos[0]).toMatchObject({ type: 'PAYMENT_RECEIVED', priority: 'HIGH', entityType: 'Payment', entityId: 'pay-1', venueId: 'v1' })
    expect(avisos[0].title).toBe('Se cobró con tarjeta sin el permiso «Cobrar»')
    expect(avisos[0].message).toBe(
      'Ana López cobró $495.00 con tarjeta en la terminal SERIAL-PAX-1 sin tener el permiso «Cobrar». El banco ya lo aprobó y ya ' +
        'quedó registrado. Si no debía cobrar, revisa su puesto en Roles y permisos.',
    )
    expect(mockCorreo).toHaveBeenCalledTimes(1)
    expect(mockCorreo.mock.calls[0][0]).toBe('duena@negocio.test')
  })

  it('Codex r1 #6: si el cobro lo hizo otra persona que la sesión que lo subió, dice las dos', async () => {
    db.payment.findFirst.mockResolvedValue({ amount: 450, tipAmount: 0, method: 'CREDIT_CARD', terminalId: 't1', orderId: 'o1', processedById: 'beto' })

    await escribir()

    expect(notificaciones()[0].message).toContain(
      'Se registró un cobro de $450.00 con tarjeta en la terminal SERIAL-PAX-1 con la sesión de Ana López, que no tiene el permiso «Cobrar» (el cobro lo hizo Beto Ruiz).',
    )
  })

  it('las campanitas nacen en la MISMA transacción que la bitácora', async () => {
    const orden: string[] = []
    db.activityLog.create.mockImplementation(async () => orden.push('bitacora'))
    db.notification.create.mockImplementation(async ({ data }: any) => {
      orden.push('campanita')
      return { id: 'n', ...data }
    })
    db.$transaction.mockImplementationOnce(async (fn: any) => {
      orden.push('abre')
      const r = await fn(db)
      orden.push('cierra')
      return r
    })

    await escribir()

    expect(orden).toEqual(['abre', 'bitacora', 'campanita', 'campanita', 'cierra'])
  })

  it('si ese cobro ya avisó (el barrido repite), no repite nada', async () => {
    db.activityLog.findFirst.mockResolvedValue({ id: 'ya' })
    await escribir()
    expect(db.activityLog.create).not.toHaveBeenCalled()
    expect(db.notification.create).not.toHaveBeenCalled()
    expect(mockCorreo).not.toHaveBeenCalled()
  })

  it('cobro que no es de este negocio ⇒ nada', async () => {
    db.payment.findFirst.mockResolvedValue(null)
    await escribir()
    expect(db.payment.findFirst.mock.calls[0][0].where).toEqual({ id: 'pay-1', venueId: 'v1' })
    expect(db.activityLog.create).not.toHaveBeenCalled()
  })

  it('si la base truena, LANZA (el barrido lo reintenta)', async () => {
    db.notification.create.mockRejectedValue(new Error('base caída'))
    await expect(escribir()).rejects.toThrow('base caída')
  })

  it('si el correo truena, no lanza: la campanita ya consta', async () => {
    mockCorreo.mockRejectedValueOnce(new Error('correo caído'))
    await expect(escribir()).resolves.toBeUndefined()
  })

  it('sin dueños ni gerentes, igual deja la bitácora', async () => {
    db.staffVenue.findMany.mockResolvedValue([])
    await escribir()
    expect(db.activityLog.create).toHaveBeenCalledTimes(1)
    expect(db.notification.create).not.toHaveBeenCalled()
  })
})

describe('destinatarios con tope (Codex r3 #2)', () => {
  it('con más de 50 dueños, administradores y gerentes, el tope deja fuera a gerentes, nunca a un dueño: ordena por puesto', async () => {
    await escribir()
    const [consulta] = db.staffVenue.findMany.mock.calls[0]
    expect(consulta.orderBy).toEqual([{ role: 'asc' }, { staffId: 'asc' }])
    expect(consulta.take).toBe(50)
  })
})
