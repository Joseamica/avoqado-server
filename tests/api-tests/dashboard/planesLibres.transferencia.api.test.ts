/*
  Planes libres C4/C7: las rutas de la dueña para pagar su plan por transferencia, por el Express real
  (`/api/v1/dashboard/venues/:venueId/plan/transferencia`): token → `checkPermission` real → multer → controlador → servicio.

  Qué fija:
  - sin sesión 401; sin `billing:subscriptions:manage` (o `:read` en la lista) 403; un negocio ajeno nunca recibe datos;
  - el cuerpo malo se rechaza con su texto en español ANTES del servicio;
  - con el interruptor apagado o sin estreno, 409 `PLANES_LIBRES_APAGADO` (aquí corre el servicio de verdad, sin oferta v2);
  - «Ya te pagué» (multipart): el permiso se revisa ANTES de que multer lea el archivo; otro tipo, archivo pesado o campos de más
    son 400 `COMPROBANTE_INVALIDO`; sin archivo llega al servicio para recuperar el aviso (B2-S2); el aviso bueno es 201;
  - `misIntentos` responde `{ intentos, total }`.

  El servicio corre de verdad salvo en los casos que pasan una respuesta (marcados con `mockResolvedValueOnce`); la base es el mock
  de las pruebas (sin oferta v2 vigente ni estreno).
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

const mockInstruir = jest.fn()
const mockAvisar = jest.fn()
const mockIntentos = jest.fn()
jest.mock('../../../src/services/planesLibres/pagoManual/intentos.service', () => {
  const real = jest.requireActual('../../../src/services/planesLibres/pagoManual/intentos.service')
  // Por omisión corre el servicio de verdad; un caso que quiere una respuesta propia usa `mockResolvedValueOnce`.
  mockInstruir.mockImplementation(real.instruirTransferencia)
  mockAvisar.mockImplementation(real.avisarPago)
  mockIntentos.mockImplementation(real.misIntentos)
  return {
    ...real,
    instruirTransferencia: (...a: unknown[]) => mockInstruir(...a),
    avisarPago: (...a: unknown[]) => mockAvisar(...a),
    misIntentos: (...a: unknown[]) => mockIntentos(...a),
  }
})

import { request as httpRequest } from 'http'
import jwt from 'jsonwebtoken'
import { prismaMock } from '@tests/__helpers__/setup'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const VENUE = 'clvenuetransfer00000000001'
const OTRO = 'clvenuetransfer00000000002'
const BASE = `/api/v1/dashboard/venues/${VENUE}/plan/transferencia`

function token(role: string) {
  mirrorTokenRoleOnStaffVenue(role, VENUE)
  return jwt.sign({ sub: 'user_test', orgId: 'org_test', venueId: VENUE, role }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
}
const como = (role = 'OWNER') => ({ Authorization: `Bearer ${token(role)}` })

const INSTRUIR = { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }
const CAMPOS = {
  clientKey: 'clave-del-aviso-0001',
  intentoId: '',
  montoCents: '115884',
  banco: 'Banco de prueba',
  cuentaOrigen: '1234',
  fechaOperacion: '2026-11-30',
}
/** El «Ya te pagué» multipart; `archivo: null` lo manda sin comprobante. */
function aviso(
  headers: Record<string, string>,
  extra: Record<string, string> = {},
  archivo: { buf: Buffer; tipo: string; nombre: string } | null = {
    buf: Buffer.from('%PDF-1.4 comprobante'),
    tipo: 'application/pdf',
    nombre: 'c.pdf',
  },
) {
  let r = api().post(`${BASE}/aviso`).set(headers)
  for (const [k, v] of Object.entries({ ...CAMPOS, ...extra })) r = r.field(k, v)
  return archivo ? r.attach('comprobante', archivo.buf, { filename: archivo.nombre, contentType: archivo.tipo }) : r
}

const rutas = [
  { nombre: 'instruir', metodo: 'post' as const, url: BASE, cuerpo: INSTRUIR },
  { nombre: 'intentos', metodo: 'get' as const, url: `${BASE}/intentos`, cuerpo: undefined },
]

beforeEach(() => {
  jest.clearAllMocks()
  // El mock global de Prisma no trae estos dos modelos: sin estreno del registro y sin intentos, como una base recién migrada.
  prismaMock.estrenoDelRegistroSpei = { findUnique: jest.fn().mockResolvedValue(null) }
  prismaMock.intentoDePago = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) }
  process.env.SPEI_RECIPIENT_BENEFICIARY = 'Avoqado SA'
  process.env.SPEI_RECIPIENT_CLABE = '012180000000000001'
  process.env.SPEI_RECIPIENT_RFC = 'AAA010101AAA'
  process.env.SPEI_RECIPIENT_BANK = 'Banco'
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.venue.findUnique.mockImplementation((({ where }: any) =>
    Promise.resolve({ id: where?.id, organizationId: 'org_test' })) as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
})

describe('transferencia — sesión y permisos', () => {
  it.each(rutas)('$nombre: 401 sin token', async r => {
    expect((await api()[r.metodo](r.url).send(r.cuerpo)).status).toBe(401)
    expect(mockInstruir).not.toHaveBeenCalled()
    expect(mockIntentos).not.toHaveBeenCalled()
  })

  it('«Ya te pagué»: 401 sin token', async () => {
    expect((await aviso({})).status).toBe(401)
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it.each(['WAITER', 'CASHIER', 'VIEWER'])('🔴 403 para %s en las tres rutas: no tiene billing:subscriptions', async role => {
    for (const r of rutas) expect((await api()[r.metodo](r.url).set(como(role)).send(r.cuerpo)).status).toBe(403)
    expect((await aviso(como(role))).status).toBe(403)
    expect(mockInstruir).not.toHaveBeenCalled()
    expect(mockIntentos).not.toHaveBeenCalled()
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('🔴 el permiso se revisa ANTES de leer el archivo: sin permiso contesta 403 sin esperar el resto de los 11 MB', async () => {
    // Se anuncia un archivo de 11 MB y sólo se manda su principio: si algo lo leyera antes que el permiso, no habría respuesta. Mandarlo
    // entero truena en macOS (`write ECONNRESET`): el servidor contesta y cierra mientras el cliente sigue subiendo.
    const inicio = [
      '--limite',
      'Content-Disposition: form-data; name="comprobante"; filename="c.pdf"',
      'Content-Type: application/pdf',
      '',
      '%PDF-1.4',
    ].join('\r\n')
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        api().post(`${BASE}/aviso`).url,
        {
          method: 'POST',
          headers: {
            ...como('WAITER'),
            'Content-Type': 'multipart/form-data; boundary=limite',
            'Content-Length': 11 * 1024 * 1024,
          },
        },
        res => {
          resolve(res.statusCode)
          req.destroy()
        },
      )
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(new Error('Sin respuesta: el servidor está esperando el archivo antes de revisar el permiso')))
      req.write(inicio)
    })
    expect(status).toBe(403)
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('🔴 alguien de otro negocio que llama la URL de este: 403, sin datos ni servicio', async () => {
    // El token es de VENUE (OWNER); la URL es de OTRO, donde no tiene puesto.
    const ajena = `/api/v1/dashboard/venues/${OTRO}/plan/transferencia`
    const h = como('OWNER')
    for (const [metodo, url, cuerpo] of [
      ['post', ajena, INSTRUIR],
      ['get', `${ajena}/intentos`, undefined],
    ] as const) {
      const res = await api()[metodo](url).set(h).send(cuerpo)
      expect([403, 404]).toContain(res.status)
      expect(res.body).not.toHaveProperty('data')
    }
    const res = await api()
      .post(`${ajena}/aviso`)
      .set(h)
      .field('clientKey', 'x')
      .attach('comprobante', Buffer.from('x'), { filename: 'c.pdf', contentType: 'application/pdf' })
    expect([403, 404]).toContain(res.status)
    expect(mockInstruir).not.toHaveBeenCalled()
    expect(mockIntentos).not.toHaveBeenCalled()
    expect(mockAvisar).not.toHaveBeenCalled()
  })
})

describe('transferencia — «Pagar por transferencia» (POST /)', () => {
  it('con el camino nuevo apagado o sin estreno: 409 PLANES_LIBRES_APAGADO (el servicio real, sin oferta v2)', async () => {
    const res = await api().post(BASE).set(como()).send(INSTRUIR)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
    expect(mockInstruir).toHaveBeenCalledWith(VENUE, 'user_test', INSTRUIR)
  })

  it('la respuesta del servicio sale 201 con { success, data }', async () => {
    const data = { intento: { id: 'cintento00000000000000001', folio: 'AVQ-ABCDEF' }, cuenta: { clabe: '0121' }, nota: 'n' }
    mockInstruir.mockResolvedValueOnce(data)
    const res = await api().post(BASE).set(como('ADMIN')).send(INSTRUIR)
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ success: true, data })
  })

  it('B2-S2: sin motivo llega al servicio (el motivo lo decide el SERVIDOR)', async () => {
    const sinMotivo = { planId: INSTRUIR.planId, opcion: INSTRUIR.opcion }
    const res = await api().post(BASE).set(como()).send(sinMotivo)
    expect(res.status).toBe(409)
    expect(mockInstruir).toHaveBeenCalledWith(VENUE, 'user_test', sinMotivo)
  })

  const malos: Array<[string, Record<string, unknown>, string]> = [
    ['un motivo que no existe', { motivo: 'OTRO', planId: 'PRO' }, 'Elige si es un plan nuevo, una renovación o un cambio.'],
    ['sin plan', { motivo: 'NUEVO' }, 'Falta este dato o no tiene el formato esperado.'],
    ['un plan vacío', { motivo: 'NUEVO', planId: '' }, 'Elige un plan.'],
    ['un plan demasiado largo', { motivo: 'NUEVO', planId: 'P'.repeat(25) }, 'Ese plan no existe.'],
    ['una opción que no existe', { ...INSTRUIR, opcion: 'SEMANA' }, 'Elige 1, 3 o 12 meses.'],
    ['un campo de más', { ...INSTRUIR, importeCents: 1 }, 'Trae un campo que no se conoce.'],
    ['501 personas a conservar', { ...INSTRUIR, keepStaffVenueIds: Array(501).fill('a') }, 'Elige a lo más 500 personas.'],
  ]
  it.each(malos)('400 TRANSFERENCIA_INVALIDA antes del servicio: %s', async (_n, cuerpo, texto) => {
    const res = await api().post(BASE).set(como()).send(cuerpo)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'TRANSFERENCIA_INVALIDA' })
    expect(res.body.message).toContain('Revisa lo que mandaste:')
    expect(res.body.message).toContain(texto)
    expect(mockInstruir).not.toHaveBeenCalled()
  })
})

describe('transferencia — «Ya te pagué» (POST /aviso, multipart)', () => {
  it('sin estreno del registro: 409 PLANES_LIBRES_APAGADO (el servicio real)', async () => {
    const res = await aviso(como())
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
    expect(mockAvisar).toHaveBeenCalledTimes(1)
  })

  it('el aviso bueno es 201 y el servicio recibe los números ya como número, el intento nulo y el archivo', async () => {
    const data = { intento: { id: 'cintento00000000000000001' }, conTarjetaViva: false, mensaje: 'Recibimos tu aviso.' }
    mockAvisar.mockResolvedValueOnce(data)
    const res = await aviso(como())
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ success: true, data })
    const [venueId, staffId, i] = mockAvisar.mock.calls[0]
    expect(venueId).toBe(VENUE)
    expect(staffId).toBe('user_test')
    expect(i).toMatchObject({
      clientKey: CAMPOS.clientKey,
      intentoId: null,
      montoCents: 115884,
      banco: CAMPOS.banco,
      fechaOperacion: '2026-11-30',
    })
    expect(i.archivo.mimeType).toBe('application/pdf')
    expect(Buffer.isBuffer(i.archivo.buffer)).toBe(true)
  })

  it('B2-S2: sin comprobante llega al servicio SIN archivo (recupera el aviso de esa llave o contesta COMPROBANTE_REQUERIDO)', async () => {
    const res = await aviso(como(), {}, null)
    expect(mockAvisar).toHaveBeenCalledTimes(1)
    expect(mockAvisar.mock.calls[0][2]).not.toHaveProperty('archivo')
    expect(mockAvisar.mock.calls[0][2]).toMatchObject({ clientKey: CAMPOS.clientKey })
    // Aquí la base no tiene estreno: el servicio de verdad contesta su 409, no un 400 del controlador.
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
  })

  it('un archivo de otro tipo: 400 COMPROBANTE_INVALIDO, no 500', async () => {
    const res = await aviso(como(), {}, { buf: Buffer.from('MZ'), tipo: 'application/x-msdownload', nombre: 'c.exe' })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'COMPROBANTE_INVALIDO', message: 'Sube un solo comprobante en PDF, PNG, JPG o WEBP.' })
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('un archivo de más de 10 MB: 400 «pesa más de 10 MB»', async () => {
    const res = await aviso(como(), {}, { buf: Buffer.alloc(10 * 1024 * 1024 + 2), tipo: 'application/pdf', nombre: 'c.pdf' })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'COMPROBANTE_INVALIDO', message: 'El comprobante pesa más de 10 MB.' })
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('campos de texto de más o demasiado largos: 400 COMPROBANTE_INVALIDO', async () => {
    const demasiados = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}`, 'y']))
    for (const extra of [demasiados, { banco: 'x'.repeat(5000) }]) {
      const res = await aviso(como(), extra)
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ code: 'COMPROBANTE_INVALIDO', message: 'El aviso trae datos de más o demasiado largos.' })
    }
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('dos archivos: 400 COMPROBANTE_INVALIDO', async () => {
    const res = await aviso(como()).attach('comprobante', Buffer.from('%PDF-1.4 otro'), {
      filename: 'd.pdf',
      contentType: 'application/pdf',
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'COMPROBANTE_INVALIDO' })
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  const malos: Array<[string, Record<string, string>, string]> = [
    ['el monto con decimales', { montoCents: '1158.84' }, 'Falta este dato o no tiene el formato esperado.'],
    ['sin banco', { banco: '' }, 'Escribe el banco desde el que transferiste.'],
    ['una fecha que no es AAAA-MM-DD', { fechaOperacion: '30/11/2026' }, 'La fecha de la transferencia va como AAAA-MM-DD.'],
    ['una fecha que no existe', { fechaOperacion: '2026-02-31' }, 'La fecha de la transferencia va como AAAA-MM-DD.'],
  ]
  it.each(malos)('400 TRANSFERENCIA_INVALIDA antes del servicio: %s', async (_n, extra, texto) => {
    const res = await aviso(como(), extra)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'TRANSFERENCIA_INVALIDA' })
    expect(res.body.message).toContain(texto)
    expect(mockAvisar).not.toHaveBeenCalled()
  })
})

describe('transferencia — «Mis pagos» (GET /intentos)', () => {
  it('responde { success, data: { intentos, total } } (el servicio real, sin intentos)', async () => {
    prismaMock.intentoDePago.findMany.mockResolvedValue([])
    prismaMock.intentoDePago.count.mockResolvedValue(0)
    const res = await api().get(`${BASE}/intentos`).set(como('ADMIN'))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, data: { intentos: [], total: 0 } })
    expect(mockIntentos).toHaveBeenCalledWith(VENUE)
  })

  it('un intento AVISADO muestra siempre el texto sin tarjeta', async () => {
    prismaMock.intentoDePago.findMany.mockResolvedValue([
      {
        id: 'cintento00000000000000001',
        folio: 'AVQ-ABCDEF',
        motivo: 'NUEVO',
        estado: 'AVISADO',
        cotizacion: { planName: 'Pro' },
        importeCents: 115884,
        createdAt: new Date('2026-11-30T12:00:00Z'),
      },
    ] as never)
    prismaMock.intentoDePago.count.mockResolvedValue(1)
    const res = await api().get(`${BASE}/intentos`).set(como())
    expect(res.status).toBe(200)
    expect(res.body.data.total).toBe(1)
    expect(res.body.data.intentos).toHaveLength(1)
    expect(res.body.data.intentos[0]).toMatchObject({
      folio: 'AVQ-ABCDEF',
      estado: 'AVISADO',
      mensaje: 'Recibimos tu aviso. Te escribimos en cuanto lo confirmemos',
    })
  })
})
