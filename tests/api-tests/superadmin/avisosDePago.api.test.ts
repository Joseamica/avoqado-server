/*
  Planes libres C5 y C6: la capa HTTP de «Avisos de pago» («Confirmar», «No llegó» y «Devolver») en /api/v1/superadmin/planes-libres.

  Arranca el Express real (token → SUPERADMIN del router padre → controlador) con el servicio simulado (sus reglas tienen su suite
  unit y su prueba contra Postgres): aquí se mide que las rutas estén montadas y guardadas, que `buscar` no se tome por un id, que los
  cuerpos estrictos se rechacen ANTES del servicio y que llegue el actor del token.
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
const mockListar = jest.fn()
const mockDetalle = jest.fn()
const mockElegir = jest.fn()
const mockLigar = jest.fn()
const mockBuscar = jest.fn()
const mockPedidos = jest.fn()
const mockConfirmar = jest.fn()
const mockNoLlego = jest.fn()
const mockDevolver = jest.fn()
jest.mock('../../../src/services/planesLibres/pagoManual/avisosDePago.service', () => ({
  ESTADOS_DEL_INTENTO: ['INSTRUIDO', 'AVISADO', 'CONFIRMADO', 'NO_LLEGO', 'EN_DEVOLUCION', 'DEVUELTO', 'LIGADO'],
  listarAvisos: (...a: unknown[]) => mockListar(...a),
  detalleDelAviso: (...a: unknown[]) => mockDetalle(...a),
  elegirOferta: (...a: unknown[]) => mockElegir(...a),
  ligarAviso: (...a: unknown[]) => mockLigar(...a),
  buscarIntento: (...a: unknown[]) => mockBuscar(...a),
  buscarPedidosDeTerminal: (...a: unknown[]) => mockPedidos(...a),
}))

jest.mock('../../../src/services/planesLibres/pagoManual/confirmar.service', () => ({
  confirmarIntento: (...a: unknown[]) => mockConfirmar(...a),
  marcarNoLlego: (...a: unknown[]) => mockNoLlego(...a),
  devolverAviso: (...a: unknown[]) => mockDevolver(...a),
}))

import jwt from 'jsonwebtoken'
import { ConflictError } from '@/errors/AppError'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue, SESION_DE_PRUEBA, simularSuperadminReal } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const BASE = '/api/v1/superadmin/planes-libres'
const VENUE = 'clvenuesoporte00000000001'
const AVISO = 'cintento00000000000000001'
const DESTINO = 'cintento00000000000000002'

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

const ELEGIR = { revision: 1, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }
const LIGAR = { intentoId: DESTINO, revisiones: { aviso: 1, intento: 2 } }
const CONFIRMAR = {
  revision: 1,
  deposito: { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 49900 },
  mismoAbono: ['ccomprobante0000000000001'],
}
const NO_LLEGO = { revision: 1 }
const DEVOLVER = { ...CONFIRMAR, motivo: 'Paga su plan con tarjeta' }
const rutas = [
  { nombre: 'lista', metodo: 'get' as const, url: `${BASE}/avisos-de-pago` },
  { nombre: 'buscar folio', metodo: 'get' as const, url: `${BASE}/avisos-de-pago/buscar?venueId=${VENUE}&folio=AVQ-1` },
  { nombre: 'detalle', metodo: 'get' as const, url: `${BASE}/avisos-de-pago/${AVISO}` },
  { nombre: 'elegir', metodo: 'post' as const, url: `${BASE}/avisos-de-pago/${AVISO}/elegir`, cuerpo: ELEGIR },
  { nombre: 'ligar', metodo: 'post' as const, url: `${BASE}/avisos-de-pago/${AVISO}/ligar`, cuerpo: LIGAR },
  { nombre: 'confirmar', metodo: 'post' as const, url: `${BASE}/avisos-de-pago/${AVISO}/confirmar`, cuerpo: CONFIRMAR },
  { nombre: 'pedidos de terminal', metodo: 'get' as const, url: `${BASE}/pedidos-de-terminal?montoCents=348000&fecha=2026-03-15` },
  { nombre: 'no llegó', metodo: 'post' as const, url: `${BASE}/avisos-de-pago/${AVISO}/no-llego`, cuerpo: NO_LLEGO },
  { nombre: 'devolver', metodo: 'post' as const, url: `${BASE}/avisos-de-pago/${AVISO}/devolver`, cuerpo: DEVOLVER },
]
const servicios = () => [mockListar, mockDetalle, mockElegir, mockLigar, mockBuscar, mockPedidos, mockConfirmar, mockNoLlego, mockDevolver]

beforeEach(() => {
  jest.clearAllMocks()
  for (const m of servicios()) m.mockResolvedValue({ ok: true })
})

describe('«Avisos de pago» — montaje y guardia', () => {
  it.each(rutas)('$nombre: 401 sin token', async r => {
    expect((await api()[r.metodo](r.url).send(r.cuerpo)).status).toBe(401)
  })

  it.each(['OWNER', 'ADMIN', 'MANAGER'])('🔴 403 para %s en las nueve rutas: son del founder', async role => {
    for (const r of rutas) expect((await api()[r.metodo](r.url).set(como(role)).send(r.cuerpo)).status).toBe(403)
    for (const m of servicios()) expect(m).not.toHaveBeenCalled()
  })
})

describe('con SUPERADMIN', () => {
  it('la lista pasa estado, cursor y límite (el tope lo pone el servicio)', async () => {
    const res = await api().get(`${BASE}/avisos-de-pago?estado=LIGADO&cursor=abc&limite=500`).set(como())
    expect(res.status).toBe(200)
    expect(mockListar).toHaveBeenCalledWith({ estado: 'LIGADO', cursor: 'abc', limite: 500 })
  })

  it('«buscar» no se toma por un id: va a la búsqueda por folio, no al detalle', async () => {
    const res = await api().get(rutas[1].url).set(como())
    expect(res.status).toBe(200)
    expect(mockBuscar).toHaveBeenCalledWith(VENUE, 'AVQ-1')
    expect(mockDetalle).not.toHaveBeenCalled()
  })

  it('el detalle, elegir y ligar llegan con su id y el actor del token', async () => {
    expect((await api().get(rutas[2].url).set(como())).status).toBe(200)
    expect(mockDetalle).toHaveBeenCalledWith(AVISO)
    expect((await api().post(rutas[3].url).set(como()).send(ELEGIR)).status).toBe(200)
    expect(mockElegir).toHaveBeenCalledWith(AVISO, 'user_test', ELEGIR)
    expect((await api().post(rutas[4].url).set(como()).send(LIGAR)).status).toBe(200)
    expect(mockLigar).toHaveBeenCalledWith(AVISO, DESTINO, 'user_test', { aviso: 1, intento: 2 })
  })

  it('los pedidos de terminal reciben el monto como número', async () => {
    expect((await api().get(rutas[6].url).set(como())).status).toBe(200)
    expect(mockPedidos).toHaveBeenCalledWith({ montoCents: 348000, fecha: '2026-03-15' })
  })

  it('confirmar llega con su id, el actor del token y el cuerpo tal cual (el SPEI lo revisa C2)', async () => {
    const conDiferencia = { ...CONFIRMAR, aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 50000, motivo: 'Pagó de más' } }
    const conBanco = { ...conDiferencia, importeDelBanco: { recibidoCents: 50000 } }
    for (const cuerpo of [CONFIRMAR, conDiferencia, conBanco]) {
      mockConfirmar.mockClear()
      expect((await api().post(rutas[5].url).set(como()).send(cuerpo)).status).toBe(200)
      expect(mockConfirmar).toHaveBeenCalledWith(AVISO, 'user_test', cuerpo)
    }
  })

  it('el 409 de confirmar (Stripe cobra un plan) sale con su código y el texto del founder', async () => {
    const texto = 'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.'
    mockConfirmar.mockRejectedValueOnce(new ConflictError(texto, 'PLAN_CLASICO_CON_TARJETA'))
    const res = await api().post(rutas[5].url).set(como()).send(CONFIRMAR)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'PLAN_CLASICO_CON_TARJETA', message: texto })
  })

  it('«No llegó» y «Devolver» llegan con su id, el actor del token y el cuerpo tal cual', async () => {
    expect((await api().post(rutas[7].url).set(como()).send(NO_LLEGO)).status).toBe(200)
    expect(mockNoLlego).toHaveBeenCalledWith(AVISO, 'user_test', NO_LLEGO)
    expect((await api().post(rutas[8].url).set(como()).send(DEVOLVER)).status).toBe(200)
    expect(mockDevolver).toHaveBeenCalledWith(AVISO, 'user_test', DEVOLVER)
    const conBanco = { ...DEVOLVER, importeDelBanco: { recibidoCents: 50000 } }
    expect((await api().post(rutas[8].url).set(como()).send(conBanco)).status).toBe(200)
    expect(mockDevolver).toHaveBeenLastCalledWith(AVISO, 'user_test', conBanco)
  })

  it('el 409 de «No llegó» con un abono sin aplicar sale con su código y el texto que lo nombra', async () => {
    const texto = 'Ya registraste un depósito de este negocio sin aplicar (14-dic, $499.00, clave ABC123): confírmalo o devuélvelo'
    mockNoLlego.mockRejectedValueOnce(new ConflictError(texto, 'AVISO_CON_DEPOSITO'))
    const res = await api().post(rutas[7].url).set(como()).send(NO_LLEGO)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'AVISO_CON_DEPOSITO', message: texto })
  })

  it('el 409 del servicio sale con su código y su texto', async () => {
    mockLigar.mockRejectedValueOnce(new ConflictError('Llegó un comprobante nuevo: revísalo', 'AVISO_CAMBIO'))
    const res = await api().post(rutas[4].url).set(como()).send(LIGAR)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'AVISO_CAMBIO', message: 'Llegó un comprobante nuevo: revísalo' })
  })
})

describe('entradas inválidas: 400 PLANES_LIBRES_INVALIDO antes del servicio', () => {
  const casos: Array<[string, 'get' | 'post', string, Record<string, unknown> | undefined]> = [
    ['lista con un estado que no existe', 'get', `${BASE}/avisos-de-pago?estado=PAGADO`, undefined],
    ['lista con límite 0', 'get', `${BASE}/avisos-de-pago?limite=0`, undefined],
    ['buscar sin folio', 'get', `${BASE}/avisos-de-pago/buscar?venueId=${VENUE}`, undefined],
    ['elegir sin revisión', 'post', rutas[3].url, { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }],
    ['elegir con motivo CAMBIO', 'post', rutas[3].url, { ...ELEGIR, motivo: 'CAMBIO' }],
    ['elegir con una opción que no existe', 'post', rutas[3].url, { ...ELEGIR, opcion: 'SEMANA' }],
    ['elegir con un campo de más', 'post', rutas[3].url, { ...ELEGIR, importeCents: 1 }],
    ['ligar sin revisiones', 'post', rutas[4].url, { intentoId: DESTINO }],
    ['ligar con un campo de más en revisiones', 'post', rutas[4].url, { ...LIGAR, revisiones: { aviso: 1, intento: 2, x: 1 } }],
    ['confirmar sin revisión', 'post', rutas[5].url, { deposito: CONFIRMAR.deposito, mismoAbono: CONFIRMAR.mismoAbono }],
    ['confirmar sin depósito', 'post', rutas[5].url, { revision: 1, mismoAbono: CONFIRMAR.mismoAbono }],
    ['confirmar con el depósito como texto', 'post', rutas[5].url, { ...CONFIRMAR, deposito: 'ABC123' }],
    ['confirmar sin «mismo abono»', 'post', rutas[5].url, { revision: 1, deposito: CONFIRMAR.deposito }],
    ['confirmar con 51 comprobantes', 'post', rutas[5].url, { ...CONFIRMAR, mismoAbono: Array(51).fill(AVISO) }],
    ['confirmar con un campo de más', 'post', rutas[5].url, { ...CONFIRMAR, staffId: 'otro' }],
    [
      'confirmar con la diferencia en pesos con decimales',
      'post',
      rutas[5].url,
      { ...CONFIRMAR, aceptarDiferencia: { cotizadoCents: 499.5, recibidoCents: 500, motivo: 'x' } },
    ],
    [
      'confirmar con un campo de más en la diferencia',
      'post',
      rutas[5].url,
      { ...CONFIRMAR, aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 50000, motivo: 'x', ok: true } },
    ],
    [
      'confirmar con el importe del banco en pesos con decimales',
      'post',
      rutas[5].url,
      { ...CONFIRMAR, importeDelBanco: { recibidoCents: 499.5 } },
    ],
    [
      'confirmar con un campo de más en el importe del banco',
      'post',
      rutas[5].url,
      { ...CONFIRMAR, importeDelBanco: { recibidoCents: 1, ok: true } },
    ],
    ['devolver con el importe del banco en cero', 'post', rutas[8].url, { ...DEVOLVER, importeDelBanco: { recibidoCents: 0 } }],
    ['no llegó sin revisión', 'post', rutas[7].url, {}],
    ['no llegó con un campo de más', 'post', rutas[7].url, { ...NO_LLEGO, staffId: 'otro' }],
    ['devolver sin motivo', 'post', rutas[8].url, CONFIRMAR],
    ['devolver con el motivo vacío', 'post', rutas[8].url, { ...DEVOLVER, motivo: '' }],
    ['devolver sin depósito', 'post', rutas[8].url, { revision: 1, mismoAbono: CONFIRMAR.mismoAbono, motivo: 'x' }],
    ['devolver sin «mismo abono»', 'post', rutas[8].url, { revision: 1, deposito: CONFIRMAR.deposito, motivo: 'x' }],
    ['devolver con 51 comprobantes', 'post', rutas[8].url, { ...DEVOLVER, mismoAbono: Array(51).fill(AVISO) }],
    [
      'devolver con una diferencia aceptada (no aplica)',
      'post',
      rutas[8].url,
      { ...DEVOLVER, aceptarDiferencia: { cotizadoCents: 1, recibidoCents: 2, motivo: 'x' } },
    ],
    ['pedidos con monto 0', 'get', `${BASE}/pedidos-de-terminal?montoCents=0&fecha=2026-03-15`, undefined],
    ['pedidos con fecha mal escrita', 'get', `${BASE}/pedidos-de-terminal?montoCents=100&fecha=15-03-2026`, undefined],
  ]

  it.each(casos)('%s', async (_n, metodo, url, cuerpo) => {
    const res = await api()[metodo](url).set(como()).send(cuerpo)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'PLANES_LIBRES_INVALIDO', details: { issues: expect.any(Array) } })
    for (const m of servicios()) expect(m).not.toHaveBeenCalled()
  })
})
