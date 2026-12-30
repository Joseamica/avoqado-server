/**
 * hz:aadb4841:D3 — El registro del SERVIDOR no guarda completos el teléfono ni el correo de nadie, venga por donde venga, y sigue
 * sirviendo para investigar: folios, series y referencias se quedan. Se usa el logger DE VERDAD (la suite lo simula).
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import winston from 'winston'
import { taparLoEscrito, taparContactos, telefonoTapado } from '@/observability/contactosTapados'
import { redactUrlSecrets } from '@/middlewares/requestLogger'

const TEL = '5512345678'
const CORREO = 'juana.perez@example.com'

function loggerDeVerdad(env: Record<string, string>): winston.Logger {
  const antes = { ...process.env }
  Object.assign(process.env, { LOG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'registro-')) }, env)
  let real!: winston.Logger
  try {
    jest.isolateModules(() => (real = jest.requireActual('@/config/logger').default))
  } finally {
    process.env = antes
  }
  return real
}

const LINEAS: [string, Record<PropertyKey, unknown>][] = [
  ['correo en el texto', { message: `Password reset email sent successfully to: ${CORREO}` }],
  ['correo en un campo', { message: 'Email sent', to: CORREO, id: 're_1' }],
  ['lista de correos', { message: 'Recipients', to: [CORREO, CORREO] }],
  ['correo en una dirección', { message: `Request End: GET /x?email=${encodeURIComponent(CORREO)} - 200` }],
  ['teléfono con +', { message: `Ya existe un cliente con el teléfono +52${TEL}` }],
  ['teléfono con espacios', { message: 'Ya existe un cliente con el teléfono +52 55 1234 5678' }],
  ['teléfono sin +', { message: `TPV Customer search by phone: ${TEL}` }],
  ['campo phone', { message: 'Receipt WhatsApp sent via mobile', phone: `52${TEL}` }],
  ['campo phone numérico', { message: 'x', cliente: { phone: Number(TEL) } }],
  ['campo phone con espacio al inicio', { message: 'Recibo', phone: ` ${TEL}` }],
  ['campo phone con espacios duros', { message: 'Recibo', phone: '55\u00a01234\u00a05678' }],
  ['correo con signos', { message: 'correo', email: 'juana!@example.org' }],
  ['correo con &', { message: 'correo', email: 'juana&@example.org' }],
  ['teléfono internacional corto', { message: 'No salió a +376312345' }],
  ['teléfono con 00521', { message: 'x', phone: `00521${TEL}` }],
  ['motivo escrito', { message: `Suspending venue`, reason: `Cambio de domicilio. Avisar al ${TEL}` }],
  ['motivo en el texto', { message: `Voiding 2 items | reason: Lo pidió ${TEL}` }],
  ['título de un aviso', { message: `TPV message created: Llamar al (55) 1234 5678 (INFO)` }],
  ['nota con guiones', { message: 'Nota', notes: 'Confirmar 55-1234-5678' }],
  ['nota de dos en dos', { message: 'Nota', notes: 'whats 55 12 34 56 78' }],
  ['nota con 044', { message: 'Nota', notes: `marcar 044${TEL}` }],
  ['nota con 52 1', { message: 'Nota', notes: `marcar 521${TEL}` }],
  ['nota con Tel-', { message: 'Nota', notes: `Tel-${TEL}` }],
  ['lo buscado', { message: 'Fetching', query: { search: TEL } }],
  ['código de un solo uso', { message: `[OTP] send failed for whatsapp:+52${TEL}: x` }],
  [
    'dentro de un error',
    { message: 'falló', error: Object.assign(new Error('x'), { meta: { where: `{ phone: "${TEL}", email: "${CORREO}" }` } }) },
  ],
]

describe.each([
  ['production', { NODE_ENV: 'production' }],
  ['development', { NODE_ENV: 'development' }],
  ['development simple', { NODE_ENV: 'development', SIMPLE_LOGGING: 'true' }],
])('🔴 la bitácora de verdad en %s', (_modo, env) => {
  it.each(LINEAS)('%s: en ninguna salida queda completo', (_n, campos) => {
    const real = loggerDeVerdad(env)
    expect(real.transports.length).toBeGreaterThan(1)
    for (const t of real.transports) {
      const info = { level: 'error', [Symbol.for('level')]: 'error', ...campos }
      const linea = String((t.format!.transform(info as any, t.format!.options) as any)[Symbol.for('message')])
      expect(linea).toContain(String(campos.message).slice(0, 5))
      expect(linea.replace(/[\s().-]/g, '')).not.toContain(TEL)
      expect(linea).not.toMatch(/juana|perez/)
      if (env.NODE_ENV === 'production') expect(() => JSON.parse(linea)).not.toThrow()
    }
    real.close()
  })
})

it('queda lo que alcanza para reconocerlo: el dominio y los 2 últimos dígitos', () => {
  expect(taparContactos(`a ${CORREO}, tel +52${TEL}.`)).toBe('a ju•••@example.com, tel …78.')
  expect(taparContactos('a@example.com')).toBe('•••@example.com')
  expect(telefonoTapado(`52${TEL}`)).toBe('…78')
  expect(telefonoTapado(undefined)).toBe('…')
})

it.each([
  ['serie de la terminal', "terminalSerial: 'AVQD-2841548624' serial 2841548624"],
  ['referencia y autorización', '"referenceNumber":"523412345678","authorizationNumber":"123456"'],
  ['folio', 'ORD-1767100000000'],
  ['horas', 'createdAtLocal: 1767100000000, 2026-12-30T08:28:00.000-06:00, GMT+0600'],
  ['id del número de Meta', 'phoneNumberId: "123456789012345"'],
  ['cuid', 'cms1qzg6o02jxi32bkm2ta66g'],
  ['paquete en un stack', 'at /app/node_modules/@prisma/client@6.1.0/runtime/library.js:12:3'],
  ['importe', 'amount: 1234567.89'],
  ['ya tapado', 'to: an•••@example.com, phone: …78'],
])('🔴 lo que sirve para investigar sale idéntico: %s', (_n, linea) => {
  expect(taparContactos(linea)).toBe(linea)
})

it('un carácter escapado pegado al correo no rompe el JSON', () => {
  const linea = JSON.stringify({ a: `\u001bjuana@example.com`, b: `x\njuana@example.com`, c: `\\juana@example.com` })
  expect(() => JSON.parse(taparContactos(linea))).not.toThrow()
  expect(taparContactos(linea)).not.toContain('juana')
})

it.each([`{"phone":${TEL}}`, 'x\u0001juana@example.com', 'x\\u00juana@example.com', `"phone": ${TEL}`, `\\"phone":${TEL}`])(
  'Codex r1: alguien pega %j en un buscador y la línea sigue siendo JSON',
  pegado => {
    const sale = taparContactos(JSON.stringify({ query: pegado, phone: Number(TEL) }))
    expect(() => JSON.parse(sale)).not.toThrow()
    expect(sale).not.toContain(TEL)
    expect(sale).not.toContain('juana@')
  },
)

it('una línea enorme no detiene el servidor', () => {
  const lineas = ['a'.repeat(1_000_000) + '@', '1'.repeat(1_000_000), 'phone '.repeat(150_000), '+1 '.repeat(300_000), 'a@'.repeat(300_000)]
  const t0 = performance.now()
  for (const l of [...lineas, '1 ('.repeat(300_000), 'a!'.repeat(300_000), '%40'.repeat(300_000)]) {
    taparContactos(l)
    taparLoEscrito(l)
  }
  expect(performance.now() - t0).toBeLessThan(2_000)
})

describe('buscar a una persona: la dirección no guarda a quién', () => {
  it.each([
    [`/c?q=${TEL}&limit=20`, '/c?q=…78&limit=20'],
    ['/c?search=55%201234%205678', '/c?search=…78'],
    [`/c?q=%2B52${TEL}`, null],
    [`/c?q=+52${TEL}`, null],
    [`/c?phone=${TEL}`, '/c?phone=…78'],
    [`/c?customerPhone=${TEL}`, '/c?customerPhone=…78'],
    [`/c?filters[phone]=${TEL}`, null],
    ['/c?q=551234567', '/c?q=…67'],
    [`/c?q=0052${TEL}`, '/c?q=…78'],
    [`/c?q=044${TEL}`, '/c?q=…78'],
    ['/c?q=%2B44%2020%201234%20567', null],
    ['/c?q=juana!%40example.org', null],
    ['/c?q=juana.perez%40gm', null],
    [`/c?email=${encodeURIComponent(CORREO)}`, null],
    [`/c?q=latte&q=${TEL}`, null],
  ])('%s', (url, esperado) => {
    const sale = redactUrlSecrets(url)
    if (esperado) expect(sale).toBe(esperado)
    expect(sale).not.toMatch(/1234567|juana|perez/)
  })

  it.each(['/c?q=latte&page=2', '/c?q=1042', '/c?startDate=2026-12-01&endDate=2026-12-30'])('se queda igual: %s', url =>
    expect(redactUrlSecrets(url)).toBe(url),
  )
})

describe('Codex r2: lo que alguien escribe (buscador, motivo o nota)', () => {
  it.each([
    'Avisar al 5512345678',
    '-5512345678',
    '55+1234+5678',
    '55‑1234‑5678',
    'Tel. 55 1234 5678',
    '52/55/1234/5678',
    '55 1234 -  5678',
    '5512    345678',
    `5512${' '.repeat(13)}345678`,
    'WA-5512345678',
    'tel5512345678',
    'Tel-5512378',
    'ORD-1796543210178',
  ])('%s', texto => {
    expect(taparLoEscrito(texto)).toMatch(/…78$/)
    expect(taparLoEscrito(texto).replace(/\D/g, '')).toBe('78')
  })

  it.each(['El cliente pidió 2 lattes y 1 pan', 'Mesa 12, se cobró $1,250.00', ''])('se sigue leyendo: %s', texto =>
    expect(taparLoEscrito(texto)).toBe(texto),
  )

  it('una lista (`?email=a&email=b`) o nada no tumban la operación', () => {
    expect(taparLoEscrito(['juana@example.org', 'x'])).toBe('ju•••@example.org,x')
    expect(taparLoEscrito(undefined)).toBe('')
    expect(telefonoTapado([TEL] as never)).toBe('…78')
  })

  it.each(['q=1&', 'phone#=1&', 'token=1&', 'token#=1&'])('la dirección con 40,000 parámetros «%s» no congela el servidor', trozo => {
    const url = `/c?${Array.from({ length: 40_000 }, (_, i) => trozo.replace('#', String(i))).join('')}q=${TEL}`
    const antes = Date.now()
    expect(redactUrlSecrets(url)).not.toContain(TEL)
    expect(Date.now() - antes).toBeLessThan(1_500)
  })

  it('una clave repetida se junta y las demás se conservan', () =>
    expect(redactUrlSecrets(`/c?a=1&q=${TEL}&a=2&token=x&token=y`)).toBe('/c?a=1&a=2&q=…78&token=%5Bredactado%5D'))
})

it.each([
  '{"terminalId":"2841548624"}',
  "terminalId: '2841548624'",
  '{"serialNumber":"2841548624","folio":"5512345678"}',
  'referenceNumber: 5512345678',
  'Terminal AVQD-2841548624',
  '{"rss":2147483648,"bytes":[2147483648,3221225472]}',
  '{"ts":1796659200,"ms":1796659200123,"rrn":"636414123456"}',
  '2026-12-30 09:34:14 2026-12-30T09:34:14.397-06:00',
  'c5512345678abcdefghijklmn 3f2a1b4c-5512-4345-9678-551234567890',
  'total 5512345678.50',
])('lo que no es un teléfono se queda: %s', linea => expect(taparContactos(linea)).toBe(linea))

// Codex r4: no se enumeran formas; se cuentan 10 dígitos, y la etiqueta y el JSON se reconocen completos.
describe.each([
  ['texto', (t: string) => t],
  ['JSON', (t: string) => JSON.stringify({ reason: t, n: 1 })],
])('Codex r4: un teléfono en un motivo no queda (%s)', (_n, como) => {
  it.each([
    'Llamar al 55 12345678',
    'Llamar al 442 123 45 67 u 442 1234567',
    'Llamar al 55 123 456 78, 555 123 4567',
    'Avisar a David: (55) 1234-5678',
    'DAVID 5512345678, Madrid 5512345678, paid 5512345678',
    'Contacto:5512345678, llamar',
    'tels:5512345678,5512345678',
    '[5512345678]',
    'Llamar\n5512345678\ngracias',
    'https://wa.me/525512345678 https://wa.me/5512345678',
    'Contacto-5512345678 WA-5512345678 5512345678-casa',
    'mesa 24 5512345678 2 personas',
    'marcar 52 1 55 1234 5678 o 01 55 1234 5678',
    'orden cancelada, llamar al 5512345678',
  ])('%j', motivo => {
    const sale = taparContactos(como(motivo))
    expect(sale.replace(/[^\p{L}\p{N}]/gu, '')).not.toMatch(/12345678|1234567|4421234/)
    if (como('') !== '') expect(() => JSON.parse(sale)).not.toThrow()
  })
})

it.each([
  'serial number: 2841234567',
  '{"terminal":"2841234567"}',
  '{"authorizationNumber":"2345678901","operationNumber":"2345678901"}',
  "terminalSerial: '2841234567' order_id=2841234567 orderNumber 2841234567",
  'número de serie: 2841234567, no. de referencia 2841234567',
  'GET /api/v1/terminals/2841234567',
  '2026-12-30 09:34:14 30-12-2026 09:34:14',
  '7d1bfa9c-9d3a-4d11-935d-525512345678',
  'ip 34.211.200.85:443, durationMs: 45.12345678, lat 25.68661426',
  '450.00 120.50 y 1200.00 - 450.50',
  '{"a":[2147483648,3221225472,2147483649],"b":{"c":2147483648}}',
])('Codex r4: lo que sirve para investigar un cobro se queda: %s', linea => expect(taparContactos(linea)).toBe(linea))
