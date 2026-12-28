import { Prisma } from '@prisma/client'

import { ConflictError } from '@/errors/AppError'
import {
  isDatabaseUnavailableError,
  isDeadlockError,
  isModelLockTimeoutError,
  isRetryableDbError,
  isSerializationFailure,
  withSerializableRetry,
} from '@/utils/serializableRetry'
import { prismaMock } from '../../__helpers__/setup'

describe('serializableRetry', () => {
  describe('isRetryableDbError', () => {
    it.each([
      [{ code: 'P2034' }, true],
      [{ code: '40001' }, true],
      [{ code: '55P03' }, true],
      [{ code: 'P2010', meta: { code: '40001' } }, true],
      [{ code: 'P2010', meta: { code: '55P03' } }, true],
      [{ code: 'P2010', meta: { sqlState: '40001' } }, true],
      [{ code: 'P2010', cause: { code: '55P03' } }, true],
      [{ code: 'P2028' }, false],
      [{ code: 'P2010', meta: { code: '23505' } }, false],
      [{ code: 'P2010', cause: { code: '23505' } }, false],
      [null, false],
    ])('classifies %j as %s', (error, expected) => {
      expect(isRetryableDbError(error)).toBe(expected)
    })
  })

  // Forma MEDIDA el 28-sep contra Postgres (Prisma 6.19.3): un lock_timeout vencido en una consulta de MODELO llega sin `code`
  // ni `meta`; el SQLSTATE sólo viaja en el `QueryError(PostgresError { code: "55P03", … })` del mensaje.
  describe('isSerializationFailure', () => {
    it('reconoce P2034, el 40001 directo y el 40001 envuelto en P2010 (consulta cruda)', () => {
      expect(isSerializationFailure({ code: 'P2034' })).toBe(true)
      expect(isSerializationFailure({ code: '40001' })).toBe(true)
      expect(isSerializationFailure({ code: 'P2010', meta: { code: '40001' } })).toBe(true)
    })

    it('no reconoce un candado vencido (55P03), un deadlock (40P01), otro P2010 ni un error vacío', () => {
      expect(isSerializationFailure({ code: 'P2010', meta: { code: '55P03' } })).toBe(false)
      expect(isSerializationFailure({ code: 'P2010', meta: { code: '40P01' } })).toBe(false)
      expect(isSerializationFailure({ code: 'P2002' })).toBe(false)
      expect(isSerializationFailure(null)).toBe(false)
    })
  })

  describe('isModelLockTimeoutError', () => {
    const conPostgres = (sqlState: string, mensaje: string) =>
      '\nInvalid `prisma.journalEntry.create()` invocation:\n\n\nError occurred during query execution:\n' +
      `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "${mensaje}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`
    const desconocido = (mensaje: string) => new Prisma.PrismaClientUnknownRequestError(mensaje, { clientVersion: '6.19.3' })

    it('reconoce el 55P03 de una consulta de modelo (la forma medida)', () => {
      expect(isModelLockTimeoutError(desconocido(conPostgres('55P03', 'canceling statement due to lock timeout')))).toBe(true)
    })

    it('no reconoce otro SQLSTATE en la misma forma (57014, statement_timeout)', () => {
      expect(isModelLockTimeoutError(desconocido(conPostgres('57014', 'canceling statement due to statement timeout')))).toBe(false)
    })

    it('no reconoce el mismo texto fuera de un error desconocido de Prisma, ni un error vacío', () => {
      expect(isModelLockTimeoutError(new Error(conPostgres('55P03', 'canceling statement due to lock timeout')))).toBe(false)
      expect(isModelLockTimeoutError(null)).toBe(false)
    })

    it('el crudo (P2010) sigue siendo cosa de isRetryableDbError, que no cambia', () => {
      expect(isRetryableDbError({ code: 'P2010', meta: { code: '55P03' } })).toBe(true)
      expect(isRetryableDbError(desconocido(conPostgres('55P03', 'canceling statement due to lock timeout')))).toBe(false)
    })
  })

  // Ola 2 · A (Codex P1): Prisma 6.19.3 tampoco traduce 40P01 en una consulta de MODELO (sólo 40001 → P2034): llega como
  // `PrismaClientUnknownRequestError` con el SQLSTATE sólo en el `QueryError(PostgresError { code: "40P01", … })` del mensaje
  // (medido el 28-sep con el INSERT de JournalLine víctima de un bloqueo mutuo real: evidencia ola2-rojo-int).
  describe('isDeadlockError', () => {
    const conPostgres = (sqlState: string, mensaje: string) =>
      '\nInvalid `prisma.journalEntry.create()` invocation:\n\n\nError occurred during query execution:\n' +
      `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "${mensaje}", severity: "ERROR", detail: Some("Process 21717 waits for ShareLock on transaction 390514; blocked by process 21733.\\nProcess 21733 waits for ShareLock on transaction 390516; blocked by process 21717."), column: None, hint: Some("See server log for query details.") }), transient: false })`
    const desconocido = (mensaje: string) => new Prisma.PrismaClientUnknownRequestError(mensaje, { clientVersion: '6.19.3' })

    it('reconoce el 40P01 directo y el envuelto en P2010 (como hoy)', () => {
      expect(isDeadlockError({ code: '40P01' })).toBe(true)
      expect(isDeadlockError({ code: 'P2010', meta: { code: '40P01' } })).toBe(true)
    })

    it('reconoce el 40P01 de una consulta de modelo (la forma medida)', () => {
      expect(isDeadlockError(desconocido(conPostgres('40P01', 'deadlock detected')))).toBe(true)
    })

    it('no reconoce otro SQLSTATE en la misma forma, el mismo texto fuera de Prisma ni un error vacío', () => {
      expect(isDeadlockError(desconocido(conPostgres('55P03', 'canceling statement due to lock timeout')))).toBe(false)
      expect(isDeadlockError(desconocido(conPostgres('57014', 'canceling statement due to statement timeout')))).toBe(false)
      expect(isDeadlockError(new Error(conPostgres('40P01', 'deadlock detected')))).toBe(false)
      expect(isDeadlockError(null)).toBe(false)
    })

    it('el clasificador del catálogo NO lo reintenta (R10, T4-R1): ni isRetryableDbError ni isModelLockTimeoutError lo ven', () => {
      const bloqueoMutuo = desconocido(conPostgres('40P01', 'deadlock detected'))
      expect(isRetryableDbError(bloqueoMutuo)).toBe(false)
      expect(isModelLockTimeoutError(bloqueoMutuo)).toBe(false)
    })
  })

  // Planes libres B4 (Codex código r3 H2): «la base no contesta» en las tres formas de Prisma. Lo demás es del dato o de la consulta.
  describe('isDatabaseUnavailableError', () => {
    const deModelo = (sqlState: string) =>
      new Prisma.PrismaClientUnknownRequestError(
        `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "x", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
        { clientVersion: '6.19.3' },
      )
    it.each([
      ['sin conexión', { code: 'P1001' }],
      ['sin conexión libre en el pool', { code: 'P2024' }],
      ['la transacción de Prisma ya se cerró', { code: 'P2028' }],
      ['transacción abortada, consulta cruda', { code: 'P2010', meta: { code: '25P02' } }],
      ['transacción abortada, consulta de modelo', deModelo('25P02')],
      ['transacción abortada, directo', { code: '25P02' }],
      ['statement_timeout', { code: 'P2010', meta: { code: '57014' } }],
      ['la base se apaga', deModelo('57P01')],
      ['demasiadas conexiones', { code: '53300' }],
      ['se cayó la conexión', { code: 'P2010', meta: { code: '08006' } }],
    ])('sí: %s', (_, error) => expect(isDatabaseUnavailableError(error)).toBe(true))

    it.each([
      ['una columna que no existe', { code: 'P2010', meta: { code: '42703' } }],
      ['un dato que no se puede leer', { code: 'P2023' }],
      ['un duplicado', { code: 'P2002' }],
      ['un duplicado, consulta de modelo', deModelo('23505')],
      ['un error nuestro', new ConflictError('x')],
      ['el mismo texto fuera de Prisma', new Error('PostgresError { code: "25P02"')],
      ['nada', null],
    ])('no: %s', (_, error) => expect(isDatabaseUnavailableError(error)).toBe(false))
  })

  it('treats maxRetries as the total attempt count and eventually resolves', async () => {
    prismaMock.$transaction.mockRejectedValueOnce({ code: 'P2034' }).mockRejectedValueOnce({ code: 'P2034' }).mockResolvedValueOnce('done')

    await expect(withSerializableRetry(async () => 'ignored', { maxRetries: 3, baseDelayMs: 0 })).resolves.toBe('done')

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    expect(prismaMock.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable',
      timeout: 10_000,
    })
    expect(prismaMock.$transaction.mock.calls[2][1]).not.toHaveProperty('maxWait')
  })

  it('preserves the explicit Order lock budget on every native Serializable attempt', async () => {
    prismaMock.$transaction.mockRejectedValueOnce({ code: 'P2034' }).mockResolvedValueOnce('done')
    const options = { timeoutMs: 15_000, maxWaitMs: 5_000, maxRetries: 2, baseDelayMs: 0 }

    await expect(withSerializableRetry(async () => 'ignored', options)).resolves.toBe('done')

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    for (const call of prismaMock.$transaction.mock.calls) {
      expect(call[1]).toEqual({ isolationLevel: 'Serializable', timeout: 15_000, maxWait: 5_000 })
    }
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects supplied invalid maxWaitMs %s before opening a transaction',
    async maxWaitMs => {
      const options = { maxWaitMs, baseDelayMs: 0 }
      await expect(withSerializableRetry(async () => undefined, options)).rejects.toThrow('maxWaitMs')
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    },
  )

  it('keeps five attempts by default and omits maxWait for existing callers', async () => {
    prismaMock.$transaction.mockRejectedValue({ code: '40001' })

    await expect(withSerializableRetry(async () => undefined, { baseDelayMs: 0 })).rejects.toBeInstanceOf(ConflictError)

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(5)
    for (const call of prismaMock.$transaction.mock.calls) {
      expect(call[1]).toEqual({ isolationLevel: 'Serializable', timeout: 10_000 })
      expect(call[1]).not.toHaveProperty('maxWait')
    }
  })

  it('propagates reservation P2002 by identity without another attempt', async () => {
    const original = Object.assign(new Error('Unique constraint'), {
      code: 'P2002',
      meta: { target: 'Order_reservationId_alive_or_merged_key' },
    })
    prismaMock.$transaction.mockRejectedValue(original)
    const options = { timeoutMs: 15_000, maxWaitMs: 5_000, baseDelayMs: 0 }

    await expect(withSerializableRetry(async () => undefined, options)).rejects.toBe(original)

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('surfaces exhaustion as an operational HTTP 409 without a Prisma code', async () => {
    prismaMock.$transaction.mockRejectedValue({ code: 'P2034' })

    const error = await withSerializableRetry(async () => undefined, { maxRetries: 2, baseDelayMs: 0 }).catch(value => value)

    expect(error).toBeInstanceOf(ConflictError)
    expect(error).toMatchObject({ statusCode: 409 })
    expect(error.code).toBeUndefined()
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
  })

  it('rethrows a non-retryable error by identity', async () => {
    const original = Object.assign(new Error('unique violation'), { code: 'P2010', meta: { code: '23505' } })
    prismaMock.$transaction.mockRejectedValue(original)

    await expect(withSerializableRetry(async () => undefined, { baseDelayMs: 0 })).rejects.toBe(original)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  // hz:ea4f509b:D2 (Codex r14 #3): el panel y la página esperan 15 s. Con el tope TOTAL, ningún intento (con su espera por conexión)
  // puede terminar —ni guardar— después del tope; al acabarse, sale el 409 de siempre. Sin tope, igual que hoy.
  describe('topeTotalMs', () => {
    let ahora = 0
    beforeEach(() => {
      ahora = 1_000_000
      jest.spyOn(Date, 'now').mockImplementation(() => ahora)
    })
    afterEach(() => jest.restoreAllMocks())

    it('el primer intento tiene todo el tope (no aparta la espera por conexión), los siguientes lo que queda, y al acabarse sale el 409', async () => {
      const inicio = ahora
      prismaMock.$transaction.mockImplementation(async () => {
        ahora += 4_000 // cada intento choca tras 4 s
        throw { code: 'P2034' }
      })

      const error = await withSerializableRetry(async () => undefined, { topeTotalMs: 10_000, baseDelayMs: 0 }).catch(e => e)

      expect(error).toBeInstanceOf(ConflictError)
      expect(error).toMatchObject({ statusCode: 409 })
      const llamadas = prismaMock.$transaction.mock.calls.map((c: unknown[]) => c[1] as { timeout: number; maxWait: number })
      expect(llamadas[0]).toEqual({ isolationLevel: 'Serializable', timeout: 10_000, maxWait: 2_000 })
      expect(llamadas.map((o: { timeout: number }) => o.timeout)).toEqual([10_000, 6_000, 2_000])
    })

    // Codex r15 #3: si Prisma vence el intento (P2028), la transacción se deshizo: es el 409 de siempre, no un 500 («No supimos…»).
    it('dentro del tope, un P2028 (Prisma venció el intento) sale como el 409 de siempre', async () => {
      prismaMock.$transaction.mockRejectedValueOnce({ code: 'P2028', message: 'Transaction already closed' })

      const error = await withSerializableRetry(async () => undefined, { topeTotalMs: 10_000, baseDelayMs: 0 }).catch(e => e)

      expect(error).toBeInstanceOf(ConflictError)
      expect(error).toMatchObject({ statusCode: 409 })
      expect(error.code).toBeUndefined()
    })

    // Codex r16 #1: si el trabajo ya terminó y Prisma vence el plazo en el COMMIT, Postgres pudo guardar. No se dice «rechazado»: sale tal
    // cual (500) y la pantalla dice «No supimos si el cambio quedó».
    it('con tope, un P2028 después de que el trabajo terminó (en el COMMIT) sale tal cual, no como 409', async () => {
      const original = { code: 'P2028', message: 'Transaction already closed' }
      prismaMock.$transaction.mockImplementation(async (cuerpo: any) => {
        await cuerpo(prismaMock)
        throw original
      })

      await expect(withSerializableRetry(async () => 'guardado', { topeTotalMs: 10_000, baseDelayMs: 0 })).rejects.toBe(original)
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    })

    it('sin tope, un P2028 sale tal cual (como hoy)', async () => {
      const original = { code: 'P2028' }
      prismaMock.$transaction.mockRejectedValueOnce(original)
      await expect(withSerializableRetry(async () => undefined, { baseDelayMs: 0 })).rejects.toBe(original)
    })

    // Nada se guarda después del tope: si el trabajo de la transacción termina tarde (la conexión tardó en llegar), se deshace.
    it('si el trabajo termina después del tope, la transacción se deshace y sale el 409', async () => {
      prismaMock.$transaction.mockImplementation(async (cuerpo: any) => cuerpo(prismaMock))

      const error = await withSerializableRetry(
        async () => {
          ahora += 10_001
          return 'guardado'
        },
        { topeTotalMs: 10_000, baseDelayMs: 0 },
      ).catch(e => e)

      expect(error).toBeInstanceOf(ConflictError)
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    })

    it('respeta un timeoutMs y un maxWaitMs más chicos que el tope', async () => {
      prismaMock.$transaction.mockResolvedValueOnce('ok')
      await expect(withSerializableRetry(async () => 'x', { topeTotalMs: 10_000, timeoutMs: 3_000, maxWaitMs: 1_000 })).resolves.toBe('ok')
      expect(prismaMock.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'Serializable', timeout: 3_000, maxWait: 1_000 })
    })

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rechaza un topeTotalMs inválido (%s) antes de abrir la transacción',
      async tope => {
        await expect(withSerializableRetry(async () => undefined, { topeTotalMs: tope })).rejects.toThrow('topeTotalMs')
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
      },
    )
  })

  it.each([
    [{ maxRetries: 0 }, 'maxRetries'],
    [{ maxRetries: 1.5 }, 'maxRetries'],
    [{ timeoutMs: 0 }, 'timeoutMs'],
    [{ baseDelayMs: -1 }, 'baseDelayMs'],
  ])('rejects invalid options %j before opening a transaction', async (options, optionName) => {
    await expect(withSerializableRetry(async () => undefined, options)).rejects.toThrow(optionName)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})
