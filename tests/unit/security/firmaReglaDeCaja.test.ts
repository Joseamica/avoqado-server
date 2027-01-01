/**
 * hz:3d4be3d8:D3 · la firma de un descuento que se pone solo en la caja. La caja la guarda en el renglón y la regresa al subir la venta, quizá
 * semanas después: prueba qué rebaja (% o monto, para todos o para un grupo de clientes, hz:2eb4740a:D14) y con qué nombre le entregó el
 * SERVIDOR, y nada más.
 */
import jwt from 'jsonwebtoken'
import { z, ZodError } from 'zod'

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

/** $10.50 menos por pieza, con las mismas condiciones. */
const MONTO: ReglaDeCaja = {
  id: 'desc-1',
  name: 'Tardes de café · 2.ª opción',
  montoCents: 1050,
  validFrom: '2026-12-01T06:00:00.000Z',
  validUntil: '2027-01-31T06:00:00.000Z',
  daysOfWeek: [1, 5],
  timeFrom: '17:00',
  timeUntil: '02:00',
}

/** hz:2eb4740a:D14 · sólo para los clientes de un grupo: 30 %, o $10 por pieza. */
const CONDICIONES = {
  id: 'desc-1',
  name: 'Clientas frecuentes',
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const GRUPO_PCT: ReglaDeCaja = { ...CONDICIONES, customerGroupId: 'g-1', porcentaje: 30, requiere: ['GRUPO'] }
const GRUPO_MONTO: ReglaDeCaja = { ...CONDICIONES, customerGroupId: 'g-1', montoCents: 1000, requiere: ['GRUPO'] }

const cuerpo = (firma: string) => jwt.decode(firma) as jwt.JwtPayload
/** La misma firma con otro cuerpo, hecha con una llave NUESTRA: lo que queda por revisar es lo que dice. */
const conOtroCuerpo = (cambio: object, llave = VIGENTE, regla: ReglaDeCaja = REGLA) =>
  jwt.sign({ ...cuerpo(firmarReglaDeCaja('venue-1', regla, EMITIDA)), ...cambio }, llave, { algorithm: 'HS256' })
const elMonto = (cambio: object) => conOtroCuerpo(cambio, VIGENTE, MONTO)
const delGrupo = (cambio: object, regla: ReglaDeCaja = GRUPO_PCT) => conOtroCuerpo(cambio, VIGENTE, regla)

afterEach(() => delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR)

describe('ida y vuelta', () => {
  it.each([
    ['con días, horas y vigencia', REGLA],
    ['sin ninguna condición', SIN_LIMITES],
    ['un monto', MONTO],
    ['el monto más chico', { ...MONTO, montoCents: 1 }],
    ['el monto más grande', { ...MONTO, montoCents: 99_999_999 }],
    ['el % de un grupo', GRUPO_PCT],
    ['el monto de un grupo', GRUPO_MONTO],
  ])('conserva todos sus campos · %s', (_n, regla) => {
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

  it('🔴 la de un monto tiene su propio `type` y nunca lleva `value`: quien no lo conoce lo leería como %', () => {
    const { type, montoCents, ...resto } = cuerpo(firmarReglaDeCaja('venue-1', MONTO, EMITIDA))
    expect([type, montoCents]).toEqual(['regla-caja-monto', 1050])
    expect(resto).not.toHaveProperty('value')
  })

  it('🔴 la de un grupo tiene su propio `type`, dice qué condición trae y nunca lleva `value`: nadie la toma por una para todos', () => {
    const deGrupo = { type: 'regla-caja-grupo', customerGroupId: 'g-1', requiere: ['GRUPO'] }
    const pct = cuerpo(firmarReglaDeCaja('venue-1', GRUPO_PCT, EMITIDA))
    const monto = cuerpo(firmarReglaDeCaja('venue-1', GRUPO_MONTO, EMITIDA))
    expect(pct).toMatchObject({ ...deGrupo, porcentaje: 30 })
    expect(monto).toMatchObject({ ...deGrupo, montoCents: 1000 })
    for (const c of [pct, monto]) expect(c).not.toHaveProperty('value')
  })

  // La foto de antes de los montos y de los grupos (hz:2eb4740a:D14). Con la misma llave, los mismos dos textos son el mismo JWT, byte por byte.
  it.each([
    ['un %', REGLA, '"value":12.35,"validFrom"', 'regla-caja'],
    ['un monto', MONTO, '"validFrom"', 'regla-caja-monto'],
  ])('🔴 la de %s para todos no cambió', (_n, regla, rebaja, type) => {
    const [cabeza, contenido] = firmarReglaDeCaja('venue-1', regla, EMITIDA).split('.')
    expect(Buffer.from(cabeza, 'base64url').toString()).toBe('{"alg":"HS256","typ":"JWT"}')
    expect(Buffer.from(contenido, 'base64url').toString()).toBe(
      `{"id":"desc-1","name":"Tardes de café · 2.ª opción",${rebaja}:"2026-12-01T06:00:00.000Z",` +
        '"validUntil":"2027-01-31T06:00:00.000Z","daysOfWeek":[1,5],"timeFrom":"17:00","timeUntil":"02:00",' +
        `${type === 'regla-caja-monto' ? '"montoCents":1050,' : ''}"venueId":"venue-1","type":"${type}","iat":1798480800,` +
        '"aud":"avoqado-regla-caja","iss":"avoqado-api"}',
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
    for (const campo of Object.keys(MONTO)) expect(leerFirmaDeReglaDeCaja(elMonto({ [campo]: undefined }), 'venue-1')).toBeNull()
    // Sin su grupo, sin `requiere` o sin su rebaja.
    for (const regla of [GRUPO_PCT, GRUPO_MONTO])
      for (const campo of Object.keys(regla)) expect(leerFirmaDeReglaDeCaja(delGrupo({ [campo]: undefined }, regla), 'venue-1')).toBeNull()
  })

  it.each([
    { montoCents: 0 },
    { montoCents: -1000 },
    { montoCents: 1050.5 },
    { montoCents: 100_000_000 },
    { montoCents: '1050' },
    { montoCents: null },
  ])('un monto que no puede ser: %j', cambio => {
    expect(leerFirmaDeReglaDeCaja(elMonto(cambio), 'venue-1')).toBeNull()
  })

  it.each<[string, () => string]>([
    ['un monto con el `type` del %', () => elMonto({ type: 'regla-caja' })],
    ['un % con el `type` del monto', () => conOtroCuerpo({ type: 'regla-caja-monto' })],
    ['un monto que además trae un %', () => elMonto({ value: 20 })],
    ['un monto que además trae un % vacío', () => elMonto({ value: null })],
    ['un % que además trae un monto', () => conOtroCuerpo({ montoCents: 1050 })],
    ['la de un grupo con el `type` del %', () => delGrupo({ type: 'regla-caja' })],
    ['la de un grupo con el `type` del monto', () => delGrupo({ type: 'regla-caja-monto' }, GRUPO_MONTO)],
    ['un % para todos con el `type` del grupo', () => conOtroCuerpo({ type: 'regla-caja-grupo' })],
    ['un % para todos al que le ponen un grupo', () => conOtroCuerpo({ customerGroupId: 'g-1', requiere: ['GRUPO'] })],
    ['la de un grupo con % y monto', () => delGrupo({ montoCents: 1000 })],
    ['la de un grupo con `value` al lado', () => delGrupo({ value: 30 })],
    ['la de un grupo con un `value` vacío', () => delGrupo({ value: null }, GRUPO_MONTO)],
    ['la de un grupo con una condición que no conocemos', () => delGrupo({ requiere: ['GRUPO', 'CUPON'] })],
    ['la de un grupo sin ninguna condición', () => delGrupo({ requiere: [] })],
    ['la de un grupo vacío', () => delGrupo({ customerGroupId: '' })],
    ['la de un grupo con 100 %', () => delGrupo({ porcentaje: 100 })],
    ['la de un grupo con un monto de $0', () => delGrupo({ montoCents: 0 }, GRUPO_MONTO)],
  ])('🔴 una forma no pasa por la otra: %s', (_n, firma) => {
    expect(leerFirmaDeReglaDeCaja(firma(), 'venue-1')).toBeNull()
  })
})

describe('el SERVIDOR de antes (al publicarse o si se regresa la versión)', () => {
  const fecha = z.string().datetime().nullable()
  const hora = z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
  const deAntes = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    value: z.number().gt(0).lt(100),
    validFrom: fecha,
    validUntil: fecha,
    daysOfWeek: z.array(z.number().int().min(0).max(6)),
    timeFrom: hora,
    timeUntil: hora,
  })
  /** Copia de `leerFirmaDeReglaDeCaja` como estaba en `develop` el 30-dic-2026. */
  const leerComoAntes = (firma: string) => {
    const de = jwt.verify(firma, VIGENTE, {
      algorithms: ['HS256'],
      issuer: 'avoqado-api',
      audience: 'avoqado-regla-caja',
    }) as jwt.JwtPayload
    const regla = deAntes.safeParse(de)
    return de.type === 'regla-caja' && de.venueId === 'venue-1' && regla.success ? regla.data : null
  }

  it('🔴 rechaza la de un monto en vez de leerla como %, y la de un % la lee igual', () => {
    expect(leerComoAntes(firmarReglaDeCaja('venue-1', MONTO, EMITIDA))).toBeNull()
    expect(leerComoAntes(firmarReglaDeCaja('venue-1', REGLA, EMITIDA))).toEqual(REGLA)
  })

  /** Copia de `leerFirmaDeReglaDeCaja` como estaba en `develop` el 31-dic-2026: ya con montos, todavía sin grupos. */
  const conMontos = (firma: string) => {
    const de = jwt.verify(firma, VIGENTE, {
      algorithms: ['HS256'],
      issuer: 'avoqado-api',
      audience: 'avoqado-regla-caja',
    }) as jwt.JwtPayload
    const [type, esquema] =
      'montoCents' in de
        ? ['regla-caja-monto', deAntes.extend({ value: z.never().optional(), montoCents: z.number().int().min(1).max(99_999_999) })]
        : ['regla-caja', deAntes]
    const regla = (esquema as z.ZodTypeAny).safeParse(de)
    return de.type === type && de.venueId === 'venue-1' && regla.success ? regla.data : null
  }

  it('🔴 rechaza la de un grupo, de % o de monto: nunca la lee como una para todos', () => {
    for (const regla of [GRUPO_PCT, GRUPO_MONTO]) {
      expect(conMontos(firmarReglaDeCaja('venue-1', regla, EMITIDA))).toBeNull()
      expect(leerComoAntes(firmarReglaDeCaja('venue-1', regla, EMITIDA))).toBeNull()
    }
    for (const regla of [REGLA, MONTO]) expect(conMontos(firmarReglaDeCaja('venue-1', regla, EMITIDA))).toEqual(regla)
  })
})

it('🔴 no abre sesión: ninguna puerta la toma como pase de acceso', () => {
  const firma = firmarReglaDeCaja('venue-1', REGLA, EMITIDA)
  expect(esTokenDeLaApi(jwt.decode(firma))).toBe(false)
  expect(verifyToken(firma)).toBeNull()
  expect(() => verifyAccessToken(firma)).toThrow()
})

it.each<[string, ReglaDeCaja]>([
  ['un 100 %', { ...REGLA, value: 100 }],
  ['un monto de $0', { ...MONTO, montoCents: 0 }],
  ['un monto con fracción de centavo', { ...MONTO, montoCents: 1050.5 }],
  ['un % y un monto a la vez', { ...MONTO, value: 20 }],
  ['una de un grupo con % y monto', { ...GRUPO_PCT, montoCents: 1000 } as ReglaDeCaja],
  ['una de un grupo sin rebaja', { ...CONDICIONES, customerGroupId: 'g-1', requiere: ['GRUPO'] } as unknown as ReglaDeCaja],
])('no firma una regla que después no se podría leer: %s', (_n, regla) => {
  expect(() => firmarReglaDeCaja('venue-1', regla, EMITIDA)).toThrow(ZodError)
})
