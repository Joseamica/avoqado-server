/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3; Codex f3-código r1 #1 y r2 #1): `/health` trae una marca fija que sólo tiene el
 * SERVIDOR que ya sabe de listas exactas (3a), y la huella corta de SU base (`bd`). El script de la migración exige las dos antes
 * de tomar la foto o aplicar: así sabe que el servidor en vivo es 3a y habla con la MISMA base que el script.
 */
import { createHash } from 'node:crypto'
import request from 'supertest'
import app from '../../src/app'
import { MARCA_DE_SALUD } from '../../src/lib/permisosDelRol'
import { calcularHuellaDeLaBase, crearHuellaDeLaBase, metodoDeHuella, VIGENCIA_DE_LA_HUELLA_MS } from '../../src/lib/huellaDeLaBase'
import { prismaMock } from '../__helpers__/setup'

/**
 * Base de mentira: contesta según la consulta. `sys` = la fila de `pg_control_system()` o 'sin-permiso'; `oid` = la del respaldo.
 */
const SYS = { id: '7300000000000000001', bd: 'av-db' }
const OID = { id: '16384', bd: 'av-db', arranque: '1733330000123456' }
const baseFalsa = (o: { sys?: object | 'sin-permiso'; oid?: object | 'sin-permiso' } = {}) =>
  ({
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      const r = sql.join('?').includes('pg_control_system') ? (o.sys ?? SYS) : (o.oid ?? OID)
      if (r === 'sin-permiso') throw new Error('permission denied for function pg_control_system')
      return [r]
    }),
  }) as any
const hex = (x: string) => createHash('sha256').update(x).digest('hex').slice(0, 12)
const ESPERADA = `sys-${hex('sys:7300000000000000001/av-db')}`
const DE_RESPALDO = `oid-${hex('oid:16384/av-db/1733330000123456')}`

describe('huella de la base', () => {
  it('«sys-»: los primeros 12 hex del sha256 de system_identifier y current_database()', async () => {
    expect(await calcularHuellaDeLaBase(baseFalsa())).toBe(ESPERADA)
  })

  it('si system_identifier no se puede leer (permiso), «oid-»: oid de la base, su nombre y el arranque de Postgres', async () => {
    const db = baseFalsa({ sys: 'sin-permiso' })
    expect(await calcularHuellaDeLaBase(db)).toBe(DE_RESPALDO)
    expect(db.$queryRaw).toHaveBeenCalledTimes(2)
  })

  it('🔴 el respaldo distingue dos clústeres con la misma base y el mismo oid (por el arranque de Postgres)', async () => {
    const uno = await calcularHuellaDeLaBase(baseFalsa({ sys: 'sin-permiso' }))
    const otro = await calcularHuellaDeLaBase(baseFalsa({ sys: 'sin-permiso', oid: { ...OID, arranque: '1733339999000000' } }))
    expect(uno).toBe(DE_RESPALDO)
    expect(otro).toMatch(/^oid-[0-9a-f]{12}$/)
    expect(otro).not.toBe(uno)
  })

  it('con el método pedido calcula SÓLO ése: «oid» aunque pueda leer system_identifier; «sys» sin permiso lanza', async () => {
    const db = baseFalsa()
    expect(await calcularHuellaDeLaBase(db, 'oid')).toBe(DE_RESPALDO)
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
    await expect(calcularHuellaDeLaBase(baseFalsa({ sys: 'sin-permiso' }), 'sys')).rejects.toThrow()
  })

  it('metodoDeHuella lee el método del valor, y nada más', () => {
    expect(metodoDeHuella(ESPERADA)).toBe('sys')
    expect(metodoDeHuella(DE_RESPALDO)).toBe('oid')
    for (const x of [undefined, null, 1, '', 'abc123abc123', 'sys-xyz', 'sys-ABCDEFABCDEF', `${ESPERADA}0`, 'otro-abcdefabcdef'])
      expect(metodoDeHuella(x)).toBeNull()
  })

  it('si fallan los dos caminos, lanza', async () => {
    await expect(calcularHuellaDeLaBase(baseFalsa({ sys: 'sin-permiso', oid: 'sin-permiso' }))).rejects.toThrow()
  })

  it('sin fila, lanza (quien la usa decide)', async () => {
    await expect(calcularHuellaDeLaBase({ $queryRaw: jest.fn(async () => []) } as any)).rejects.toThrow()
  })
})

describe('huella para /health: se recalcula cada minuto (Codex f3-código r4)', () => {
  const REINICIADO = { ...OID, arranque: '1733339999000000' }
  const DESPUES = `oid-${hex('oid:16384/av-db/1733339999000000')}`
  let t: number
  const reloj = () => t
  beforeEach(() => {
    t = 1_000_000
  })

  it('🔴 un reinicio de Postgres se ve a más tardar al minuto, y dentro del minuto sale de la memoria sin consultar', async () => {
    const opciones: { sys: 'sin-permiso'; oid: object } = { sys: 'sin-permiso', oid: OID }
    const db = baseFalsa(opciones)
    const huella = crearHuellaDeLaBase(db, { ahora: reloj })
    expect(await huella()).toBe(DE_RESPALDO)
    const consultas = db.$queryRaw.mock.calls.length
    opciones.oid = REINICIADO
    t += VIGENCIA_DE_LA_HUELLA_MS - 1
    expect(await huella()).toBe(DE_RESPALDO)
    expect(db.$queryRaw).toHaveBeenCalledTimes(consultas)
    t += 1
    expect(await huella()).toBe(DESPUES)
  })

  it('🔴 si el cálculo falla, avisa y se queda la última buena otro minuto', async () => {
    let falla = false
    const db = {
      $queryRaw: jest.fn(async () => {
        if (falla) throw new Error('se cayó la conexión')
        return [SYS]
      }),
    } as any
    const avisar = jest.fn()
    const huella = crearHuellaDeLaBase(db, { ahora: reloj, avisar })
    expect(await huella()).toBe(ESPERADA)
    falla = true
    t += VIGENCIA_DE_LA_HUELLA_MS
    expect(await huella()).toBe(ESPERADA)
    expect(avisar).toHaveBeenCalledTimes(1)
    const consultas = db.$queryRaw.mock.calls.length
    t += VIGENCIA_DE_LA_HUELLA_MS - 1
    expect(await huella()).toBe(ESPERADA)
    expect(db.$queryRaw).toHaveBeenCalledTimes(consultas)
  })

  it('🔴 peticiones al mismo tiempo esperan UNA sola consulta', async () => {
    let soltar!: (v: unknown) => void
    const db = { $queryRaw: jest.fn(() => new Promise(r => (soltar = r))) } as any
    const huella = crearHuellaDeLaBase(db, { ahora: reloj })
    const tres = [huella(), huella(), huella()]
    soltar([SYS])
    expect(await Promise.all(tres)).toEqual([ESPERADA, ESPERADA, ESPERADA])
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('si la base tarda, contesta sin esperarla (la salud no se cuelga) y la consulta sigue sola', async () => {
    let soltar!: (v: unknown) => void
    const db = { $queryRaw: jest.fn(() => new Promise(r => (soltar = r))) } as any
    const huella = crearHuellaDeLaBase(db, { ahora: reloj, esperaMaxima: 5 })
    expect(await huella()).toBeUndefined()
    soltar([SYS])
    await new Promise(r => setImmediate(r))
    expect(await huella()).toBe(ESPERADA)
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
  })
})

describe('GET /health', () => {
  const logger = jest.requireMock('@/config/logger').default
  const T0 = Date.now()
  let ahora: jest.SpyInstance<number, []>
  beforeEach(() => {
    ahora = jest.spyOn(Date, 'now')
  })
  afterEach(() => ahora.mockRestore())

  it('si la consulta falla, no trae `bd`, avisa, no lanza y sigue contestando ok con la marca', async () => {
    ahora.mockReturnValue(T0)
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1 })
    expect(MARCA_DE_SALUD).toEqual({ listasExactas: 1 })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('huella de la base'), expect.anything())
  })

  it('al minuto la vuelve a calcular y trae `bd` junto a la marca (aditivo)', async () => {
    ahora.mockReturnValue(T0 + VIGENCIA_DE_LA_HUELLA_MS)
    prismaMock.$queryRaw.mockImplementationOnce(async () => [SYS])
    const res = await request(app).get('/health')
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1, bd: ESPERADA })
  })

  it('si al siguiente minuto falla, sigue trayendo la última buena', async () => {
    ahora.mockReturnValue(T0 + 2 * VIGENCIA_DE_LA_HUELLA_MS)
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body.bd).toBe(ESPERADA)
  })
})
