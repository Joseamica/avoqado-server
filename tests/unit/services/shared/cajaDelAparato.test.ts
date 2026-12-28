import { TerminalType } from '@prisma/client'
import { runWithContext, getContext } from '@/observability/executionContext'
import { cajaDeLaPeticion, cajaEfectiva, cajaKey, VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'

const MIN = 100
const conMinima = (tipo: TerminalType, n: number | null) => {
  const antes = VERSION_MINIMA_VARIAS_CAJAS[tipo]
  VERSION_MINIMA_VARIAS_CAJAS[tipo] = n
  return () => {
    VERSION_MINIMA_VARIAS_CAJAS[tipo] = antes
  }
}
const t = (type: TerminalType, cashRegisterId: string | null, sinCaja = false) => ({ type, cashRegisterId, sinCaja })

describe('cajaEfectiva', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_ANDROID', MIN)
  })
  afterEach(() => restaurar())

  it('POS_ANDROID con versión suficiente y caja extra → EXTRA', () => {
    expect(cajaEfectiva(t('POS_ANDROID', 'c1'), MIN)).toEqual({ tipo: 'EXTRA', id: 'c1' })
  })
  it('con sinCaja → NINGUNA', () => {
    expect(cajaEfectiva(t('POS_ANDROID', null, true), MIN)).toEqual({ tipo: 'NINGUNA' })
  })
  it('versión menor a la mínima → PRINCIPAL (con caja y con sinCaja)', () => {
    expect(cajaEfectiva(t('POS_ANDROID', 'c1'), MIN - 1)).toEqual({ tipo: 'PRINCIPAL' })
    expect(cajaEfectiva(t('POS_ANDROID', null, true), MIN - 1)).toEqual({ tipo: 'PRINCIPAL' })
  })
  it('versión desconocida → PRINCIPAL', () => {
    expect(cajaEfectiva(t('POS_ANDROID', 'c1'), null)).toEqual({ tipo: 'PRINCIPAL' })
  })
  it('POS_IOS con cualquier versión → PRINCIPAL', () => {
    expect(cajaEfectiva(t('POS_IOS', 'c1'), 99999)).toEqual({ tipo: 'PRINCIPAL' })
  })
  it('TPV con mínima null → PRINCIPAL', () => {
    expect(cajaEfectiva(t('TPV_ANDROID', 'c1'), 99999)).toEqual({ tipo: 'PRINCIPAL' })
  })
  it('POS_DESKTOP con el build fijo 55 → PRINCIPAL', () => {
    expect(cajaEfectiva(t('POS_DESKTOP', 'c1'), 55)).toEqual({ tipo: 'PRINCIPAL' })
  })
  it('sin ficha de caja → PRINCIPAL', () => {
    expect(cajaEfectiva(t('POS_ANDROID', null), MIN)).toEqual({ tipo: 'PRINCIPAL' })
  })
})

describe('VERSION_MINIMA_VARIAS_CAJAS', () => {
  it('sólo el POS de ANDROID y WINDOWS está prendido, desde la 2.25.84 (código 154 de Play)', () => {
    const { POS_ANDROID, ...lasDemas } = VERSION_MINIMA_VARIAS_CAJAS
    expect(POS_ANDROID).toBe(154)
    for (const v of Object.values(lasDemas)) expect(v).toBeNull()
  })
  it('la 2.25.82 (153), el número del archivo (73) y una versión desconocida siguen como antes; la 2.25.84 usa la caja de su ficha', () => {
    for (const vieja of [153, 73, 55, null]) expect(cajaEfectiva(t('POS_ANDROID', null, true), vieja)).toEqual({ tipo: 'PRINCIPAL' })
    expect(cajaEfectiva(t('POS_ANDROID', null, true), 154)).toEqual({ tipo: 'NINGUNA' })
  })
})

describe('cajaKey', () => {
  it('null para principal, el id para extra', () => {
    expect(cajaKey({ tipo: 'PRINCIPAL' })).toBeNull()
    expect(cajaKey({ tipo: 'EXTRA', id: 'c1' })).toBe('c1')
  })
})

describe('cajaDeLaPeticion', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_ANDROID', MIN)
  })
  afterEach(() => restaurar())

  const ctx = (extra: object) => ({ correlationId: 'x', source: 'http' as const, entrypoint: 'GET /x', ...extra })
  const fila = (o: object = {}) => ({
    venueId: 'v1',
    type: 'POS_ANDROID',
    cashRegisterId: 'c1',
    sinCaja: false,
    version: '2.25.15',
    systemInfo: { versionCode: MIN },
    ...o,
  })

  it('sin aparato en el contexto → PRINCIPAL, sin consultar', async () => {
    const db = { terminal: { findFirst: jest.fn() } }
    await runWithContext(ctx({}), async () => expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'PRINCIPAL' }))
    expect(db.terminal.findFirst).not.toHaveBeenCalled()
  })

  it('serial desconocido → PRINCIPAL', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(null) } }
    await runWithContext(ctx({ terminalSerial: 'S1' }), async () =>
      expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'PRINCIPAL' }),
    )
  })

  it('aparato de OTRA sucursal → PRINCIPAL', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila({ venueId: 'otra' })) } }
    await runWithContext(ctx({ aparatoDelPos: 'D1', cliente: { versionCode: MIN } }), async () =>
      expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'PRINCIPAL' }),
    )
  })

  it('POS con versión del contexto suficiente → EXTRA', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila()) } }
    await runWithContext(ctx({ aparatoDelPos: 'D1', cliente: { versionCode: MIN } }), async () =>
      expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'EXTRA', id: 'c1' }),
    )
    expect(db.terminal.findFirst.mock.calls[0][0].where).toMatchObject({ venueId: 'v1', deviceUid: 'D1' })
  })

  it('sin cabecera usa systemInfo.versionCode (version es texto «2.25.15»)', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila()) } }
    await runWithContext(ctx({ aparatoDelPos: 'D1' }), async () =>
      expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'EXTRA', id: 'c1' }),
    )
    expect(db.terminal.findFirst.mock.calls[0][0].select.systemInfo).toBe(true)
  })

  it('sin versionCode entero en systemInfo → PRINCIPAL', async () => {
    for (const systemInfo of [null, {}, { versionCode: '120' }, { versionCode: 1.5 }]) {
      const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila({ systemInfo })) } }
      await runWithContext(ctx({ aparatoDelPos: 'D1' }), async () =>
        expect(await cajaDeLaPeticion(db as any, 'v1')).toEqual({ tipo: 'PRINCIPAL' }),
      )
    }
  })

  it('el mismo aparato, con y sin cabecera, resuelve la misma caja', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila()) } }
    const con = await runWithContext(ctx({ aparatoDelPos: 'D1', cliente: { versionCode: MIN } }), () => cajaDeLaPeticion(db as any, 'v1'))
    const sin = await runWithContext(ctx({ aparatoDelPos: 'D1' }), () => cajaDeLaPeticion(db as any, 'v1'))
    expect(con).toEqual(sin)
    expect(con).toEqual({ tipo: 'EXTRA', id: 'c1' })
  })

  it('dos llamadas en la misma petición → una sola consulta', async () => {
    const db = { terminal: { findFirst: jest.fn().mockResolvedValue(fila()) } }
    await runWithContext(ctx({ terminalSerial: 'S1', cliente: { versionCode: MIN } }), async () => {
      const a = await cajaDeLaPeticion(db as any, 'v1')
      const b = await cajaDeLaPeticion(db as any, 'v1')
      expect(a).toEqual(b)
      expect(getContext()).toBeDefined()
    })
    expect(db.terminal.findFirst).toHaveBeenCalledTimes(1)
  })
})
