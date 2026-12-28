/**
 * hz:4c6cc82a:D2 · el PIN del personal sólo se compara si la petición viene de un aparato de ESA sucursal: el reloj checador del POS y la
 * entrada de la terminal. Por HTTP y contra Postgres real. Desde otro lado contesta lo mismo con cualquier PIN y no gasta los intentos del
 * negocio.
 */
import type { Server } from 'http'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'

import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

jest.setTimeout(60_000)

const PIN = '4826'
const PIN_MALO = '9999'
const CHECADOR = ['identify', 'clock-in', 'clock-out', 'break/start', 'break/end']
const TABLET = { 'x-device-id': 'tablet-de-la-sucursal-a', 'x-device-platform': 'ANDROID' }

let server: Server
let f: FixtureDeDepositos
let serie: string
let serieDeB: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  f = await crearFixtureDeDepositos('PINAP')
  serie = `AVQD-${f.sufijo}A`
  serieDeB = `AVQD-${f.sufijo}B`
  await prisma.venue.updateMany({ where: { id: { in: [f.venueA, f.venueB] } }, data: { status: 'ACTIVE' } })
  await prisma.staffVenue.updateMany({ where: { staffId: f.duena, venueId: f.venueA }, data: { pin: PIN } })
  await prisma.terminal.createMany({
    data: [
      { venueId: f.venueA, name: 'Tablet', type: 'POS_ANDROID', deviceUid: TABLET['x-device-id'], status: 'ACTIVE' },
      { venueId: f.venueB, name: 'Tablet de B', type: 'POS_ANDROID', deviceUid: 'tablet-de-la-sucursal-b', status: 'ACTIVE' },
      { venueId: f.venueA, name: 'Tablet robada', type: 'POS_ANDROID', deviceUid: 'tablet-retirada', status: 'RETIRED' },
      { venueId: f.venueA, name: 'Caja', type: 'TPV_ANDROID', serialNumber: serie, status: 'ACTIVE', activatedAt: new Date() },
      { venueId: f.venueB, name: 'Caja de B', type: 'TPV_ANDROID', serialNumber: serieDeB, status: 'ACTIVE', activatedAt: new Date() },
    ],
  })
})

afterAll(async () => {
  if (f?.venueA) {
    await prisma.timeEntry.deleteMany({ where: { venueId: f.venueA } })
    await prisma.terminal.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
    await f.destruir()
  }
  await new Promise<void>(listo => server.close(() => listo()))
})

// Cada prueba sale de su propia IP: el tope por IP vive en memoria y se mezclaría entre pruebas.
let ip = 0
beforeEach(() => void ip++)

const checar = (ruta: string, pin: string, aparato: Record<string, string> = {}) =>
  request(server)
    .post(`/api/v1/mobile/venues/${f.venueA}/time-clock/${ruta}`)
    .set({ 'X-Forwarded-For': `10.4.6.${ip}`, ...aparato })
    .send({ pin })
const entrar = (pin: string, serialNumber: string) =>
  request(server).post(`/api/v1/tpv/venues/${f.venueA}/auth`).set('X-Forwarded-For', `10.4.6.${ip}`).send({ pin, serialNumber })
const loQueVe = ({ status, body }: request.Response) => ({ status, code: body.code, message: body.message })

describe('reloj checador del POS', () => {
  describe.each<[string, Record<string, string>]>([
    ['sin decir qué aparato es', {}],
    ['desde un aparato que nadie dio de alta', { ...TABLET, 'x-device-id': 'cualquiera' }],
    ['desde un aparato de otra sucursal', { ...TABLET, 'x-device-id': 'tablet-de-la-sucursal-b' }],
    ['desde un aparato retirado', { ...TABLET, 'x-device-id': 'tablet-retirada' }],
  ])('%s', (_caso, aparato) => {
    it.each(CHECADOR)('🔴 %s contesta lo mismo con el PIN bueno y con uno malo, y dice qué hacer', async ruta => {
      const [bueno, malo] = [loQueVe(await checar(ruta, PIN, aparato)), loQueVe(await checar(ruta, PIN_MALO, aparato))]
      expect(bueno).toEqual(malo)
      // Ni 401 (la app olvida el PIN que guarda para checar sin internet), ni 403 («No tienes permiso»), ni 5xx («sin internet»).
      expect(bueno).toEqual({ status: 409, code: 'APARATO_SIN_REGISTRAR', message: expect.stringContaining('no está dado de alta') })
      expect(await prisma.timeEntry.count({ where: { venueId: f.venueA } })).toBe(0)
    })
  })

  it('🔴 desde afuera no se gastan los intentos: tras 110 peticiones, la tablet de la sucursal sigue checando', async () => {
    for (let i = 0; i < 110; i++) expect((await checar('identify', PIN_MALO)).status).toBe(409)
    expect((await checar('identify', PIN, TABLET)).status).toBe(200)
  })

  it('la tablet de la sucursal: identifica, checa entrada, descansa y sale; con PIN equivocado, el 401 de siempre', async () => {
    expect((await checar('identify', PIN_MALO, TABLET)).status).toBe(401)
    expect(await checar('identify', PIN, TABLET)).toMatchObject({ status: 200, body: { firma: expect.any(String) } })
    for (const ruta of CHECADOR.filter(r => r !== 'identify' && r !== 'clock-out').concat('clock-out')) {
      expect([ruta, (await checar(ruta, PIN, TABLET)).status]).toEqual([ruta, ruta === 'clock-in' ? 201 : 200])
    }
  })
})

describe('entrada con PIN de la terminal', () => {
  it.each([
    ['una serie que no existe', () => 'AVQD-INVENTADA'],
    ['la serie de otra sucursal', () => serieDeB],
  ])('🔴 con %s contesta lo mismo con el PIN bueno y con uno malo', async (_caso, cual) => {
    const [bueno, malo] = [loQueVe(await entrar(PIN, cual())), loQueVe(await entrar(PIN_MALO, cual()))]
    expect(bueno).toEqual(malo)
    expect(bueno).toMatchObject({ status: 404, message: expect.stringContaining('Terminal no encontrado') })
  })

  it('🔴 con una serie ajena no se gastan los intentos de la sucursal', async () => {
    for (let i = 0; i < 110; i++) expect((await entrar(PIN_MALO, 'AVQD-INVENTADA')).status).toBe(404)
    expect((await entrar(PIN, serie)).status).toBe(200)
  })

  it('su terminal: entra con el PIN bueno; con uno malo, «Pin Incorrecto»', async () => {
    expect(await entrar(PIN, serie)).toMatchObject({ status: 200, body: { accessToken: expect.any(String) } })
    expect(await entrar(PIN_MALO, serie)).toMatchObject({ status: 404, body: { message: 'Pin Incorrecto' } })
  })

  it('🔴 «Inactiva»: no entra ni con el PIN bueno, lee a quién pedírselo, y al activarla vuelve a entrar', async () => {
    await prisma.terminal.update({ where: { serialNumber: serie }, data: { status: 'INACTIVE' } })
    const [bueno, malo] = [loQueVe(await entrar(PIN, serie)), loQueVe(await entrar(PIN_MALO, serie))]
    expect(bueno).toEqual(malo)
    // 409 y no 401: el reloj checador de la terminal lee un 401 como «PIN incorrecto».
    expect(bueno).toEqual({ status: 409, code: 'TERMINAL_INACTIVA', message: expect.stringContaining('Esta terminal está inactiva') })
    await prisma.terminal.update({ where: { serialNumber: serie }, data: { status: 'ACTIVE' } })
    expect((await entrar(PIN, serie)).status).toBe(200)
  })
})
