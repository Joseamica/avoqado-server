/**
 * El reloj checador del POS sin internet (hz:45c542ef:D4), por la RUTA real (`time-clock/registrar`) y contra Postgres REAL.
 *
 * La caja guarda la checada con su llave, su hora y la firma de quien se identificó, y la sube cuando hay red. Aquí se prueba lo que ve
 * nómina: una sola checada por jornada, con las horas y los descansos de verdad, aunque suba al día siguiente, dos veces o tarde.
 *
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration \
 *     --testPathPattern "mobile/checadorSinRed" --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { logAction } from '@/services/dashboard/activity-log.service'
import { AutoClockOutJob } from '@/jobs/auto-clockout.job'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import { deletePrivateFile, savePrivateFile } from '@/services/privateStorage.service'
import { cerrarSalidasOlvidadasDe, corregirSalidaOlvidada } from '@/services/shared/salidaOlvidada'
import { clockOut as salirEnLaPax, getTimeEntries } from '@/services/tpv/time-entry.tpv.service'
import prisma from '@/utils/prismaClient'
import { esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.mock('@/services/privateStorage.service', () => ({
  ...jest.requireActual('@/services/privateStorage.service'),
  savePrivateFile: jest.fn(),
  deletePrivateFile: jest.fn(),
}))
jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const APARATO = `caja-${sufijo}`
const PIN = String(100000 + Math.floor(Math.random() * 899999))
const H = 60 * 60 * 1000
const FOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64')
/** «Las 9:00 de ayer»: una hora en punto de hace ~30 h. `a(9)` = las 18:00 de ese día. */
const base = new Date(Math.floor((Date.now() - 30 * H) / H) * H)
const a = (horas: number) => new Date(base.getTime() + horas * H)

let server: Server
let orgId: string
let venueId: string
let otraId: string
let staffId: string
let firma: string

type Checada = Record<string, unknown> & { tipo: string; hora?: Date }
/** Como la manda la caja: `edadMs` es lo que esperó la fila, medido con el reloj que nadie mueve a mano. */
const registrar = ({ hora = new Date(), ...cuerpo }: Checada, venue = venueId) =>
  request(server)
    .post(`/api/v1/mobile/venues/${venue}/time-clock/registrar`)
    .set('X-Device-Id', APARATO)
    .send({ llave: randomUUID(), firma, ocurrioAt: hora.toISOString(), edadMs: Math.max(0, Date.now() - hora.getTime()), ...cuerpo })
const identificar = (encabezados: Record<string, string> = { 'X-Device-Id': APARATO, 'X-Device-Platform': 'ANDROID' }, venue = venueId) =>
  request(server).post(`/api/v1/mobile/venues/${venue}/time-clock/identify`).set(encabezados).send({ pin: PIN })
const lasDeAna = () => prisma.timeEntry.findMany({ where: { staffId }, include: { breaks: true }, orderBy: { clockInTime: 'asc' } })
/** La hora guardada es la del toque (con los milisegundos que tardó la petición). */
const cercaDe = (d: Date | null | undefined, esperado: Date) => expect(Math.abs(d!.getTime() - esperado.getTime())).toBeLessThan(3000)
/** Su primera checada del día en la asistencia de toda la organización (quien no checó no trae la lista). */
const suBitacora = async (dia: string) => {
  const ana = (await organizationDashboardService.getStaffAttendance(orgId, dia, venueId)).staff.find(s => s.id === staffId)
  return ana && 'allTimeEntries' in ana ? (ana.allTimeEntries as unknown[])[0] : undefined
}
/** El sistema da el turno por olvidado, como a las 4:00 (sin horario: 0 horas y su descanso abierto terminado por él). */
const elSistemaCierra = () => prisma.$transaction(tx => cerrarSalidasOlvidadasDe(tx, staffId, new Date(), 'JOB'))

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Checador ${sufijo}`, email: `checador-${sufijo}@example.test`, phone: '5500000000' },
    })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Checador ${sufijo}`, slug: `checador-${sufijo}` } })).id
  otraId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Checador B ${sufijo}`, slug: `checador-b-${sufijo}` } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: `checador-${sufijo}@example.test`,
        firstName: 'Ana',
        lastName: 'Checadora',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: [venueId, otraId].map(id => ({ venueId: id, role: 'WAITER' as const, active: true, pin: PIN })) },
      },
    })
  ).id
  for (const id of [venueId, otraId]) {
    await prisma.terminal.create({ data: { venueId: id, name: 'Caja', type: 'POS_ANDROID', deviceUid: APARATO, status: 'ACTIVE' } })
  }
  server = app.listen(0)
  firma = (await identificar()).body.firma
})

beforeEach(async () => {
  if (!staffId || !venueId) throw new Error('La preparación no creó a la persona de prueba')
  jest.mocked(logAction).mockClear()
  jest
    .mocked(savePrivateFile)
    .mockReset()
    .mockResolvedValue({ path: `private/dev/attendance/${venueId}/${staffId}/entrada.jpg` } as never)
  jest
    .mocked(deletePrivateFile)
    .mockReset()
    .mockResolvedValue(undefined as never)
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.staffVenue.updateMany({ where: { staffId }, data: { active: true } })
  await prisma.venueSettings.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  server?.close()
  if (!orgId || !venueId || !otraId || !staffId) return // la preparación falló: no hay nada propio que limpiar
  const venues = { in: [venueId, otraId] }
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.terminal.deleteMany({ where: { venueId: venues } })
  await prisma.venueSettings.deleteMany({ where: { venueId: venues } })
  await prisma.staffVenue.deleteMany({ where: { venueId: venues } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venues } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

/** La misma firma, con otro vencimiento. */
const venceA = (cuando: Date) =>
  jwt.sign({ ...(jwt.decode(firma) as jwt.JwtPayload), exp: Math.floor(cuando.getTime() / 1000) }, process.env.ACCESS_TOKEN_SECRET!)

describe('la firma que recibe la caja al identificarse', () => {
  it('sólo la recibe un aparato registrado de esa sucursal; lo demás de la respuesta es lo de hoy', async () => {
    const conAparato = await identificar()
    expect(conAparato.status).toBe(200)
    expect(conAparato.body.firma).toEqual(expect.any(String))

    const sinAparato = await identificar({})
    const desconocido = await identificar({ 'X-Device-Id': `otra-${sufijo}`, 'X-Device-Platform': 'ANDROID' })
    const deHoy = { ...conAparato.body, firma: undefined }
    expect(sinAparato.body).toEqual(deHoy)
    expect(desconocido.body).toEqual(deHoy)
    expect(sinAparato.body).not.toHaveProperty('firma')
  })

  it('no abre sesión: una ruta con sesión la rechaza', async () => {
    const r = await request(server).get(`/api/v1/mobile/venues/${venueId}/orders`).set('Authorization', `Bearer ${firma}`)
    expect(r.status).toBe(401)
  })

  it.each([
    ['alterada', () => `${firma.slice(0, -3)}abc`, () => venueId],
    ['de otra sucursal', () => firma, () => otraId],
    [
      'un token de sesión',
      () =>
        jwt.sign({ sub: staffId, venueId, orgId, role: 'WAITER' }, process.env.ACCESS_TOKEN_SECRET!, {
          issuer: 'avoqado-api',
          audience: 'avoqado-clients',
        }),
      () => venueId,
    ],
    [
      'que ya estaba vencida cuando se checó',
      () => {
        return venceA(a(-1))
      },
      () => venueId,
    ],
  ])('una firma %s se rechaza con FIRMA_INVALIDA y no escribe nada', async (_caso, cual, donde) => {
    const r = await registrar({ tipo: 'ENTRADA', hora: a(0), firma: cual() }, donde())
    expect(r.status).toBe(422)
    expect(r.body.code).toBe('FIRMA_INVALIDA')
    expect(await lasDeAna()).toHaveLength(0)
  })

  it('una que venció esperando en la fila vale: estaba vigente cuando se checó', async () => {
    expect((await registrar({ tipo: 'ENTRADA', hora: a(0), firma: venceA(a(2)) })).status).toBe(201)
  })
})

describe('una jornada', () => {
  it('completa, hecha sin internet y subida al día siguiente: una checada con sus 8.5 horas, y repetirla no cambia nada', async () => {
    const llaveEntrada = randomUUID()
    const filas = [
      { tipo: 'ENTRADA', llave: llaveEntrada, hora: a(0) },
      { tipo: 'INICIO_DESCANSO', llave: randomUUID(), llaveEntrada, hora: a(4) },
      { tipo: 'FIN_DESCANSO', llave: randomUUID(), llaveEntrada, hora: a(4.5) },
      { tipo: 'SALIDA', llave: randomUUID(), llaveEntrada, hora: a(9) },
    ]
    const primera = []
    for (const f of filas) primera.push(await registrar(f))
    expect(primera.map(r => [r.status, r.body.repetida, r.body.code])).toEqual([
      [201, false, undefined],
      [201, false, undefined],
      [201, false, undefined],
      [201, false, undefined],
    ])
    expect(primera[3].body.totalHours).toBe(8.5)

    const [ana, ...demas] = await lasDeAna()
    expect(demas).toHaveLength(0)
    expect(ana).toMatchObject({
      venueId,
      status: 'CLOCKED_OUT',
      breakMinutes: 30,
      clockInOrigenHora: 'RELOJ_ANCLADO',
      autoClockOut: false,
      salidaOlvidada: false,
    })
    expect(Number(ana.totalHours)).toBe(8.5)
    cercaDe(ana.clockInTime, a(0))
    cercaDe(ana.clockOutTime, a(9))
    expect(ana.breaks).toHaveLength(1)
    cercaDe(ana.breaks[0].startTime, a(4))
    cercaDe(ana.breaks[0].endTime, a(4.5))

    for (const f of filas) {
      const otra = await registrar(f)
      expect([otra.status, otra.body.repetida, otra.body.timeEntryId]).toEqual([200, true, ana.id])
    }
    expect(await lasDeAna()).toEqual([ana])
  })

  it('con internet, en el momento: queda abierta, en descanso y otra vez trabajando', async () => {
    const entrada = await registrar({ tipo: 'ENTRADA', nota: 'Llegué por la puerta de atrás' })
    const id = entrada.body.timeEntryId
    expect((await lasDeAna())[0]).toMatchObject({ id, status: 'CLOCKED_IN', notes: 'Llegué por la puerta de atrás' })
    await registrar({ tipo: 'INICIO_DESCANSO', timeEntryId: id })
    expect((await lasDeAna())[0].status).toBe('ON_BREAK')
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: id })
    expect((await lasDeAna())[0].status).toBe('CLOCKED_IN')
    await registrar({ tipo: 'SALIDA', timeEntryId: id, nota: 'Me voy' })
    expect((await lasDeAna())[0]).toMatchObject({ status: 'CLOCKED_OUT', notes: 'Llegué por la puerta de atrás\n[Clock-out] Me voy' })
  })

  it('r2-B: el descanso empezó CON internet, el sistema cerró el turno en la madrugada, y el fin y la salida suben después: 8.5 horas', async () => {
    const entrada = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(0), status: 'ON_BREAK', breaks: { create: { startTime: a(4) } } },
    })
    await elSistemaCierra()
    expect((await lasDeAna())[0]).toMatchObject({ status: 'CLOCKED_OUT', autoClockOut: true, salidaOlvidada: true })

    expect((await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: entrada.id, hora: a(4.5) })).status).toBe(201)
    const salida = await registrar({ tipo: 'SALIDA', timeEntryId: entrada.id, hora: a(9) })

    expect(salida.body.totalHours).toBe(8.5)
    const [ana] = await lasDeAna()
    expect(ana).toMatchObject({ breakMinutes: 30, salidaOlvidada: false, autoClockOut: false })
    cercaDe(ana.breaks[0].endTime, a(4.5))
  })

  it('r2-B con dos descansos: cada uno cierra el suyo (8.25 horas)', async () => {
    const entrada = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(0), status: 'ON_BREAK', breaks: { create: { startTime: a(4) } } },
    })
    await elSistemaCierra()
    const de = { timeEntryId: entrada.id }
    for (const [tipo, hora] of [
      ['FIN_DESCANSO', a(4.5)],
      ['INICIO_DESCANSO', a(6)],
      ['FIN_DESCANSO', a(6.25)],
      ['SALIDA', a(9)],
    ] as const) {
      expect((await registrar({ tipo, ...de, hora })).status).toBe(201)
    }
    const [ana] = await lasDeAna()
    expect([Number(ana.totalHours), ana.breakMinutes, ana.breaks.length]).toEqual([8.25, 45, 2])
  })

  it.each([
    ['y su fin en las dos', true],
    ['y en la primera nunca marcó el fin', false],
  ])('Codex c1 #1: el mismo descanso marcado en dos tablets, %s: cada minuto se descuenta una vez', async (_, conFin) => {
    // B, con internet: 13:05 → 13:30. A, sin internet desde las 13:00, sube después.
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN', breaks: { create: { startTime: a(24.1), endTime: a(24.5) } } },
    })
    const de = { timeEntryId: e.id }
    expect((await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(24) })).status).toBe(201)
    expect((await lasDeAna())[0].status).toBe('CLOCKED_IN') // ya regresó: la hoja no le dice «En descanso»
    if (conFin) expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(24.52) })).status).toBe(201) // ya había regresado: no suma
    // Y otro descanso, más tarde, no choca con el que se quedó sin fin.
    expect((await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(26) })).status).toBe(201)
    expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(26.25) })).status).toBe(201)
    const salida = await registrar({ ...de, tipo: 'SALIDA', hora: a(29) })
    expect([salida.status, salida.body.totalHours]).toEqual([201, 8.25])
    expect((await lasDeAna())[0].breakMinutes).toBe(45)
  })

  it('Codex c1 #1: el primero sí terminó antes de que empezara el otro: vale su hora, aunque llegue al final', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(0), status: 'CLOCKED_IN', breaks: { create: { startTime: a(6), endTime: a(6.5) } } },
    })
    const de = { timeEntryId: e.id }
    await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(4) })
    await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(4.25) })
    expect((await registrar({ ...de, tipo: 'SALIDA', hora: a(9) })).body.totalHours).toBe(8.25)
  })

  it('Codex c2 #3: el regreso repetido de la tarde no se queda con el descanso de la mañana', async () => {
    // Tarde, con internet: 13:00 → 13:31 en la PAX. Mañana, en otra tablet sin internet: 10:00 → 10:30, y sube después.
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN', breaks: { create: { startTime: a(24), endTime: a(24.5) } } },
    })
    const de = { timeEntryId: e.id }
    await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(21) })
    expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(24.52) })).status).toBe(201)
    expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(21.5) })).status).toBe(201)
    expect((await registrar({ ...de, tipo: 'SALIDA', hora: a(29) })).body.totalHours).toBe(8)
  })

  it('Codex c2 #4: un regreso no termina el descanso que empezó después, aunque sea en el mismo minuto', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), status: 'ON_BREAK', breaks: { create: { startTime: a(24) } } },
    })
    const de = { timeEntryId: e.id }
    const regreso = new Date(a(24).getTime() - 30_000)
    await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(23.5) })
    expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: regreso })).status).toBe(201)
    const [ana] = await lasDeAna()
    expect(ana.status).toBe('ON_BREAK') // el de las 13:00 sigue abierto: ella lo termina
    expect(ana.breaks.find(b => b.startTime.getTime() === a(24).getTime())!.endTime).toBeNull()
    expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(24.5) })).status).toBe(201)
    expect((await registrar({ ...de, tipo: 'SALIDA', hora: a(29) })).body.totalHours).toBe(8.01)
  })

  it('un regreso que dos relojes ponen segundos antes de su descanso sí lo termina, aunque haya otro más temprano', async () => {
    const e = await prisma.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: a(20),
        status: 'ON_BREAK',
        breaks: { create: [{ startTime: a(21), endTime: a(21.5) }, { startTime: a(24) }] },
      },
      include: { breaks: true },
    })
    const descanso = e.breaks.find(b => !b.endTime)!.id // el que le enseñó el SERVIDOR al identificarse
    const fin = await registrar({ timeEntryId: e.id, tipo: 'FIN_DESCANSO', descanso, hora: new Date(a(24).getTime() - 10_000) })
    expect(fin.status).toBe(201)
    expect((await lasDeAna())[0].status).toBe('CLOCKED_IN')
  })

  it.each(['la Salida de verdad', 'la corrección del gerente'])(
    'Codex c1 #2: un descanso de cero minutos que la persona SÍ terminó no se alarga con %s',
    async conQue => {
      const e = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(0), status: 'CLOCKED_IN' } })
      await elSistemaCierra()
      const de = { timeEntryId: e.id }
      const descanso = randomUUID()
      await registrar({ ...de, tipo: 'INICIO_DESCANSO', llave: descanso, hora: a(4) })
      // Lo tocó por error y lo quitó; con la red lenta, el fin puede calcularse unos segundos antes que el inicio.
      expect((await registrar({ ...de, tipo: 'FIN_DESCANSO', descanso, hora: new Date(a(4).getTime() - 2000) })).status).toBe(201)
      if (conQue === 'la Salida de verdad') await registrar({ ...de, tipo: 'SALIDA', hora: a(9) })
      else await corregirSalidaOlvidada({ venueId, timeEntryId: e.id, clockOutTime: a(9), actorStaffId: 'gerente' })
      const [ana] = await lasDeAna()
      expect([Number(ana.totalHours), ana.breakMinutes]).toEqual([9, 0])
    },
  )

  it('sin Salida detrás, un descanso guardado tarde ya cuenta en las horas del turno que cerró el sistema', async () => {
    const entrada = await prisma.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: a(0),
        clockOutTime: a(9),
        status: 'CLOCKED_OUT',
        totalHours: 9,
        breakMinutes: 0,
        autoClockOut: true,
        salidaOlvidada: true,
        limiteOlvidada: a(19),
      },
    })
    await registrar({ tipo: 'INICIO_DESCANSO', timeEntryId: entrada.id, hora: a(4) })
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: entrada.id, hora: a(5) })
    const [ana] = await lasDeAna()
    expect([Number(ana.totalHours), ana.breakMinutes, ana.salidaOlvidada]).toEqual([8, 60, true])
  })

  it('r2-C: entró en A, luego en B, y de vuelta en A puede salir de A, como hoy', async () => {
    const enA = await registrar({ tipo: 'ENTRADA', hora: a(20) })
    const enB = await registrar({ tipo: 'ENTRADA', hora: a(23), firma: (await identificar(undefined, otraId)).body.firma }, otraId)
    expect([enA.status, enB.status]).toEqual([201, 201])

    const salida = await registrar({ tipo: 'SALIDA', timeEntryId: enA.body.timeEntryId, hora: a(28) })

    expect([salida.status, salida.body.totalHours]).toEqual([201, 8])
    const [deA, deB] = await lasDeAna()
    expect([deA.status, deB.status]).toEqual(['CLOCKED_OUT', 'CLOCKED_IN'])
  })
})

/**
 * La regla de los descansos (Codex c3): son una línea de tiempo de «me fui» y «regresé». Los mismos toques dan los mismos minutos, suba primero
 * la tablet que suba, y repetir cualquiera no cambia nada. Cada tablet manda lo suyo en orden; entre las dos, todos los órdenes posibles.
 */
describe('los mismos descansos en dos tablets sin internet, en todos los órdenes en que pueden subir', () => {
  type Toque = { tipo: 'INICIO_DESCANSO' | 'FIN_DESCANSO'; llave: string; hora: Date; descanso?: string }
  /** 9:00 = la entrada, `a(20)`. */
  const alas = (h: number, m = 0, seg = 0) => a(20 + (h - 9) + m / 60 + seg / 3600)
  const deUnaTablet = (inicio: Date, fin?: Date): Toque[] => {
    const llave = randomUUID()
    return [
      { tipo: 'INICIO_DESCANSO', llave, hora: inicio },
      ...(fin ? [{ tipo: 'FIN_DESCANSO' as const, llave: randomUUID(), hora: fin, descanso: llave }] : []),
    ]
  }
  const ordenes = (x: Toque[], y: Toque[]): Toque[][] =>
    !x.length || !y.length
      ? [[...x, ...y]]
      : [...ordenes(x.slice(1), y).map(o => [x[0], ...o]), ...ordenes(x, y.slice(1)).map(o => [y[0], ...o])]

  it.each<[string, () => [Toque[], Toque[]], number, { startTime: Date; endTime: Date }[]?]>([
    ['uno en la mañana y otro en la tarde', () => [deUnaTablet(alas(10), alas(10, 30)), deUnaTablet(alas(13), alas(13, 30))], 60],
    [
      'dos y uno más en la PAX (Codex c3 #1)',
      () => [deUnaTablet(alas(10), alas(10, 30)), deUnaTablet(alas(11), alas(11, 30))],
      90,
      [{ startTime: alas(13), endTime: alas(13, 30) }],
    ],
    ['el mismo, marcado completo en las dos', () => [deUnaTablet(alas(13), alas(13, 30)), deUnaTablet(alas(13, 5), alas(13, 31))], 30],
    ['el mismo, y en la primera nunca marcó el fin', () => [deUnaTablet(alas(13)), deUnaTablet(alas(13, 5), alas(13, 30))], 30],
    ['el mismo, y en la segunda nunca marcó el fin', () => [deUnaTablet(alas(13), alas(13, 30)), deUnaTablet(alas(13, 5))], 30],
    ['encimados', () => [deUnaTablet(alas(10), alas(11, 30)), deUnaTablet(alas(11), alas(11, 45))], 90],
    [
      'uno de cinco segundos cuyo fin parece anterior a su inicio (Codex c3 #3)',
      () => [deUnaTablet(alas(10), alas(10, 30)), deUnaTablet(alas(13, 0, 15), alas(13, 0, 5))],
      30,
    ],
    ['olvidó el fin del primero: cuenta hasta que empezó el otro', () => [deUnaTablet(alas(10)), deUnaTablet(alas(13), alas(13, 30))], 210],
  ])('%s', async (_caso, toques, minutos, deLaPax = []) => {
    const [x, y] = toques()
    for (const orden of ordenes(x, y)) {
      await prisma.timeEntry.deleteMany({ where: { staffId } })
      const e = await prisma.timeEntry.create({
        data: { staffId, venueId, clockInTime: alas(9), status: 'CLOCKED_IN', breaks: { create: deLaPax } },
      })
      const manda = async () => {
        for (const t of orden) expect([t.tipo, (await registrar({ ...t, timeEntryId: e.id })).status < 300]).toEqual([t.tipo, true])
      }
      await manda()
      await manda() // ninguna respuesta llegó: la caja las repite todas
      const salida = await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(18) })
      const [ana] = await lasDeAna()
      const dicho = orden.map(t => `${t.tipo} ${t.hora.toISOString().slice(11, 19)}`).join(' → ')
      expect([dicho, salida.status, ana.breakMinutes, Number(ana.totalHours)]).toEqual([dicho, 201, minutos, 9 - minutos / 60])
    }
  })

  /** La verdad: se está en descanso desde cada «me fui» hasta el primer «regresé» que sigue (o la salida, a las 18:00). */
  const minutosDeVerdad = (patron: string, horas: number[]) => {
    let desde: number | null = null
    let total = 0
    ;[...patron].forEach((t, i) => {
      if (t === 'I') desde ??= horas[i]
      else if (desde !== null) {
        total += horas[i] - desde
        desde = null
      }
    })
    return Math.round((total + (desde === null ? 0 : 18 - desde)) * 60)
  }
  const permutaciones = <T>(x: T[]): T[][] =>
    x.length < 2 ? [x] : x.flatMap((t, i) => permutaciones([...x.slice(0, i), ...x.slice(i + 1)]).map(o => [t, ...o]))
  const patrones = (n: number): string[] => (n === 0 ? [''] : patrones(n - 1).flatMap(p => [p + 'I', p + 'F']))

  it.each<[string, string[], { clockOutTime?: Date }]>([
    ['turno abierto', patrones(3), {}],
    ['turno abierto, cuatro toques', ['IFIF', 'IIFF', 'FIIF'], {}],
    ['turno que el sistema cerró en 0 horas', patrones(3), { clockOutTime: alas(9) }],
    ['turno que el sistema cerró a media tarde', patrones(3), { clockOutTime: alas(12) }],
  ])(
    'cualquier combinación de «me fui» y «regresé», en cualquier orden: %s',
    async (_caso, combinaciones, cierre) => {
      const horas = [10, 11, 13, 13.5]
      const mal: string[] = []
      for (const patron of combinaciones) {
        const toques = [...patron].map((t, i) => ({
          tipo: t === 'I' ? 'INICIO_DESCANSO' : 'FIN_DESCANSO',
          llave: randomUUID(),
          hora: alas(horas[i]),
          i,
        }))
        for (const orden of permutaciones(toques)) {
          await prisma.timeEntry.deleteMany({ where: { staffId } })
          const e = await prisma.timeEntry.create({
            data: {
              staffId,
              venueId,
              clockInTime: alas(9),
              ...(cierre.clockOutTime
                ? { ...cierre, status: 'CLOCKED_OUT', autoClockOut: true, salidaOlvidada: true, limiteOlvidada: alas(19), totalHours: 0 }
                : { status: 'CLOCKED_IN' }),
            },
          })
          const codigos: string[] = []
          for (const t of [...orden, ...orden]) {
            const r = await registrar({ tipo: t.tipo, llave: t.llave, hora: t.hora, timeEntryId: e.id })
            if (r.status >= 300) codigos.push(r.body.code)
          }
          const salida = await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(18) })
          const [ana] = await lasDeAna()
          const minutos = minutosDeVerdad(patron, horas)
          if (
            codigos.length ||
            salida.status !== 201 ||
            ana.breakMinutes !== minutos ||
            Number(ana.totalHours) !== Number((9 - minutos / 60).toFixed(2))
          )
            mal.push(`${patron} llegó ${orden.map(t => t.i + 1).join('')}: ${ana.breakMinutes} en vez de ${minutos} ${codigos.join(',')}`)
        }
      }
      expect([mal.length, mal.slice(0, 12)]).toEqual([0, []])
    },
    180_000,
  )

  it('Codex c3 #4: un regreso que ya se marcó en la PAX no termina el descanso que empezó después', async () => {
    const e = await prisma.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: alas(9),
        status: 'ON_BREAK',
        breaks: { create: [{ startTime: alas(12, 30), endTime: alas(12, 59, 40) }, { startTime: alas(13) }] },
      },
      include: { breaks: true },
    })
    const suDescanso = e.breaks.find(b => b.endTime)!.id // el que enseñaba la tablet
    const fin = await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: suDescanso, hora: alas(12, 59, 20) })
    expect(fin.status).toBe(201)
    const [ana] = await lasDeAna()
    expect([ana.status, ana.breaks.filter(b => !b.endTime).length]).toEqual(['ON_BREAK', 1])
    cercaDe(ana.breaks.find(b => b.endTime)!.endTime, alas(12, 59, 20)) // regresó a la hora que marcó primero
  })
})

describe('una Salida o un descanso que no nombra su entrada (la caja no la conoce)', () => {
  it('toma la que sigue abierta en esta sucursal, y repetir la misma llave devuelve lo mismo', async () => {
    const abierta = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN' } })
    await registrar({ tipo: 'INICIO_DESCANSO', hora: a(24) })
    await registrar({ tipo: 'FIN_DESCANSO', hora: a(25) })
    const llave = randomUUID()
    const uno = await registrar({ tipo: 'SALIDA', llave, hora: a(28) })
    const dos = await registrar({ tipo: 'SALIDA', llave, hora: a(28) })
    expect([uno.status, uno.body.timeEntryId, uno.body.totalHours]).toEqual([201, abierta.id, 7])
    expect([dos.status, dos.body.timeEntryId, dos.body.repetida]).toEqual([200, abierta.id, true])
  })

  it('toma la que cerró el sistema si todavía es del mismo turno', async () => {
    await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(0), status: 'CLOCKED_IN' } })
    await elSistemaCierra()
    const r = await registrar({ tipo: 'SALIDA', hora: a(8) })
    expect([r.status, r.body.totalHours]).toEqual([201, 8])
  })

  it.each([
    ['no hay ninguna', async () => undefined],
    [
      'la última la cerró una persona',
      () =>
        prisma.timeEntry.create({
          data: { staffId, venueId, clockInTime: a(20), clockOutTime: a(24), status: 'CLOCKED_OUT', totalHours: 4 },
        }),
    ],
    [
      'la última la cerró el sistema y es de otro día (no la estira)',
      () =>
        prisma.timeEntry.create({
          data: {
            staffId,
            venueId,
            clockInTime: a(-20),
            clockOutTime: a(-20),
            status: 'CLOCKED_OUT',
            totalHours: 0,
            autoClockOut: true,
            salidaOlvidada: true,
            limiteOlvidada: a(-5),
          },
        }),
    ],
  ])('contesta ENTRADA_NO_ENCONTRADA si %s', async (_caso, preparar) => {
    await preparar()
    const antes = await lasDeAna()
    for (const tipo of ['SALIDA', 'INICIO_DESCANSO', 'FIN_DESCANSO']) {
      const r = await registrar({ tipo, hora: a(27) })
      expect([r.status, r.body.code]).toEqual([404, 'ENTRADA_NO_ENCONTRADA'])
    }
    expect(await lasDeAna()).toEqual(antes)
  })
})

describe('la hora', () => {
  const sinEdad = (hora: Date, relojDeLaCaja: Date) =>
    request(server)
      .post(`/api/v1/mobile/venues/${venueId}/time-clock/registrar`)
      .set('X-Device-Id', APARATO)
      .set('X-Device-Time', String(relojDeLaCaja.getTime()))
      .send({ tipo: 'ENTRADA', llave: randomUUID(), firma, ocurrioAt: hora.toISOString() })

  it('sin edad, corrige el reloj corrido de la caja y dice que es la hora del aparato', async () => {
    const adelantada = 3 * H
    const r = await sinEdad(new Date(a(0).getTime() + adelantada), new Date(Date.now() + adelantada))
    expect(r.status).toBe(201)
    const [ana] = await lasDeAna()
    cercaDe(ana.clockInTime, a(0))
    expect(ana.clockInOrigenHora).toBe('RELOJ_DEL_CELULAR')
  })

  it.each([
    ['tiene más de 7 días', () => new Date(Date.now() - 8 * 24 * H), () => new Date()],
    ['queda en el futuro de su propio reloj (lo movieron)', () => new Date(), () => a(0)],
  ])('si %s, HORA_FUERA_DE_RANGO: nunca se guarda con la hora en que llegó', async (_caso, hora, reloj) => {
    const r = await sinEdad(hora(), reloj())
    expect([r.status, r.body.code]).toEqual([422, 'HORA_FUERA_DE_RANGO'])
    expect(await lasDeAna()).toHaveLength(0)
  })

  it('una salida tocada apenas antes de la hora guardada de su entrada (red lenta) queda en la entrada', async () => {
    const e = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN' } })
    const r = await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: new Date(a(20).getTime() - 10_000) })
    expect([r.status, r.body.hora, r.body.totalHours]).toEqual([201, a(20).toISOString(), 0])
    const tarde = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(25), status: 'CLOCKED_IN' } })
    const antes = await registrar({ tipo: 'SALIDA', timeEntryId: tarde.id, hora: a(24) })
    expect([antes.status, antes.body.code]).toEqual([422, 'SALIDA_ANTES_DE_ENTRADA'])
  })
})

describe('lo que el SERVIDOR no acepta', () => {
  it('ya tiene entrada (la marcó en la PAX): 409 con su hora, y la Salida de hoy sí cierra la de la PAX (r2-A)', async () => {
    const pax = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN' } })
    const r = await registrar({ tipo: 'ENTRADA', hora: a(20.1) })
    expect([r.status, r.body.code, r.body.details]).toEqual([
      409,
      'YA_TIENE_ENTRADA',
      { timeEntryId: pax.id, venueId, clockInTime: a(20).toISOString() },
    ])
    const salida = await registrar({ tipo: 'SALIDA', timeEntryId: pax.id, hora: a(28) })
    expect([salida.status, salida.body.totalHours]).toEqual([201, 8])
  })

  it('ya la cerró una persona: YA_TIENE_SALIDA con la hora en que se cerró; un descanso tampoco entra', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), clockOutTime: a(26), status: 'CLOCKED_OUT', totalHours: 6 },
    })
    for (const tipo of ['SALIDA', 'INICIO_DESCANSO', 'FIN_DESCANSO']) {
      const r = await registrar({ tipo, timeEntryId: e.id, hora: a(25) })
      expect([r.status, r.body.code, r.body.details]).toEqual([409, 'YA_TIENE_SALIDA', { clockOutTime: a(26).toISOString() }])
    }
  })

  it('descansos: sólo se rechaza lo que es antes de la entrada; lo que sobra queda en cero minutos y no cambia la cuenta', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN', breaks: { create: { startTime: a(24), endTime: a(25) } } },
    })
    const registra = async (tipo: string, hora: Date) => {
      const r = await registrar({ timeEntryId: e.id, tipo, hora })
      return r.body.code ?? r.status
    }
    expect(await registra('INICIO_DESCANSO', a(19))).toBe('DESCANSO_ANTES_DE_ENTRADA')
    expect(await registra('FIN_DESCANSO', a(19))).toBe('DESCANSO_ANTES_DE_ENTRADA')
    expect(await registra('FIN_DESCANSO', a(23))).toBe(201) // no estaba en descanso
    expect(await registra('INICIO_DESCANSO', a(24.5))).toBe(201) // ya estaba en descanso
    expect(await registra('FIN_DESCANSO', a(26))).toBe(201) // ya había regresado
    expect((await lasDeAna())[0].status).toBe('CLOCKED_IN')
    await registrar({ timeEntryId: e.id, tipo: 'SALIDA', hora: a(28) })
    expect((await lasDeAna())[0]).toMatchObject({ breakMinutes: 60, status: 'CLOCKED_OUT' })
  })

  it('una llave usada en otra checada no se acepta como repetida', async () => {
    const e = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN' } })
    const llave = randomUUID()
    await registrar({ tipo: 'INICIO_DESCANSO', llave, timeEntryId: e.id, hora: a(24) })
    const otra = await registrar({ tipo: 'INICIO_DESCANSO', llave, llaveEntrada: randomUUID(), hora: a(24) })
    expect([otra.status, otra.body.code]).toEqual([409, 'LLAVE_REUSADA'])
  })

  it('a quien dieron de baja se le acepta lo que trabajó antes, y nada después', async () => {
    await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { active: false } })
    await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { endDate: a(10) } })
    expect((await registrar({ tipo: 'ENTRADA', hora: a(0) })).status).toBe(201)
    const despues = await registrar({ tipo: 'ENTRADA', hora: a(12) })
    expect([despues.status, despues.body.code]).toEqual([409, 'PERSONA_DADA_DE_BAJA'])
    expect(await lasDeAna()).toHaveLength(1)
  })

  it('con el checador apagado no entra la Entrada, y la Salida de quien ya estaba adentro sí', async () => {
    const e = await registrar({ tipo: 'ENTRADA', hora: a(20) })
    await prisma.venueSettings.upsert({
      where: { venueId },
      create: { venueId, attendanceEnabled: false },
      update: { attendanceEnabled: false },
    })
    expect((await registrar({ tipo: 'SALIDA', timeEntryId: e.body.timeEntryId, hora: a(28) })).status).toBe(201)
    const r = await registrar({ tipo: 'ENTRADA', hora: a(29) })
    expect([r.status, r.body.code]).toEqual([403, 'ATTENDANCE_DISABLED'])
  })

  it('un rechazo que no se arregla solo queda en la bitácora; uno que la caja va a reintentar, no', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), clockOutTime: a(26), status: 'CLOCKED_OUT', totalHours: 6 },
    })
    await registrar({ tipo: 'SALIDA', hora: a(27) }) // ENTRADA_NO_ENCONTRADA: la caja la reintenta
    expect(logAction).not.toHaveBeenCalled()
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: a(27) })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TIME_ENTRY_OFFLINE_REJECTED',
        entity: 'TimeEntry',
        staffId,
        venueId,
        data: expect.objectContaining({ tipo: 'SALIDA', razon: 'YA_TIENE_SALIDA' }),
      }),
    )
  })

  it.each([
    [{ tipo: 'OTRA' }],
    [{ tipo: 'ENTRADA', llave: 'no-es-uuid' }],
    [{ tipo: 'SALIDA', timeEntryId: 'c1', llaveEntrada: randomUUID() }],
    [{ tipo: 'ENTRADA', checkInPhoto: 'bm8gZXMgdW5hIGZvdG8=' }],
  ])('400 sin escribir nada: %j', async cuerpo => {
    expect((await registrar(cuerpo)).status).toBe(400)
    expect(await lasDeAna()).toHaveLength(0)
  })
})

describe('la foto de entrada', () => {
  it('se guarda una vez; la misma llave otra vez ni la sube', async () => {
    const fila = { tipo: 'ENTRADA', llave: randomUUID(), checkInPhoto: FOTO, hora: a(20) }
    const uno = await registrar(fila)
    expect([uno.status, uno.body.fotoGuardada]).toEqual([201, true])
    expect((await lasDeAna())[0].checkInPhotoUrl).toMatch(/^private\//)
    const dos = await registrar(fila)
    expect([dos.status, dos.body.repetida, dos.body.fotoGuardada]).toEqual([200, true, true])
    expect(savePrivateFile).toHaveBeenCalledTimes(1)
    expect(deletePrivateFile).not.toHaveBeenCalled()
  })

  it('Codex c1 #6: olvidó la salida de ayer: la entrada de hoy cierra ese turno y sí guarda su foto', async () => {
    await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(0), status: 'CLOCKED_IN' } })
    const hoy = await registrar({ tipo: 'ENTRADA', checkInPhoto: FOTO, hora: a(28) })
    expect([hoy.status, hoy.body.fotoGuardada]).toEqual([201, true])
    expect((await lasDeAna()).map(e => [e.status, !!e.checkInPhotoUrl])).toEqual([
      ['CLOCKED_OUT', false],
      ['CLOCKED_IN', true],
    ])
  })

  it('si el almacén falla la entrada queda sin foto y lo dice; si la entrada no nace, la foto se borra', async () => {
    jest.mocked(savePrivateFile).mockRejectedValueOnce(new Error('sin almacén'))
    const sinFoto = await registrar({ tipo: 'ENTRADA', checkInPhoto: FOTO, hora: a(20) })
    expect([sinFoto.status, sinFoto.body.fotoGuardada]).toEqual([201, false])
    // Ya adentro: ni se sube (la caja reintenta esa fila hasta 48 h).
    jest.mocked(savePrivateFile).mockClear()
    expect((await registrar({ tipo: 'ENTRADA', checkInPhoto: FOTO, hora: a(21) })).body.code).toBe('YA_TIENE_ENTRADA')
    expect(savePrivateFile).not.toHaveBeenCalled()

    await prisma.timeEntry.updateMany({ where: { staffId }, data: { status: 'CLOCKED_OUT', clockOutTime: a(26) } })
    expect((await registrar({ tipo: 'ENTRADA', checkInPhoto: FOTO, hora: a(21) })).body.code).toBe('ENTRADA_SE_ENCIMA')
    expect(savePrivateFile).toHaveBeenCalledTimes(1)
    expect(deletePrivateFile).toHaveBeenCalledTimes(1)
  })
})

describe('dos a la vez', () => {
  it('la fila que sube y la Entrada con PIN de una app vieja: una sola checada abierta', async () => {
    const vieja = () => request(server).post(`/api/v1/mobile/venues/${venueId}/time-clock/clock-in`).send({ pin: PIN })
    for (let i = 0; i < 5; i++) {
      await prisma.timeEntry.deleteMany({ where: { staffId } })
      const [x, y] = await Promise.all([registrar({ tipo: 'ENTRADA' }), vieja()])
      expect([x.status, y.status].filter(s => s === 201)).toHaveLength(1)
      expect(await lasDeAna()).toHaveLength(1)
    }
  })

  it('la misma fila mandada dos veces al mismo tiempo: una checada', async () => {
    const fila = { tipo: 'ENTRADA', llave: randomUUID(), hora: a(20) }
    const [x, y] = await Promise.all([registrar(fila), registrar(fila)])
    expect([x.status, y.status].sort()).toEqual([200, 201])
    expect(x.body.timeEntryId).toBe(y.body.timeEntryId)
    expect(await lasDeAna()).toHaveLength(1)
  })
})

it('Codex c1 #8: la asistencia de toda la organización también dice que la hora es la del aparato, sin confirmar', async () => {
  await registrar({ tipo: 'ENTRADA', hora: a(20), edadMs: undefined })
  await registrar({ tipo: 'SALIDA', hora: a(28) })
  const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(a(20))
  expect(await suBitacora(dia)).toMatchObject({ clockInFromDeviceClock: true, clockOutFromDeviceClock: false })
})

it.each(['INICIO_DESCANSO', 'FIN_DESCANSO'])(
  'Codex c2 #6: si la hora de %s la dijo el aparato, la asistencia lo avisa aunque la entrada y la salida estén confirmadas',
  async cual => {
    const de = { timeEntryId: (await registrar({ tipo: 'ENTRADA', hora: a(20) })).body.timeEntryId }
    const sinEdad = (tipo: string) => (tipo === cual ? { edadMs: undefined } : {})
    await registrar({ ...de, tipo: 'INICIO_DESCANSO', hora: a(24), ...sinEdad('INICIO_DESCANSO') })
    await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(24.5), ...sinEdad('FIN_DESCANSO') })
    await registrar({ ...de, tipo: 'SALIDA', hora: a(28) })
    const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(a(20))
    expect(await suBitacora(dia)).toMatchObject({
      clockInFromDeviceClock: false,
      clockOutFromDeviceClock: false,
      breaksFromDeviceClock: true,
    })
    // Lo que lee la página de Asistencia del panel.
    const { timeEntries } = await getTimeEntries({ venueId, staffId })
    expect(timeEntries[0].breaks.map(b => b.horaDelAparato)).toEqual([true])
  },
)

/**
 * Alguien cierra el turno mientras sube el regreso que la persona marcó sin internet. El cruce se fuerza: la fila de la checada se sostiene
 * hasta que los dos esperan; entra primero el que llegó primero.
 */
describe.each<[string, (id: string, clockInTime: Date) => Promise<unknown>]>([
  ['la salida en la PAX (Codex c2 #2)', () => salirEnLaPax({ venueId, staffId, pin: PIN })],
  [
    'la salida automática (Codex c2 #5)',
    (id, clockInTime) => (new AutoClockOutJob() as any).clockOutEntry({ id, clockInTime, breaks: [] }, 'prueba') as Promise<boolean>,
  ],
])('el regreso que sube y %s, a la vez', (_quien, cierra) => {
  it('el regreso llegó primero: vale su hora y las horas salen de ella', async () => {
    const hace = (h: number) => new Date(Date.now() - h * H)
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: hace(9), status: 'ON_BREAK', breaks: { create: { startTime: hace(5) } } },
    })
    let soltar = () => undefined as void
    const puede = new Promise<void>(r => (soltar = r))
    let avisar = (_pid: number) => undefined as void
    const tomada = new Promise<number>(r => (avisar = r))
    const sosten = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "time_entries" WHERE id = ${e.id} FOR UPDATE`
        avisar(Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid))
        await puede
      },
      { timeout: 30_000 },
    )
    const pid = await tomada
    const regreso = registrar({ timeEntryId: e.id, tipo: 'FIN_DESCANSO', hora: hace(4.5) }).then(r => r)
    const subiendo = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /time_entries/ })
    const cierre = cierra(e.id, e.clockInTime)
    await new Promise(r => setTimeout(r, 300)) // el cierre alcanza a leer y a formarse detrás
    soltar()
    await sosten
    expect(subiendo).not.toBeNull()
    expect((await regreso).status).toBe(201)
    await cierre

    const [ana] = await lasDeAna()
    expect([ana.status, Number(ana.totalHours), ana.breakMinutes]).toEqual(['CLOCKED_OUT', 8.5, 30])
    cercaDe(ana.breaks[0].endTime, hace(4.5))
  })
})
