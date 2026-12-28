/**
 * hz:3d4be3d8:D3 · la firma de un descuento que se pone solo en la caja. La caja la guarda en el renglón y la regresa al subir la venta, quizá
 * semanas después: prueba qué % y con qué nombre le entregó el SERVIDOR, y nada más.
 */
import jwt from 'jsonwebtoken'
import { ZodError } from 'zod'

import { generateAccessToken, verifyAccessToken } from '@/jwt.service'
import { firmarAutorTpv, firmarChecador, firmarReglaDeCaja, leerFirmaDeReglaDeCaja, ReglaDeCaja, StaffRole, verifyToken } from '@/security'
import { esTokenDeLaApi } from '@/utils/tokenDeLaApi'

const VIGENTE = process.env.ACCESS_TOKEN_SECRET!
const DE_ANTES = 'llave-de-antes-del-cambio-0123456789'
const EMITIDA = new Date('2026-12-28T18:00:00.750Z')

const REGLA: ReglaDeCaja = {
  id: 'desc-1',
  name: 'Tardes de café · 2.ª opción',
  value: 12.35,
  validFrom: '2026-12-01T06:00:00.000Z',
  validUntil: '2027-01-31T06:00:00.000Z',
  daysOfWeek: [1, 5],
  timeFrom: '17:00',
  timeUntil: '02:00',
}
const SIN_LIMITES: ReglaDeCaja = { ...REGLA, validFrom: null, validUntil: null, daysOfWeek: [], timeFrom: null, timeUntil: null }

const cuerpo = (firma: string) => jwt.decode(firma) as jwt.JwtPayload
/** La misma firma con otro cuerpo, hecha con una llave NUESTRA: lo que queda por revisar es lo que dice. */
const conOtroCuerpo = (cambio: object, llave = VIGENTE) =>
  jwt.sign({ ...cuerpo(firmarReglaDeCaja('venue-1', REGLA, EMITIDA)), ...cambio }, llave, { algorithm: 'HS256' })

afterEach(() => delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR)

describe('ida y vuelta', () => {
  it.each([
    ['con días, horas y vigencia', REGLA],
    ['sin ninguna condición', SIN_LIMITES],
  ])('conserva los 8 campos · %s', (_n, regla) => {
    expect(leerFirmaDeReglaDeCaja(firmarReglaDeCaja('venue-1', regla, EMITIDA), 'venue-1')).toEqual({
      ...regla,
      emitidaEn: new Date('2026-12-28T18:00:00.000Z'), // en segundos y hacia abajo: nunca después de la lectura
    })
  })

  it('sólo lleva la regla y el negocio: lo que venga de más (productos, prioridad) no pesa en cada renglón', () => {
    const conDeMas = { ...REGLA, priority: 3, scope: 'ITEM', productIds: ['p1', 'p2'] }
    expect(Object.keys(cuerpo(firmarReglaDeCaja('venue-1', conDeMas, EMITIDA))).sort()).toEqual(
      [...Object.keys(REGLA), 'aud', 'iat', 'iss', 'type', 'venueId'].sort(),
    )
  })

  it('no vence: la caja puede subir la venta mucho después', () => {
    const hace400Dias = new Date(Date.now() - 400 * 24 * 60 * 60_000)
    expect(leerFirmaDeReglaDeCaja(firmarReglaDeCaja('venue-1', REGLA, hace400Dias), 'venue-1')).toMatchObject({
      id: 'desc-1',
      value: 12.35,
    })
  })

  it('con la llave anterior se sigue leyendo; sin ella, o con otra, no', () => {
    const deAntes = conOtroCuerpo({}, DE_ANTES)
    expect(leerFirmaDeReglaDeCaja(deAntes, 'venue-1')).toBeNull()
    process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
    expect(leerFirmaDeReglaDeCaja(deAntes, 'venue-1')).toMatchObject({ id: 'desc-1' })
    expect(leerFirmaDeReglaDeCaja(conOtroCuerpo({}, 'una-llave-que-no-es-nuestra-0123'), 'venue-1')).toBeNull()
  })
})

describe('lo que no es una regla nuestra de ESTE negocio ⇒ null, nunca un error', () => {
  it('la de otro negocio', () => {
    expect(leerFirmaDeReglaDeCaja(firmarReglaDeCaja('venue-2', REGLA, EMITIDA), 'venue-1')).toBeNull()
  })

  it('un carácter cambiado, en cualquiera de sus tres partes', () => {
    const firma = firmarReglaDeCaja('venue-1', REGLA, EMITIDA)
    const partes = firma.split('.')
    for (let i = 0; i < 3; i++) {
      const otra = partes.map((p, j) => (i === j ? p.slice(0, 5) + (p[5] === 'A' ? 'B' : 'A') + p.slice(6) : p)).join('.')
      expect(otra).not.toBe(firma)
      expect(leerFirmaDeReglaDeCaja(otra, 'venue-1')).toBeNull()
    }
  })

  it('sin firmar (alg none)', () => {
    const { iat, ...resto } = cuerpo(firmarReglaDeCaja('venue-1', REGLA, EMITIDA))
    expect(leerFirmaDeReglaDeCaja(jwt.sign({ ...resto, iat }, '', { algorithm: 'none' }), 'venue-1')).toBeNull()
  })

  it.each([undefined, null, '', 'x', 'a.b.c', 7, {}, ['x']])('%j', firma => {
    expect(leerFirmaDeReglaDeCaja(firma, 'venue-1')).toBeNull()
  })

  it.each([
    ['un pase de acceso', () => generateAccessToken('s1', 'o1', 'venue-1', StaffRole.OWNER)],
    ['la firma del reloj checador', () => firmarChecador({ staffId: 's1', venueId: 'venue-1', deviceUid: 'caja-1' })],
    ['la firma de autor de la terminal', () => firmarAutorTpv({ staffId: 's1', venueId: 'venue-1', terminalSerialNumber: 'T-1' })],
    ['una regla con el `type` de otra cosa', () => conOtroCuerpo({ type: 'checador-pos' })],
    ['una regla con la audiencia de otra cosa', () => conOtroCuerpo({ aud: 'avoqado-clients' })],
    ['una regla de otro emisor', () => conOtroCuerpo({ iss: 'otro' })],
  ])('%s', (_n, firma) => {
    expect(leerFirmaDeReglaDeCaja(firma(), 'venue-1')).toBeNull()
  })

  it.each([
    { id: '' },
    { id: 7 },
    { name: '' },
    { name: null },
    { value: 0 },
    { value: -5 },
    { value: 100 },
    { value: '20' },
    { value: null },
    { validFrom: 'mañana' },
    { validUntil: 1798700000 },
    { daysOfWeek: null },
    { daysOfWeek: [7] },
    { daysOfWeek: [1.5] },
    { daysOfWeek: ['1'] },
    { timeFrom: '5 pm' },
    { timeUntil: 1700 },
    { iat: 1e15 },
  ])('firmada por nosotros pero con un campo raro: %j', cambio => {
    expect(leerFirmaDeReglaDeCaja(conOtroCuerpo(cambio), 'venue-1')).toBeNull()
  })

  it('le falta un campo', () => {
    for (const campo of Object.keys(REGLA)) expect(leerFirmaDeReglaDeCaja(conOtroCuerpo({ [campo]: undefined }), 'venue-1')).toBeNull()
  })
})

it('🔴 no abre sesión: ninguna puerta la toma como pase de acceso', () => {
  const firma = firmarReglaDeCaja('venue-1', REGLA, EMITIDA)
  expect(esTokenDeLaApi(jwt.decode(firma))).toBe(false)
  expect(verifyToken(firma)).toBeNull()
  expect(() => verifyAccessToken(firma)).toThrow()
})

it('no firma una regla que después no se podría leer', () => {
  expect(() => firmarReglaDeCaja('venue-1', { ...REGLA, value: 100 }, EMITIDA)).toThrow(ZodError)
})
