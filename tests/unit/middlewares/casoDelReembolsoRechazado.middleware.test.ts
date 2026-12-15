/**
 * hz:ac5a6c53:D1 · La capa del caso al final de la ruta del registro de reembolsos de la TPV: qué toca, qué deja pasar y qué contesta
 * si el caso no se puede guardar (500, que la terminal reintenta: nunca sale un rechazo definitivo de dinero ya devuelto sin su caso).
 */
jest.mock('@/services/tpv/reembolsoRechazadoConCaso', () => ({
  ...jest.requireActual('@/services/tpv/reembolsoRechazadoConCaso'),
  abrirCasoSiLaTerminalYaDevolvio: jest.fn(),
}))
jest.mock('@/services/tpv/refund.tpv.service', () => {
  const { BadRequestError } = jest.requireActual('@/errors/AppError')
  return { RechazoPorSaldo: class RechazoPorSaldo extends BadRequestError {} }
})

import { casoSiLaTerminalYaDevolvio, rechazoDirectoConCaso } from '@/middlewares/casoDelReembolsoRechazado.middleware'
import { abrirCasoSiLaTerminalYaDevolvio } from '@/services/tpv/reembolsoRechazadoConCaso'
import { RechazoPorSaldo } from '@/services/tpv/refund.tpv.service'
import { BadRequestError, ConflictError, ForbiddenError, InternalServerError, NotFoundError } from '@/errors/AppError'

const abrir = abrirCasoSiLaTerminalYaDevolvio as jest.Mock

const req = (headers: Record<string, string> = {}) =>
  ({
    params: { venueId: 'venue-url' },
    body: { originalPaymentId: 'pay-1', amount: 100, authorizationNumber: 'AUT', idempotencyKey: '  ' },
    header: (n: string) => headers[n],
    authContext: { userId: 'staff-1', venueId: 'venue-token' },
  }) as any

function res() {
  const r: any = {}
  r.status = jest.fn(() => r)
  r.json = jest.fn(() => r)
  return r
}

beforeEach(() => abrir.mockReset())

describe('casoSiLaTerminalYaDevolvio', () => {
  it('con caso: el MISMO error (estado, code, details) con el aviso al final del texto', async () => {
    abrir.mockResolvedValue(true)
    const err = new NotFoundError('No se encontró el cobro de este reembolso en esta sucursal.', 'X', { a: 1 })
    const next = jest.fn()

    await casoSiLaTerminalYaDevolvio(err, req(), res(), next)

    expect(next).toHaveBeenCalledWith(err)
    expect(err).toMatchObject({ statusCode: 404, code: 'X', details: { a: 1 } })
    expect(err.message).toBe(
      'No se encontró el cobro de este reembolso en esta sucursal. Avoqado ya abrió un caso para revisarlo con tu gerente.',
    )
  })

  it('Codex r1 #1 y #5: la sucursal de la URL (no la del token) y la llave como la toma el controlador (cuerpo en blanco → cabecera)', async () => {
    abrir.mockResolvedValue(false)
    await casoSiLaTerminalYaDevolvio(new BadRequestError('x'), req({ 'Idempotency-Key': 'llave-cabecera' }), res(), jest.fn())

    expect(abrir).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'venue-url',
        llave: 'llave-cabecera',
        staffId: 'staff-1',
        rechazo: { status: 400, message: 'x', code: null },
      }),
    )
  })

  it('sin caso: el error tal cual', async () => {
    abrir.mockResolvedValue(false)
    const err = new BadRequestError('No se puede reembolsar un reembolso.')
    const next = jest.fn()

    await casoSiLaTerminalYaDevolvio(err, req(), res(), next)

    expect(next).toHaveBeenCalledWith(err)
    expect(err.message).toBe('No se puede reembolsar un reembolso.')
  })

  it('🔴 si el caso no se puede guardar: 500 que la terminal reintenta (nunca el 4xx definitivo sin su caso)', async () => {
    abrir.mockRejectedValue(new Error('la base no contestó'))
    const next = jest.fn()

    await casoSiLaTerminalYaDevolvio(new BadRequestError('x'), req(), res(), next)

    const enviado = next.mock.calls[0][0]
    expect(enviado).toBeInstanceOf(InternalServerError)
    expect(enviado.statusCode).toBe(500)
    expect(enviado.message).toMatch(/La terminal lo volverá a intentar sola: NO lo repitas/)
  })

  it('el rechazo por saldo ya decidió su caso: pasa sin tocar', async () => {
    const err = new RechazoPorSaldo('No se puede devolver $500.01: …')
    const next = jest.fn()

    await casoSiLaTerminalYaDevolvio(err, req(), res(), next)

    expect(abrir).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(err)
  })

  it('un error que no es de la aplicación pasa sin tocar (lo decide el manejador global)', async () => {
    const err = new Error('boom')
    const next = jest.fn()

    await casoSiLaTerminalYaDevolvio(err, req(), res(), next)

    expect(abrir).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(err)
  })

  it('403 y 409 (la terminal los reintenta) llegan a la regla, que no abre caso por su estado', async () => {
    abrir.mockImplementation(jest.requireActual('@/services/tpv/reembolsoRechazadoConCaso').abrirCasoSiLaTerminalYaDevolvio)
    for (const err of [new ForbiddenError('sin permiso'), new ConflictError('choque')]) {
      const next = jest.fn()
      await casoSiLaTerminalYaDevolvio(err, req(), res(), next)
      expect(next).toHaveBeenCalledWith(err)
      expect(err.message).not.toMatch(/abrió un caso/)
    }
  })
})

describe('rechazoDirectoConCaso (los 400 del controlador)', () => {
  it('conserva { success: false, message } y agrega el aviso si hubo caso', async () => {
    abrir.mockResolvedValue(true)
    const r = res()

    await rechazoDirectoConCaso(req(), r, jest.fn(), 'amount debe ser un entero seguro positivo expresado en centavos')

    expect(r.status).toHaveBeenCalledWith(400)
    expect(r.json).toHaveBeenCalledWith({
      success: false,
      message: 'amount debe ser un entero seguro positivo expresado en centavos. Avoqado ya abrió un caso para revisarlo con tu gerente.',
    })
  })

  it('sin caso, el texto de siempre; si el caso falla, 500', async () => {
    abrir.mockResolvedValueOnce(false)
    const r = res()
    await rechazoDirectoConCaso(req(), r, jest.fn(), 'tipRefundCents inválido')
    expect(r.json).toHaveBeenCalledWith({ success: false, message: 'tipRefundCents inválido' })

    abrir.mockRejectedValueOnce(new Error('caída'))
    const next = jest.fn()
    const r2 = res()
    await rechazoDirectoConCaso(req(), r2, next, 'tipRefundCents inválido')
    expect(r2.status).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0].statusCode).toBe(500)
  })
})

describe('conAvisoDelCaso', () => {
  it('pone el aviso una sola vez, con su punto', () => {
    const { conAvisoDelCaso } = jest.requireActual('@/services/tpv/reembolsoRechazadoConCaso')
    const una = conAvisoDelCaso('No se puede reembolsar un reembolso.')
    expect(una).toBe('No se puede reembolsar un reembolso. Avoqado ya abrió un caso para revisarlo con tu gerente.')
    expect(conAvisoDelCaso(una)).toBe(una)
  })
})

describe('Codex r2 #4: un fallo REAL al guardar el caso llega como 500', () => {
  it('abrirCasos falla dentro de la función de verdad → la capa contesta 500', async () => {
    const real = jest.requireActual('@/services/tpv/reembolsoRechazadoConCaso')
    const prisma = jest.requireMock('@/utils/prismaClient').default
    prisma.payment = { ...(prisma.payment ?? {}), findFirst: jest.fn().mockResolvedValue(null) }
    prisma.moneyAnomaly = { ...(prisma.moneyAnomaly ?? {}), createMany: jest.fn().mockRejectedValue(new Error('la base no contestó')) }
    abrir.mockImplementation(real.abrirCasoSiLaTerminalYaDevolvio)
    const next = jest.fn()
    const peticion = req()
    peticion.body = { ...peticion.body, referenceNumber: 'REF-1' }

    await casoSiLaTerminalYaDevolvio(
      new NotFoundError('No se encontró el cobro de este reembolso en esta sucursal.'),
      peticion,
      res(),
      next,
    )

    expect(prisma.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toBeInstanceOf(InternalServerError)
    expect(next.mock.calls[0][0].statusCode).toBe(500)
  })
})
