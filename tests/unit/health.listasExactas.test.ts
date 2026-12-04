/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3; Codex f3-código r1 #1): `/health` trae una marca fija que sólo tiene el
 * SERVIDOR que ya sabe de listas exactas (3a). El script de la migración la exige antes de `--aplicar`.
 */
import request from 'supertest'
import app from '../../src/app'
import { MARCA_DE_SALUD } from '../../src/lib/permisosDelRol'

describe('GET /health', () => {
  it('trae la marca de listas exactas, y sigue diciendo status ok con su hora (aditivo)', async () => {
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String), listasExactas: 1 })
    expect(MARCA_DE_SALUD).toEqual({ listasExactas: 1 })
  })
})
