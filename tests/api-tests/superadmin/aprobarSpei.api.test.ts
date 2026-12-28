/*
  Planes libres C2/C7: la capa HTTP de «Aprobar pedido SPEI con depósito» (`POST /api/v1/superadmin/tpv-orders/:id/aprobar-spei`).

  Arranca el Express real (token → SUPERADMIN del router padre → controlador) con el servicio simulado (sus reglas tienen su suite
  unit y su prueba contra Postgres): aquí se mide que la ruta pida sesión de SUPERADMIN, que el cuerpo malo se rechace ANTES del
  servicio y que el servicio reciba el pedido, el actor del token y el depósito normalizado.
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
const mockAprobar = jest.fn()
const mockQuien = jest.fn()
jest.mock('../../../src/services/dashboard/terminalOrder/terminalOrder.service', () => ({
  ...jest.requireActual('../../../src/services/dashboard/terminalOrder/terminalOrder.service'),
  aprobarSpeiConDeposito: (...a: unknown[]) => mockAprobar(...a),
  quienAprueba: (...a: unknown[]) => mockQuien(...a),
}))

import jwt from 'jsonwebtoken'
import { ConflictError } from '@/errors/AppError'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue, SESION_DE_PRUEBA, simularSuperadminReal } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const VENUE = 'clvenuesoporte00000000001'
const URL = '/api/v1/superadmin/tpv-orders/ord-spei-1/aprobar-spei'
const CUERPO = {
  bancoEmisor: '40012',
  fechaOperacion: '2026-12-14',
  clave: 'ABC123',
  montoCents: 49900,
  comprobanteSubidoEn: '2026-12-14T15:30:00.000Z',
}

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

beforeEach(() => {
  jest.clearAllMocks()
  mockQuien.mockResolvedValue({ id: 'user_test', email: 'founder@avoqado.test' })
  mockAprobar.mockResolvedValue({ pedido: { id: 'ord-spei-1', orderNumber: 'AVO-0001' }, yaEstaba: false })
})

describe('aprobar-spei — montaje y guardia', () => {
  it('401 sin token', async () => {
    expect((await api().post(URL).send(CUERPO)).status).toBe(401)
    expect(mockAprobar).not.toHaveBeenCalled()
  })

  it.each(['OWNER', 'ADMIN', 'MANAGER'])('🔴 403 para %s: es una acción del founder', async role => {
    expect((await api().post(URL).set(como(role)).send(CUERPO)).status).toBe(403)
    expect(mockQuien).not.toHaveBeenCalled()
    expect(mockAprobar).not.toHaveBeenCalled()
  })
})

describe('aprobar-spei — con SUPERADMIN', () => {
  it('el servicio recibe el pedido, el actor del token, la hora del comprobante y el depósito normalizado', async () => {
    const res = await api().post(URL).set(como()).send(CUERPO)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, data: { orderId: 'ord-spei-1', orderNumber: 'AVO-0001', yaEstaba: false } })
    expect(mockQuien).toHaveBeenCalledWith('user_test')
    expect(mockAprobar).toHaveBeenCalledTimes(1)
    const [orderId, staff, datos] = mockAprobar.mock.calls[0]
    expect(orderId).toBe('ord-spei-1')
    expect(staff).toEqual({ id: 'user_test', email: 'founder@avoqado.test' })
    expect(datos.comprobanteSubidoEn).toEqual(new Date('2026-12-14T15:30:00.000Z'))
    expect(datos.deposito).toEqual({
      bancoEmisor: '40012',
      fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
      clave: 'ABC123',
      montoCents: 49900,
    })
  })

  it('una respuesta perdida (yaEstaba) sale 200 con yaEstaba: true', async () => {
    mockAprobar.mockResolvedValueOnce({ pedido: { id: 'ord-spei-1', orderNumber: 'AVO-0001' }, yaEstaba: true })
    const res = await api().post(URL).set(como()).send(CUERPO)
    expect(res.status).toBe(200)
    expect(res.body.data.yaEstaba).toBe(true)
  })

  it('el 409 del servicio sale con su código y su texto', async () => {
    mockAprobar.mockRejectedValueOnce(new ConflictError('Este pedido no es por SPEI', 'PEDIDO_NO_ES_SPEI'))
    const res = await api().post(URL).set(como()).send(CUERPO)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'PEDIDO_NO_ES_SPEI', message: 'Este pedido no es por SPEI' })
  })
})

describe('aprobar-spei — entradas inválidas: 400 antes del servicio', () => {
  const sin = (campo: string) => Object.fromEntries(Object.entries(CUERPO).filter(([k]) => k !== campo))
  const casos: Array<[string, Record<string, unknown>]> = [
    ['cuerpo vacío', {}],
    ['sin la hora del comprobante', sin('comprobanteSubidoEn')],
    ['la hora del comprobante no es ISO', { ...CUERPO, comprobanteSubidoEn: 'ayer' }],
    ['sin la clave de rastreo', sin('clave')],
    ['sin el banco emisor', sin('bancoEmisor')],
    ['la fecha de la operación no es AAAA-MM-DD', { ...CUERPO, fechaOperacion: '14/12/2026' }],
    ['el monto con decimales', { ...CUERPO, montoCents: 499.5 }],
    ['el monto en cero', { ...CUERPO, montoCents: 0 }],
    ['un campo de más', { ...CUERPO, staffId: 'otro' }],
  ]
  it.each(casos)('%s', async (_nombre, cuerpo) => {
    const res = await api().post(URL).set(como()).send(cuerpo)
    expect(res.status).toBe(400)
    expect(mockAprobar).not.toHaveBeenCalled()
  })
})
