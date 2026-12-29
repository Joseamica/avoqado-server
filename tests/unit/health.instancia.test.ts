/** Quién contesta en la dirección pública: lo pregunta el SERVIDOR viejo al publicar (hz:fefe1a4f:D5). */
import request from 'supertest'
import app from '../../src/app'
import logger from '../../src/config/logger'
import { INSTANCIA } from '../../src/utils/instancia'

it('dice qué proceso es y cuándo arrancó, sin guardar en memoria intermedia y sin llenar el log (una pregunta cada 3 s)', async () => {
  const r = await request(app).get('/health/instancia').expect(200)
  expect(r.body).toEqual({ id: INSTANCIA.id, arranque: INSTANCIA.arranque })
  expect(r.headers['cache-control']).toBe('no-store')
  await new Promise(resolve => setImmediate(resolve))
  const lineas = (logger.log as jest.Mock).mock.calls.concat((logger.info as jest.Mock).mock.calls).map(c => c.join(' '))
  expect(lineas.filter(l => l.includes('/health/instancia'))).toEqual([])
})
