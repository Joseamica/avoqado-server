/**
 * hz:a71fa74a:D2: apartar el horario y reservar iban en `writeLimit` (5 por minuto por IP, compartido con paquetes y ligas de pago).
 * Cada cita gasta dos envíos: la tercera clienta del minuto en el mismo WiFi leía «HTTP 429» y se quedaba sin cita. Se prueba con el
 * router y los límites REALES; sólo se simula lo que va después del límite.
 */
// Los controladores pesan al cargarse; aquí sólo importa el límite de cada ruta.
const mockProxy = () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) })
jest.mock('@/controllers/hybridBilling.controller', () => mockProxy())
jest.mock('@/controllers/kiosk/kioskCheckIn.controller', () => mockProxy())
jest.mock('@/controllers/public/cfdi.public.controller', () => mockProxy())
jest.mock('@/controllers/public/creditPack.public.controller', () => mockProxy())
jest.mock('@/controllers/public/customerEmail.public.controller', () => mockProxy())
jest.mock('@/controllers/public/customerPortal.public.controller', () => mockProxy())
jest.mock('@/controllers/public/featureCatalog.public.controller', () => mockProxy())
jest.mock('@/controllers/public/landing.public.controller', () => mockProxy())
jest.mock('@/controllers/public/launchOffer.public.controller', () => mockProxy())
jest.mock('@/controllers/public/otpAuth.public.controller', () => mockProxy())
jest.mock('@/controllers/public/passkit.public.controller', () => mockProxy())
jest.mock('@/controllers/public/paymentLink.public.controller', () => mockProxy())
jest.mock('@/controllers/public/privacyNotice.public.controller', () => mockProxy())
jest.mock('@/controllers/public/receipt.public.controller', () => mockProxy())
jest.mock('@/controllers/public/receiptReview.public.controller', () => mockProxy())
jest.mock('@/controllers/public/reservation.public.controller', () => mockProxy())
jest.mock('@/controllers/public/tpvOrder.public.controller', () => mockProxy())
jest.mock('@/controllers/public/unsubscribe.public.controller', () => mockProxy())
jest.mock('@/controllers/public/venueCheckout.public.controller', () => mockProxy())
jest.mock('@/controllers/public/venueChat.public.controller', () => mockProxy())
jest.mock('@/controllers/public/walletPass.public.controller', () => mockProxy())
jest.mock('@/controllers/public/walletStamps.public.controller', () => mockProxy())
jest.mock('@/middlewares/validation', () => ({ validateRequest: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkPublicVenueFeature: () => (_req: any, _res: any, next: any) => next(),
}))

import express from 'express'
import request from 'supertest'
import routes from '@/routes/public.routes'
import { prismaMock } from '@tests/__helpers__/setup'

const app = express()
app.use(express.json())
app.use(routes)

beforeEach(() => {
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'cvenueprueba0000000000000', slug: 'estetica' } as any)
})

const veces = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x)
const V = '/venues/estetica'
const RESERVAR = ['post', `${V}/reservations`] as const
const APARTAR = ['post', `${V}/reservations/hold`] as const
const SOLTAR = ['delete', `${V}/reservations/hold/hold_1`] as const
const COMPRAR_PAQUETE = ['post', `${V}/credit-packs/pack_1/checkout`] as const
const CANCELAR = ['post', `${V}/reservations/secreto/cancel`] as const
const APARTAR_PARA_MOVER = ['post', `${V}/reservations/secreto/reschedule/hold`] as const
const MOVER = ['post', `${V}/reservations/secreto/reschedule`] as const
const HORARIOS = ['get', `${V}/availability`] as const
const VER_RESERVA = ['get', `${V}/reservations/secreto`] as const
const HORARIOS_PARA_MOVER = ['get', `${V}/reservations/secreto/reschedule/availability`] as const
const ENTRAR_CON_GOOGLE = ['post', `${V}/auth/google`] as const
// El negocio, los paquetes, su cuenta, su saldo y sus clases gastan del mismo cupo (`portalReadLimit`); ésta no pide sesión.
const LEER_SU_CUENTA = ['get', `${V}/credit-packs`] as const
const PEDIR_CODIGO = ['post', `${V}/auth/otp/request`] as const
const VERIFICAR_CODIGO = ['post', `${V}/auth/otp/verify`] as const
const CREAR_FICHA = ['post', `${V}/auth/session/nueva-ficha`] as const
const ENTRAR_CON_CONTRASENA = ['post', `${V}/customer/login`] as const
// Una de las que sí se quedan en `writeLimit`.
const DE_LAS_DE_CINCO = ['post', '/labs/submit'] as const
const PAGAR_ANTICIPO = ['post', `${V}/reservations/secreto/deposit/checkout`] as const

/** Manda los envíos uno tras otro desde la misma IP y regresa sus códigos. */
async function desde(ip: string, ...envios: (readonly ['get' | 'post' | 'delete', string])[]) {
  const codigos: number[] = []
  for (const [metodo, ruta] of envios) codigos.push((await request(app)[metodo](ruta).set('cf-connecting-ip', ip)).status)
  return codigos
}

it('tres citas completas (apartar + reservar) desde el mismo WiFi en un minuto entran todas', async () => {
  expect(await desde('198.51.100.1', APARTAR, RESERVAR, APARTAR, RESERVAR, APARTAR, RESERVAR)).toEqual(veces(6, 200))
})

it('60 por minuto entre apartar, soltar y reservar; el que pasa del tope recibe 429 en JSON y en español, y otra IP sigue pasando', async () => {
  const ip = '198.51.100.2'
  expect(await desde(ip, ...veces(20, [APARTAR, SOLTAR, RESERVAR]).flat())).toEqual(veces(60, 200))
  for (const [metodo, ruta] of [APARTAR, SOLTAR, RESERVAR]) {
    const frenada = await request(app)[metodo](ruta).set('cf-connecting-ip', ip)
    expect(frenada.status).toBe(429)
    expect(frenada.body).toEqual({
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Hay mucho movimiento en este momento. Espera un minuto y vuelve a intentar.',
    })
  }
  expect(await desde('198.51.100.3', RESERVAR)).toEqual([200])
})

it('cambiar de horario 12 veces en un minuto (soltar y volver a apartar) no traba a la clienta', async () => {
  expect(await desde('198.51.100.4', ...veces(12, [APARTAR, SOLTAR]).flat())).toEqual(veces(24, 200))
})

it('pagar el anticipo 12 veces en un minuto desde el WiFi del negocio entra (hz:0e9fdf20:D1)', async () => {
  expect(await desde('198.51.100.7', ...veces(12, PAGAR_ANTICIPO))).toEqual(veces(12, 200))
})

// hz:fdfb76ce:D1: los envíos de cada recorrido, contados en la página publicada el 30-dic. Sin sesión, con ficha nueva y
// desde «Mi cuenta», y con un código por persona: quien verifica dos contactos gasta dos de los 30 por minuto (founder, 16-nov).
const RECORRIDOS: Record<string, (readonly ['get' | 'post' | 'delete', string])[]> = {
  'compran un paquete y entran con código': [
    ...veces(7, LEER_SU_CUENTA),
    ...veces(2, HORARIOS),
    ...[PEDIR_CODIGO, VERIFICAR_CODIGO, CREAR_FICHA, COMPRAR_PAQUETE],
  ],
  'compran un paquete y entran con Google, que además les pide confirmar el correo': [
    ...veces(7, LEER_SU_CUENTA),
    ...veces(2, HORARIOS),
    ...[ENTRAR_CON_GOOGLE, VERIFICAR_CODIGO, CREAR_FICHA, COMPRAR_PAQUETE],
  ],
  'mueven su cita y cambian de opinión una vez': [
    ...veces(7, LEER_SU_CUENTA),
    ...[PEDIR_CODIGO, VERIFICAR_CODIGO, HORARIOS, VER_RESERVA, VER_RESERVA, HORARIOS_PARA_MOVER, APARTAR_PARA_MOVER],
    ...[SOLTAR, SOLTAR, APARTAR_PARA_MOVER, MOVER, VER_RESERVA],
  ],
}
it.each(Object.entries(RECORRIDOS))('25 clientas en un minuto %s: ninguna se frena', async (nombre, pasos) => {
  const codigos = await desde('198.51.100.8' + Object.keys(RECORRIDOS).indexOf(nombre), ...veces(25, pasos).flat())
  expect(codigos).toEqual(veces(codigos.length, 200))
})

it('Google no le quita lugar a quien entra con código, ni mover una cita a quien reserva (Codex r1 y r2)', async () => {
  const entran = [...veces(25, ENTRAR_CON_GOOGLE), ...veces(30, VERIFICAR_CODIGO), ...veces(30, CREAR_FICHA)]
  expect(await desde('198.51.100.9', ...entran)).toEqual(veces(entran.length, 200))
  const citas = [...veces(25, [APARTAR, RESERVAR]).flat(), PAGAR_ANTICIPO, ...veces(25, [APARTAR_PARA_MOVER, MOVER]).flat()]
  expect(await desde('198.51.100.10', ...citas)).toEqual(veces(citas.length, 200))
})

it('sigue habiendo techo: Google en 60, mover la cita en 120, comprar en 600 y la contraseña en 10', async () => {
  const techo = async ([metodo, ruta]: readonly ['get' | 'post' | 'delete', string]) =>
    (await request(app)[metodo](ruta).set('cf-connecting-ip', '198.51.100.11')).headers['ratelimit-limit']
  expect(await Promise.all([ENTRAR_CON_GOOGLE, MOVER, APARTAR_PARA_MOVER, COMPRAR_PAQUETE, ENTRAR_CON_CONTRASENA].map(techo))).toEqual([
    '60',
    '120',
    '120',
    '600',
    '10',
  ])
})

it('gastar el cupo de reservas no gasta el de las demás rutas, que siguen en 5 y en 10', async () => {
  const ip = '198.51.100.5'
  await desde(ip, ...veces(60, RESERVAR))
  expect(await desde(ip, RESERVAR)).toEqual([429])
  expect(await desde(ip, ...veces(6, DE_LAS_DE_CINCO))).toEqual([...veces(5, 200), 429])
  expect(await desde(ip, ...veces(11, CANCELAR))).toEqual([...veces(10, 200), 429])
})

it('al revés: con el cupo de las demás agotado, todavía se puede apartar, soltar, reservar, comprar un paquete y mover la cita', async () => {
  const ip = '198.51.100.6'
  await desde(ip, ...veces(6, DE_LAS_DE_CINCO), ...veces(11, CANCELAR))
  expect(await desde(ip, DE_LAS_DE_CINCO, CANCELAR)).toEqual([429, 429])
  expect(await desde(ip, APARTAR, SOLTAR, APARTAR, RESERVAR, COMPRAR_PAQUETE, APARTAR_PARA_MOVER, MOVER)).toEqual(veces(7, 200))
})
