import prisma from '@/utils/prismaClient'
import { grantVenueAccessBatch } from '@/services/dashboard/venue-access.service'
import * as staffSvc from '@/services/superadmin/staff.superadmin.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import AppError, { ConflictError } from '@/errors/AppError'
import { Prisma } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { $transaction: jest.fn() },
}))
jest.mock('@/services/superadmin/staff.superadmin.service')
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

const m = prisma as unknown as { $transaction: jest.Mock }
const upsert = staffSvc.upsertVenueAssignment as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  // run the interactive-transaction callback with a fake tx client
  m.$transaction.mockImplementation(async (cb: any) => cb({}))
  upsert.mockReset() // sin esto, un `…Once` que una prueba no consumió pasa a la siguiente
  upsert.mockResolvedValue(undefined)
})

describe('grantVenueAccessBatch', () => {
  const actor = { staffId: 'admin-1' }

  it('grants every person and writes one audit log each', async () => {
    const res = await grantVenueAccessBatch(
      'venue-1',
      [
        { staffId: 's1', role: 'MANAGER' as any, pin: '1111' },
        { staffId: 's2', role: 'WAITER' as any, pin: '2222' },
      ],
      actor as any,
    )
    expect(upsert).toHaveBeenCalledTimes(2)
    expect(upsert).toHaveBeenCalledWith(expect.anything(), 's1', 'venue-1', 'MANAGER', '1111')
    expect(logAction).toHaveBeenCalledTimes(2)
    expect(res).toEqual([
      { staffId: 's1', role: 'MANAGER', pin: '1111' },
      { staffId: 's2', role: 'WAITER', pin: '2222' },
    ])
  })

  it('rejects an empty batch', async () => {
    await expect(grantVenueAccessBatch('venue-1', [], actor as any)).rejects.toThrow('al menos una persona')
  })

  it('rejects two people sharing a PIN (would collide at the unique index)', async () => {
    await expect(
      grantVenueAccessBatch(
        'venue-1',
        [
          { staffId: 's1', role: 'MANAGER' as any, pin: '1111' },
          { staffId: 's2', role: 'WAITER' as any, pin: '1111' },
        ],
        actor as any,
      ),
    ).rejects.toThrow('mismo PIN')
    expect(m.$transaction).not.toHaveBeenCalled()
  })

  // Regression: batch pre-validation failures must be AppError instances so the global
  // handler returns a 4xx + the real Spanish message instead of a generic 500.
  it('throws a 400 AppError (not a plain Error) for an empty batch', async () => {
    const err = await grantVenueAccessBatch('venue-1', [], actor as any).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(400)
  })

  it('throws a 400 AppError when two people share a PIN', async () => {
    const err = await grantVenueAccessBatch(
      'venue-1',
      [
        { staffId: 's1', role: 'MANAGER' as any, pin: '1111' },
        { staffId: 's2', role: 'WAITER' as any, pin: '1111' },
      ],
      actor as any,
    ).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(400)
  })

  it('rejects the same person appearing twice', async () => {
    await expect(
      grantVenueAccessBatch(
        'venue-1',
        [
          { staffId: 's1', role: 'MANAGER' as any, pin: '1111' },
          { staffId: 's1', role: 'WAITER' as any, pin: '2222' },
        ],
        actor as any,
      ),
    ).rejects.toThrow('dos veces')
    expect(m.$transaction).not.toHaveBeenCalled()
  })

  it('does NOT write any audit log when a grant fails inside the transaction (atomic)', async () => {
    upsert.mockRejectedValueOnce(new Error('boom'))
    await expect(grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any)).rejects.toThrow(
      'boom',
    )
    expect(logAction).not.toHaveBeenCalled()
  })

  // hz:4f44541a:D8 — doble clic: dos POST a la vez para la misma persona y sucursal. El segundo choca con una llave única de la
  // ficha que el primero acaba de crear (visto en la base: la del PIN, (venueId, pin)). Debe terminar como el segundo clic de hoy
  // (uno después del otro): se repite UNA vez, ya encuentra la ficha y la actualiza. Nunca 500.
  const choqueDeLlave = () =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`venueId`,`pin`)', {
      code: 'P2002',
      clientVersion: 'test',
    })

  it('dos clics a la vez: el choque de la llave única se repite una vez y termina como el segundo clic (200)', async () => {
    upsert.mockRejectedValueOnce(choqueDeLlave())
    const res = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any)
    expect(m.$transaction).toHaveBeenCalledTimes(2)
    expect(upsert).toHaveBeenCalledTimes(2)
    expect(res).toEqual([{ staffId: 's1', role: 'MANAGER', pin: '1111' }])
    expect(logAction).toHaveBeenCalledTimes(1)
  })

  it('si al repetir vuelve a chocar, 409 con un mensaje en español (no 500) y sin bitácora', async () => {
    upsert.mockRejectedValueOnce(choqueDeLlave()).mockRejectedValueOnce(choqueDeLlave())
    const err = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(409)
    expect(err.message).toMatch(/al mismo tiempo/)
    expect(m.$transaction).toHaveBeenCalledTimes(2)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('un bloqueo mutuo (dos lotes con las mismas personas en orden distinto) también se repite una vez', async () => {
    upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientUnknownRequestError('QueryError(PostgresError { code: "40P01", message: "deadlock detected" })', {
        clientVersion: 'test',
      }),
    )
    const res = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any)
    expect(m.$transaction).toHaveBeenCalledTimes(2)
    expect(res).toEqual([{ staffId: 's1', role: 'MANAGER', pin: '1111' }])
  })

  // Codex r3: el plazo puede vencer con el COMMIT ya hecho (repetir reescribiría y perdería quién soltó el PIN) o porque no hubo
  // conexión a tiempo (repetir agrega carga). No se repite: 503 con un motivo honesto, nunca 500.
  it('un plazo vencido de la transacción (P2028) no se repite: 503 que dice que puede que sí haya quedado', async () => {
    m.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Transaction already closed: A query cannot be executed on an expired transaction.', {
        code: 'P2028',
        clientVersion: 'test',
      }),
    )
    const err = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any).catch(e => e)
    expect(m.$transaction).toHaveBeenCalledTimes(1)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(503)
    expect(err.message).toMatch(/puede que sí haya quedado/)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('si el reintento por choque vence el plazo, también 503 (no 409 ni 500)', async () => {
    upsert.mockRejectedValueOnce(choqueDeLlave())
    m.$transaction
      .mockImplementationOnce(async (cb: any) => cb({}))
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('expired', { code: 'P2028', clientVersion: 'test' }))
    const err = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any, pin: '1111' }], actor as any).catch(e => e)
    expect(m.$transaction).toHaveBeenCalledTimes(2)
    expect(err.statusCode).toBe(503)
  })

  it('otro error dentro de la transacción no se repite', async () => {
    upsert.mockRejectedValueOnce(new Error('boom'))
    await expect(grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'MANAGER' as any }], actor as any)).rejects.toThrow('boom')
    expect(m.$transaction).toHaveBeenCalledTimes(1)
  })
})

// hz:c2c36bfb:D1 — la ruta de la dueña prepara el lote DENTRO de la transacción («conserva su PIN»).
describe('grantVenueAccessBatch · con `preparar`', () => {
  const actor = { staffId: 'duena' } as any
  const conservando = async (_tx: unknown, grants: any[]) =>
    grants.map(g => (g.pin ? g : { ...g, pin: '2222', conservaElPinDe: 'Ana López' }))

  it('escribe lo preparado; ni la respuesta ni la bitácora traen el PIN conservado', async () => {
    const res = await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'WAITER' as any }], actor, conservando)

    expect(upsert).toHaveBeenCalledWith(expect.anything(), 's1', 'venue-1', 'WAITER', '2222')
    expect(res).toEqual([{ staffId: 's1', role: 'WAITER', pin: null }])
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ viaPin: false, pinKept: true }) }))
    expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('2222')
  })

  it('🔴 si el PIN conservado ya lo usa otra persona ahí, dice de quién es y no guarda a nadie', async () => {
    upsert.mockRejectedValue(new ConflictError('Este PIN ya está en uso en esta sucursal'))

    await expect(grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'WAITER' as any }], actor, conservando)).rejects.toMatchObject({
      statusCode: 409,
      message: 'El PIN de Ana López ya lo usa otra persona en esta sucursal. Escríbele uno nuevo.',
    })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('un PIN escrito que choca sigue con el aviso genérico', async () => {
    upsert.mockRejectedValue(new ConflictError('Este PIN ya está en uso en esta sucursal'))

    await expect(
      grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'WAITER' as any, pin: '1234' }], actor, conservando),
    ).rejects.toThrow('Este PIN ya está en uso en esta sucursal')
  })

  it('si la transacción se repite (dos a la vez), se vuelve a preparar', async () => {
    const preparar = jest.fn(conservando)
    upsert.mockRejectedValueOnce(Object.assign(new Error('choque'), { code: 'P2002' }))

    await grantVenueAccessBatch('venue-1', [{ staffId: 's1', role: 'WAITER' as any }], actor, preparar)

    expect(preparar).toHaveBeenCalledTimes(2)
  })
})
