/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3; Codex f3-código r1 #1 y r2 #1): `/health` trae una marca fija que sólo tiene el
 * SERVIDOR que ya sabe de listas exactas (3a), y la huella corta de SU base (`bd`). El script de la migración exige las dos antes
 * de tomar la foto o aplicar: así sabe que el servidor en vivo es 3a y habla con la MISMA base que el script.
 */
import { createHash } from 'node:crypto'
import request from 'supertest'
import app from '../../src/app'
import { MARCA_DE_SALUD } from '../../src/lib/permisosDelRol'
import { calcularHuellaDeLaBase, iniciarHuellaDeLaBase } from '../../src/lib/huellaDeLaBase'

const base = (filas: unknown) => ({ $queryRaw: jest.fn(async () => filas) }) as any
const ESPERADA = createHash('sha256').update('sys:7300000000000000001/av-db').digest('hex').slice(0, 12)

describe('huella de la base', () => {
  it('son los primeros 12 hex del sha256 de system_identifier y current_database()', async () => {
    expect(await calcularHuellaDeLaBase(base([{ id: '7300000000000000001', bd: 'av-db' }]))).toBe(ESPERADA)
  })

  it('si system_identifier no se puede leer (permiso), usa el oid de la base, con otro prefijo para que nunca coincidan', async () => {
    const db = {
      $queryRaw: jest
        .fn()
        .mockRejectedValueOnce(new Error('permission denied for function pg_control_system'))
        .mockResolvedValueOnce([{ id: '16384', bd: 'av-db' }]),
    } as any
    const esperada = createHash('sha256').update('oid:16384/av-db').digest('hex').slice(0, 12)
    expect(await calcularHuellaDeLaBase(db)).toBe(esperada)
    expect(db.$queryRaw).toHaveBeenCalledTimes(2)
    expect(esperada).not.toBe(createHash('sha256').update('sys:16384/av-db').digest('hex').slice(0, 12))
  })

  it('si fallan los dos caminos, lanza', async () => {
    const db = { $queryRaw: jest.fn(async () => Promise.reject(new Error('sin conexión'))) } as any
    await expect(calcularHuellaDeLaBase(db)).rejects.toThrow()
  })

  it('sin fila, lanza (quien la usa decide)', async () => {
    await expect(calcularHuellaDeLaBase(base([]))).rejects.toThrow()
  })
})

describe('GET /health', () => {
  it('si la consulta del arranque falla, no trae `bd`, no lanza y sigue contestando ok con la marca', async () => {
    const avisar = jest.fn()
    await expect(
      iniciarHuellaDeLaBase({ $queryRaw: jest.fn(async () => Promise.reject(new Error('sin permiso'))) } as any, avisar),
    ).resolves.toBeUndefined()
    expect(avisar).toHaveBeenCalled()
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1 })
    expect(MARCA_DE_SALUD).toEqual({ listasExactas: 1 })
  })

  it('con la huella calculada al arrancar, trae `bd` junto a la marca (aditivo)', async () => {
    await iniciarHuellaDeLaBase(base([{ id: '7300000000000000001', bd: 'av-db' }]))
    const res = await request(app).get('/health')
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1, bd: ESPERADA })
  })
})
