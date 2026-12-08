import AppError from '@/errors/AppError'
import {
  assertVenueSalesEnabledInTx,
  comoErrorDeVentasApagadas,
  esVentasApagadasDeLaBase,
  extensionVentasApagadas,
} from '@/utils/ventasApagadas'

/** hz:ddfcd1d0:D5 (B): el rechazo del disparador de ventas apagadas se vuelve el 403 de siempre; lo demás pasa intacto. */
const deModelo = () =>
  Object.assign(
    new Error(
      'Invalid `prisma.order.create()` invocation: … PostgresError { code: "P0001", message: "VENUE_SALES_DISABLED", severity: "ERROR" }',
    ),
    {
      name: 'PrismaClientUnknownRequestError',
    },
  )
const deSqlCrudo = () => ({ code: 'P2010', meta: { code: 'P0001', message: 'ERROR: VENUE_SALES_DISABLED' }, message: 'Raw query failed' })

describe('esVentasApagadasDeLaBase', () => {
  it('reconoce las dos formas del rechazo (operación de modelo y SQL crudo)', () => {
    expect(esVentasApagadasDeLaBase(deModelo())).toBe(true)
    expect(esVentasApagadasDeLaBase(deSqlCrudo())).toBe(true)
  })

  it('no confunde otros rechazos de la base ni un AppError ya traducido', () => {
    expect(esVentasApagadasDeLaBase(new Error('PostgresError { code: "P0001", message: "PRODUCTO_CON_VENTAS_NO_SE_BORRA" }'))).toBe(false)
    expect(esVentasApagadasDeLaBase({ code: 'P2002', meta: { target: ['id'] } })).toBe(false)
    expect(esVentasApagadasDeLaBase({ code: 'P2010', meta: { code: '23505', message: 'VENUE_SALES_DISABLED' } })).toBe(false)
    expect(esVentasApagadasDeLaBase(new AppError('VENUE_SALES_DISABLED', 403, true, 'VENUE_SALES_DISABLED'))).toBe(false)
    expect(esVentasApagadasDeLaBase(null)).toBe(false)
  })
})

describe('comoErrorDeVentasApagadas', () => {
  it('lo vuelve el 403 VENUE_SALES_DISABLED operativo', () => {
    const e = comoErrorDeVentasApagadas(deModelo())
    expect(e).toBeInstanceOf(AppError)
    expect(e).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED', isOperational: true })
  })

  it('cualquier otro error sale el mismo objeto', () => {
    const otro = new Error('se cayó la conexión')
    expect(comoErrorDeVentasApagadas(otro)).toBe(otro)
  })
})

describe('extensionVentasApagadas', () => {
  const crear = extensionVentasApagadas.query.order.create

  it('cubre toda escritura que puede insertar una venta', () => {
    expect(Object.keys(extensionVentasApagadas.query.order).sort()).toEqual(['create', 'createMany', 'createManyAndReturn', 'upsert'])
  })

  it('deja pasar el resultado y llama UNA vez a la consulta, sin lanzar consultas propias', async () => {
    const query = jest.fn().mockResolvedValue({ id: 'o1' })
    await expect(crear({ args: { data: {} }, query })).resolves.toEqual({ id: 'o1' })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('traduce el rechazo del disparador y deja intactos los demás errores', async () => {
    await expect(crear({ args: {}, query: jest.fn().mockRejectedValue(deModelo()) })).rejects.toMatchObject({
      statusCode: 403,
      code: 'VENUE_SALES_DISABLED',
    })
    const otro = new Error('deadlock')
    await expect(crear({ args: {}, query: jest.fn().mockRejectedValue(otro) })).rejects.toBe(otro)
  })
})

// hz:ddfcd1d0:D5 (Codex r7 #5): la misma lectura que el disparador de `Order`, dentro de la transacción del cobro.
describe('assertVenueSalesEnabledInTx', () => {
  const txQue = (nivel: string, vende: boolean) => {
    const $queryRaw = jest.fn().mockResolvedValueOnce([{ nivel }])
    if (nivel === 'read committed') $queryRaw.mockResolvedValueOnce([{}])
    $queryRaw.mockResolvedValueOnce([{ vende }])
    return { $queryRaw } as any
  }
  const sql = (tx: any, i: number) => (tx.$queryRaw.mock.calls[i][0] as TemplateStringsArray).join('?')

  it('READ COMMITTED: toma el candado compartido de las ventas de la sucursal y DESPUÉS lee', async () => {
    const tx = txQue('read committed', true)
    await expect(assertVenueSalesEnabledInTx(tx, 'v1')).resolves.toBeUndefined()
    expect(sql(tx, 1)).toContain('pg_advisory_xact_lock_shared')
    expect(tx.$queryRaw.mock.calls[1][1]).toBe('ventas-de-la-sucursal:v1')
    expect(sql(tx, 2)).toContain('FROM "Venue"')
  })

  it('REPEATABLE READ/SERIALIZABLE: lee la copia del interruptor FOR SHARE, sin el candado', async () => {
    const tx = txQue('serializable', true)
    await assertVenueSalesEnabledInTx(tx, 'v1')
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
    expect(sql(tx, 1)).toContain('"VenueSalesSwitch"')
    expect(sql(tx, 1)).toContain('FOR SHARE')
  })

  it('apagadas: 403 VENUE_SALES_DISABLED', async () => {
    await expect(assertVenueSalesEnabledInTx(txQue('read committed', false), 'v1')).rejects.toMatchObject({
      statusCode: 403,
      code: 'VENUE_SALES_DISABLED',
    })
  })
})
