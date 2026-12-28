/*
  Planes libres C2 (revisión final, Menor 3): la subida de la evidencia de una salida (`POST /api/v1/superadmin/depositos/:id/devuelto`).

  Arranca el Express real (token → SUPERADMIN del router padre → multer → controlador) con el servicio simulado: aquí se mide que el
  guardia vaya antes de leer el archivo y que un archivo pesado, de otro tipo o con campos de más salga 400 en español, nunca 500.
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
const mockSalida = jest.fn()
jest.mock('../../../src/services/depositos/depositos.service', () => ({
  ...jest.requireActual('../../../src/services/depositos/depositos.service'),
  registrarSalida: (...a: unknown[]) => mockSalida(...a),
}))

import jwt from 'jsonwebtoken'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue, SESION_DE_PRUEBA, simularSuperadminReal } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const VENUE = 'clvenuesoporte00000000001'
const URL = '/api/v1/superadmin/depositos/dep-1/devuelto'
const SPEI = { bancoEmisor: '40012', fechaOperacion: '2026-12-15', clave: 'SAL123', montoCents: '5000' }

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
const subir = (headers: Record<string, string>, archivo: Buffer, contentType: string, extra: Record<string, string> = {}) => {
  let r = api().post(URL).set(headers)
  for (const [k, v] of Object.entries({ ...SPEI, ...extra })) r = r.field(k, v)
  return r.attach('evidencia', archivo, { filename: 'salida', contentType })
}
const PDF = Buffer.from('%PDF-1.4 salida')

beforeEach(() => {
  jest.clearAllMocks()
  mockSalida.mockResolvedValue({
    salida: { id: 'sal-1', montoCents: 5000, devueltoCents: 5000 },
    deMasCents: 0,
    enRevision: false,
    tomadaPor: null,
    yaEstaba: false,
  })
})

describe('devuelto — guardia antes del archivo', () => {
  it('401 sin sesión, sin llegar al servicio', async () => {
    const r = await subir({}, PDF, 'application/pdf')
    expect(r.status).toBe(401)
    expect(mockSalida).not.toHaveBeenCalled()
  })

  it('🔴 403 para OWNER, sin llegar al servicio', async () => {
    const r = await subir(como('OWNER'), PDF, 'application/pdf')
    expect(r.status).toBe(403)
    expect(mockSalida).not.toHaveBeenCalled()
  })
})

describe('devuelto — la evidencia', () => {
  it('un PDF normal llega al servicio con su tipo', async () => {
    const r = await subir(como(), PDF, 'application/pdf')
    expect(r.status).toBe(201)
    expect(mockSalida).toHaveBeenCalledTimes(1)
    expect(mockSalida.mock.calls[0][2].archivo).toMatchObject({ mimeType: 'application/pdf' })
  })

  it('más de 10 MB: 400 EVIDENCIA_INVALIDA en español, no 500, sin llegar al servicio', async () => {
    const r = await subir(como(), Buffer.alloc(10 * 1024 * 1024 + 2, 1), 'application/pdf')
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'EVIDENCIA_INVALIDA', message: 'La evidencia pesa más de 10 MB.' })
    expect(mockSalida).not.toHaveBeenCalled()
  })

  it('otro tipo de archivo: 400 EVIDENCIA_INVALIDA en español, no 500, sin llegar al servicio', async () => {
    const r = await subir(como(), Buffer.from('MZ ejecutable'), 'application/x-msdownload')
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'EVIDENCIA_INVALIDA', message: 'Sube una sola evidencia en PDF, PNG, JPG o WEBP.' })
    expect(mockSalida).not.toHaveBeenCalled()
  })

  it('con campos de más o demasiado largos: 400 EVIDENCIA_INVALIDA, no 500, sin llegar al servicio', async () => {
    const muchos = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}`, 'y']))
    expect((await subir(como(), PDF, 'application/pdf', muchos)).body).toMatchObject({ code: 'EVIDENCIA_INVALIDA' })
    const largo = await subir(como(), PDF, 'application/pdf', { clave: 'x'.repeat(5000) })
    expect(largo.status).toBe(400)
    expect(largo.body).toMatchObject({ code: 'EVIDENCIA_INVALIDA' })
    expect(mockSalida).not.toHaveBeenCalled()
  })
})
