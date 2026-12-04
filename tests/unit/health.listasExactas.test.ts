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

describe('huella para /health: se recalcula cada minuto (Codex f3-código r4 y r5)', () => {
  const REINICIADO = { ...OID, arranque: '1733339999000000' }
  const DESPUES = `oid-${hex('oid:16384/av-db/1733339999000000')}`
  const otraFila = (n: number) => ({ id: `730000000000000000${n}`, bd: 'av-db' })
  const otra = (n: number) => `sys-${hex(`sys:730000000000000000${n}/av-db`)}`
  const vaciar = () => new Promise(r => setImmediate(r))
  let t: number
  const reloj = () => t
  beforeEach(() => {
    t = 1_000_000
  })

  it('🔴 un reinicio de Postgres se ve al minuto: el chequeo que vence contesta la guardada y arranca el refresco', async () => {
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
    expect(await huella()).toBe(DE_RESPALDO)
    await vaciar()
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
    await vaciar()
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

  it('sin huella todavía y la base lenta, contesta sin esperarla más del tope y la consulta sigue sola', async () => {
    let soltar!: (v: unknown) => void
    const db = { $queryRaw: jest.fn(() => new Promise(r => (soltar = r))) } as any
    const huella = crearHuellaDeLaBase(db, { ahora: reloj, esperaMaxima: 5 })
    expect(await huella()).toBeUndefined()
    soltar([SYS])
    await vaciar()
    expect(await huella()).toBe(ESPERADA)
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
  })

  describe('con un refresco colgado (Codex r5)', () => {
    const pendientes: Array<(v: unknown) => void> = []
    const baseQueSeCuelga = () => {
      let colgar = false
      const db = {
        $queryRaw: jest.fn(() => (colgar ? new Promise(r => pendientes.push(r)) : Promise.resolve([SYS]))),
      } as any
      return { db, colgar: () => (colgar = true) }
    }
    beforeEach(() => {
      pendientes.length = 0
    })

    it('🔴 con una huella guardada, cada chequeo contesta al instante y hay un solo refresco en vuelo', async () => {
      const { db, colgar } = baseQueSeCuelga()
      // Sin el tope de 1 s: si algún chequeo esperara la consulta colgada, esta prueba no terminaría.
      const huella = crearHuellaDeLaBase(db, { ahora: reloj, esperaMaxima: 10 * 60_000 })
      expect(await huella()).toBe(ESPERADA)
      colgar()
      t += VIGENCIA_DE_LA_HUELLA_MS
      for (let i = 0; i < 5; i++) {
        expect(await huella()).toBe(ESPERADA)
        t += 1_000
      }
      expect(db.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('🔴 una consulta colgada más de un minuto se abandona: arranca otra, su resultado manda, y la vieja que llega tarde no pisa', async () => {
      const { db, colgar } = baseQueSeCuelga()
      const huella = crearHuellaDeLaBase(db, { ahora: reloj, esperaMaxima: 10 * 60_000 })
      expect(await huella()).toBe(ESPERADA)
      colgar()
      t += VIGENCIA_DE_LA_HUELLA_MS
      expect(await huella()).toBe(ESPERADA) // arranca la 1.ª (se cuelga)
      t += VIGENCIA_DE_LA_HUELLA_MS
      expect(await huella()).toBe(ESPERADA) // la 1.ª ya lleva un minuto: arranca la 2.ª
      expect(db.$queryRaw).toHaveBeenCalledTimes(3)
      const [primera, segunda] = pendientes
      primera([otraFila(2)]) // la abandonada llega tarde, con la 2.ª todavía en vuelo
      await vaciar()
      expect(await huella()).toBe(ESPERADA)
      expect(db.$queryRaw).toHaveBeenCalledTimes(3) // la 2.ª sigue siendo la consulta en vuelo
      segunda([otraFila(3)])
      await vaciar()
      expect(await huella()).toBe(otra(3))
      t += VIGENCIA_DE_LA_HUELLA_MS - 1
      expect(await huella()).toBe(otra(3))
      expect(db.$queryRaw).toHaveBeenCalledTimes(3)
    })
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
  const consultasDeHuella = () =>
    prismaMock.$queryRaw.mock.calls.filter((c: unknown[]) => String((c[0] as string[])?.join?.('?')).includes('pg_control_system')).length
  // El manejador de la ruta, llamado directo: dos peticiones que entran en el MISMO instante, antes de cualquier `await`.
  const pedirSalud = () => {
    const capa = (app as any)._router.stack.find((l: any) => l.route?.path === '/health')
    return new Promise<any>(resolve => {
      const res: any = { status: () => res, json: (cuerpo: unknown) => resolve(cuerpo) }
      capa.route.stack[0].handle({}, res, () => undefined)
    })
  }

  it('🔴 en frío, dos chequeos a la vez hacen UNA sola consulta; si falla, no traen `bd`, avisan y siguen contestando ok', async () => {
    ahora.mockReturnValue(T0)
    const [uno, dos] = await Promise.all([pedirSalud(), pedirSalud()])
    expect(consultasDeHuella()).toBe(1)
    for (const cuerpo of [uno, dos]) expect(cuerpo).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1 })
    expect(MARCA_DE_SALUD).toEqual({ listasExactas: 1 })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('huella de la base'), expect.anything())
  })

  it('al minuto la vuelve a calcular y trae `bd` junto a la marca (aditivo)', async () => {
    ahora.mockReturnValue(T0 + VIGENCIA_DE_LA_HUELLA_MS)
    prismaMock.$queryRaw.mockImplementationOnce(async () => [SYS])
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1, bd: ESPERADA })
  })

  it('si al siguiente minuto falla, sigue trayendo la última buena', async () => {
    ahora.mockReturnValue(T0 + 2 * VIGENCIA_DE_LA_HUELLA_MS)
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body.bd).toBe(ESPERADA)
  })
})
