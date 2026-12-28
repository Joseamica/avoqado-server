/*
  Planes libres, B6 (E9): la capa HTTP de las correcciones a mano en /api/v1/superadmin/planes-libres.

  Arranca el Express real (authenticateTokenMiddleware → authorizeRole([SUPERADMIN]) del router padre → controlador), con JWT real
  y `prismaMock`. El servicio se simula (sus reglas tienen su suite y su prueba contra Postgres): aquí se mide que las tres rutas estén
  montadas y guardadas, que los cuerpos estrictos se rechacen ANTES del servicio, que lleguen las fechas como `Date` y el actor del
  token, y que los errores del servicio salgan con su código.
*/

process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret'
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret'
process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie-secret'
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb?schema=public'

jest.mock('../../../src/config/session', () => {
  const noop = (req: any, _res: any, next: any) => next()
  return { __esModule: true, default: noop }
})
jest.mock('../../../src/config/swagger', () => ({ __esModule: true, setupSwaggerUI: jest.fn() }))
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
const mockDarCortesia = jest.fn()
const mockExtender = jest.fn()
const mockCorregir = jest.fn()
jest.mock('../../../src/services/planesLibres/cortesia.service', () => ({
  darCortesia: (...a: unknown[]) => mockDarCortesia(...a),
  extenderPrueba: (...a: unknown[]) => mockExtender(...a),
  corregirFin: (...a: unknown[]) => mockCorregir(...a),
}))

import jwt from 'jsonwebtoken'
import { ConflictError } from '@/errors/AppError'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue, SESION_DE_PRUEBA, simularSuperadminReal } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const BASE = '/api/v1/superadmin/planes-libres'
const VENUE = 'clvenuesoporte00000000001'
const CONTRATO = 'ccontrato0000000000000001'
const HASTA = '2027-01-04T06:00:00.000Z'

function token(role: string) {
  mirrorTokenRoleOnStaffVenue(role, VENUE)
  simularSuperadminReal(role === 'SUPERADMIN')
  return jwt.sign(
    { sub: 'user_test', orgId: 'org_test', venueId: VENUE, role, sid: SESION_DE_PRUEBA },
    process.env.ACCESS_TOKEN_SECRET as string,
    {
      expiresIn: '15m',
    },
  )
}
const como = (role = 'SUPERADMIN') => ({ Authorization: `Bearer ${token(role)}` })

const CONTRATO_RESPUESTA = { id: CONTRATO, tipo: 'CORTESIA', revision: 0 }

const rutas = [
  { nombre: 'cortesía', metodo: 'post' as const, url: `${BASE}/venues/${VENUE}/cortesia`, cuerpo: { planId: 'PRO', hasta: HASTA } },
  { nombre: 'extender prueba', metodo: 'post' as const, url: `${BASE}/venues/${VENUE}/extender-prueba`, cuerpo: { dias: 10 } },
  {
    nombre: 'corregir fin',
    metodo: 'patch' as const,
    url: `${BASE}/contratos/${CONTRATO}/fin`,
    cuerpo: { hasta: HASTA, revision: 2, motivo: 'Se acordó otra fecha' },
  },
]

beforeEach(() => {
  jest.clearAllMocks()
  for (const m of [mockDarCortesia, mockExtender, mockCorregir]) m.mockResolvedValue(CONTRATO_RESPUESTA)
})

const ningunServicio = () => {
  for (const m of [mockDarCortesia, mockExtender, mockCorregir]) expect(m).not.toHaveBeenCalled()
}

describe('/api/v1/superadmin/planes-libres — montaje y guardia', () => {
  it.each(rutas)('$nombre: 401 sin token', async r => {
    expect((await api()[r.metodo](r.url).send(r.cuerpo)).status).toBe(401)
    ningunServicio()
  })

  it.each(['OWNER', 'ADMIN', 'MANAGER'])('🔴 403 para %s en las tres rutas: son acciones SÓLO de Avoqado', async role => {
    for (const r of rutas) expect((await api()[r.metodo](r.url).set(como(role)).send(r.cuerpo)).status).toBe(403)
    ningunServicio()
  })
})

describe('con SUPERADMIN, lo del cuerpo llega al servicio con el actor del token', () => {
  it('POST cortesía → 201 con el contrato; `hasta` llega como Date', async () => {
    const res = await api().post(rutas[0].url).set(como()).send(rutas[0].cuerpo)
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ success: true, data: CONTRATO_RESPUESTA })
    expect(mockDarCortesia).toHaveBeenCalledWith(VENUE, 'user_test', { planId: 'PRO', hasta: new Date(HASTA) })
  })

  it('POST extender-prueba → 200', async () => {
    const res = await api().post(rutas[1].url).set(como()).send(rutas[1].cuerpo)
    expect(res.status).toBe(200)
    expect(mockExtender).toHaveBeenCalledWith(VENUE, 'user_test', { dias: 10 })
  })

  it('PATCH fin → 200 con hasta, revisión y motivo', async () => {
    const res = await api().patch(rutas[2].url).set(como()).send(rutas[2].cuerpo)
    expect(res.status).toBe(200)
    expect(mockCorregir).toHaveBeenCalledWith(CONTRATO, 'user_test', {
      hasta: new Date(HASTA),
      revision: 2,
      motivo: 'Se acordó otra fecha',
    })
  })

  it('los errores del servicio salen con su código y su texto (409 CONTRATO_CAMBIO, 409 PLANES_LIBRES_APAGADO)', async () => {
    mockCorregir.mockRejectedValueOnce(new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO'))
    const corregir = await api().patch(rutas[2].url).set(como()).send(rutas[2].cuerpo)
    expect(corregir.status).toBe(409)
    expect(corregir.body).toMatchObject({ code: 'CONTRATO_CAMBIO', message: 'El plan cambió mientras tanto. Vuelve a cargarlo.' })

    mockDarCortesia.mockRejectedValueOnce(new ConflictError('apagado', 'PLANES_LIBRES_APAGADO'))
    const cortesia = await api().post(rutas[0].url).set(como()).send(rutas[0].cuerpo)
    expect(cortesia.status).toBe(409)
    expect(cortesia.body).toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
  })
})

describe('cuerpos estrictos: 400 PLANES_LIBRES_INVALIDO antes del servicio', () => {
  const casos: Array<[string, number, Record<string, unknown>]> = [
    ['cortesía sin plan', 0, { hasta: HASTA }],
    ['cortesía con fecha que no es ISO', 0, { planId: 'PRO', hasta: '4-ene' }],
    ['cortesía con un campo de más', 0, { planId: 'PRO', hasta: HASTA, seatCap: 9 }],
    ['extender 0 días', 1, { dias: 0 }],
    ['extender 366 días', 1, { dias: 366 }],
    ['extender días en texto', 1, { dias: '10' }],
    ['corregir sin motivo', 2, { hasta: HASTA, revision: 2 }],
    ['corregir con motivo de 2 letras', 2, { hasta: HASTA, revision: 2, motivo: 'ok' }],
    ['corregir con motivo de 301', 2, { hasta: HASTA, revision: 2, motivo: 'x'.repeat(301) }],
    ['corregir sin revisión', 2, { hasta: HASTA, motivo: 'Se acordó otra fecha' }],
  ]

  it.each(casos)('%s', async (_n, i, cuerpo) => {
    const r = rutas[i]
    const res = await api()[r.metodo](r.url).set(como()).send(cuerpo)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'PLANES_LIBRES_INVALIDO', details: { issues: expect.any(Array) } })
    expect(res.body.message).toMatch(/^Revisa lo que mandaste/)
    ningunServicio()
  })
})
