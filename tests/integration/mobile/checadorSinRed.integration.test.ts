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
import type { Prisma } from '@prisma/client'
import app from '@/app'
import { logAction } from '@/services/dashboard/activity-log.service'
import { AutoClockOutJob } from '@/jobs/auto-clockout.job'
import { corregirDescanso } from '@/services/dashboard/descansoCorregido.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import { deletePrivateFile, savePrivateFile } from '@/services/privateStorage.service'
import { cerrarSalidasOlvidadasDe, corregirSalidaOlvidada, notasDeSalidasNoUsadas } from '@/services/shared/salidaOlvidada'
import { candadoDeLaChecada } from '@/services/tpv/campo/checadaDeCampo.service'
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
/** Iniciar un descanso pide internet: va por la ruta de siempre, con el PIN. */
const iniciaDescanso = (llave?: string) =>
  request(server)
    .post(`/api/v1/mobile/venues/${venueId}/time-clock/break/start`)
    .set({ 'X-Device-Id': APARATO, 'X-Device-Platform': 'ANDROID' })
    .send({ pin: PIN, llave })
/** Un turno de Ana con sus descansos, como los dejaron los aparatos con internet. */
const turno = (datos: Omit<Prisma.TimeEntryUncheckedCreateInput, 'staffId' | 'venueId' | 'breaks'>, ...descansos: [Date, Date?][]) =>
  prisma.timeEntry.create({
    data: {
      staffId,
      venueId,
      status: descansos.some(([, fin]) => !fin) ? 'ON_BREAK' : 'CLOCKED_IN',
      ...datos,
      breaks: { create: descansos.map(([startTime, endTime]) => ({ startTime, endTime })) },
    },
    include: { breaks: true },
  })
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
  it('sólo la recibe un aparato registrado de esa sucursal; a los demás no se les revisa el PIN', async () => {
    const conAparato = await identificar()
    expect(conAparato.status).toBe(200)
    expect(conAparato.body.firma).toEqual(expect.any(String))

    const sinAparato = await identificar({})
    const desconocido = await identificar({ 'X-Device-Id': `otra-${sufijo}`, 'X-Device-Platform': 'ANDROID' })
    for (const r of [sinAparato, desconocido]) {
      expect(r.status).toBe(409)
      expect(r.body.code).toBe('APARATO_SIN_REGISTRAR')
    }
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
  it('completa, hecha sin internet y subida al día siguiente: una checada con sus 9 horas, y repetirla no cambia nada', async () => {
    const llaveEntrada = randomUUID()
    const filas = [
      { tipo: 'ENTRADA', llave: llaveEntrada, hora: a(0) },
      { tipo: 'SALIDA', llave: randomUUID(), llaveEntrada, hora: a(9) },
    ]
    const primera = []
    for (const f of filas) primera.push(await registrar(f))
    expect(primera.map(r => [r.status, r.body.repetida, r.body.code])).toEqual([
      [201, false, undefined],
      [201, false, undefined],
    ])
    expect(primera[1].body.totalHours).toBe(9)

    const [ana, ...demas] = await lasDeAna()
    expect(demas).toHaveLength(0)
    expect(ana).toMatchObject({
      venueId,
      status: 'CLOCKED_OUT',
      breakMinutes: 0,
      clockInOrigenHora: 'RELOJ_ANCLADO',
      autoClockOut: false,
      salidaOlvidada: false,
    })
    expect(Number(ana.totalHours)).toBe(9)
    cercaDe(ana.clockInTime, a(0))
    cercaDe(ana.clockOutTime, a(9))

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
    expect((await iniciaDescanso()).status).toBe(200)
    expect((await lasDeAna())[0].status).toBe('ON_BREAK')
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: id, descanso: (await lasDeAna())[0].breaks[0].id })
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
 * «Regresé» termina el descanso en el que cae su hora, y nada más. Iniciar un descanso pide internet, así que cuando sube el SERVIDOR ya los
 * conoce todos: los mismos toques dan los mismos minutos, suba primero el aparato que suba, y repetir cualquiera no cambia nada.
 */
describe('un «regresé» guardado sin internet', () => {
  /** 9:00 = la entrada, `a(20)`; sale a las 18:00. */
  const alas = (h: number, m = 0, seg = 0) => a(20 + (h - 9) + m / 60 + seg / 3600)
  const cerradoPorElSistema = {
    status: 'CLOCKED_OUT' as const,
    autoClockOut: true,
    salidaOlvidada: true,
    limiteOlvidada: alas(19),
    totalHours: 0,
  }
  const permutaciones = <T>(x: T[]): T[][] =>
    x.length < 2 ? [x] : x.flatMap((t, i) => permutaciones([...x.slice(0, i), ...x.slice(i + 1)]).map(o => [t, ...o]))

  // Dos descansos de verdad de 30 min: 10:00 → 10:30 y 13:00 → 13:30. El primero quedó hasta las 12:59 (volvió a tocar «Terminar» con internet
  // en otro aparato); cada regreso se marcó en dos tablets sin internet, la segunda unos minutos después.
  it.each<[string, Omit<Prisma.TimeEntryUncheckedCreateInput, 'staffId' | 'venueId' | 'breaks'>, Date | undefined, boolean]>([
    ['el turno sigue abierto', { clockInTime: alas(9) }, undefined, true],
    ['el sistema lo cerró en 0 horas', { clockInTime: alas(9), clockOutTime: alas(9), ...cerradoPorElSistema }, alas(13), true],
    ['el sistema lo cerró a media tarde', { clockInTime: alas(9), clockOutTime: alas(13, 10), ...cerradoPorElSistema }, alas(13, 10), true],
    ['el sistema lo cerró con su horario', { clockInTime: alas(9), clockOutTime: alas(18), ...cerradoPorElSistema }, alas(18), true],
    [
      'ya salió, en la PAX',
      { clockInTime: alas(9), clockOutTime: alas(18), status: 'CLOCKED_OUT', totalHours: 1.02, breakMinutes: 479 },
      alas(18),
      false,
    ],
  ])(
    'cuatro regresos en cualquier orden, cada uno dos veces: 60 minutos de descanso si %s',
    async (_caso, datos, finDelSegundo, faltaSalir) => {
      const mal: string[] = []
      for (const orden of permutaciones([alas(10, 30), alas(10, 45), alas(13, 30), alas(13, 40)])) {
        await prisma.timeEntry.deleteMany({ where: { staffId } })
        const e = await turno(datos, [alas(10), alas(12, 59)], [alas(13), finDelSegundo])
        const toques = orden.map(hora => ({ tipo: 'FIN_DESCANSO', llave: randomUUID(), hora, timeEntryId: e.id }))
        const codigos: unknown[] = []
        for (const t of [...toques, ...toques]) {
          const r = await registrar(t)
          if (r.status >= 300) codigos.push(r.body.code)
        }
        if (faltaSalir) await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(18) })
        const [ana] = await lasDeAna()
        const dicho = [ana.breaks.length, ana.breakMinutes, Number(ana.totalHours), ana.status, ...codigos].join(' ')
        if (dicho !== '2 60 8 CLOCKED_OUT') mal.push(`${orden.map(h => h.toISOString().slice(11, 16)).join(' → ')}: ${dicho}`)
      }
      expect(mal).toEqual([])
    },
  )

  // Codex c6 #1. Salió por error a las 12:00 (con el descanso de las 10:00 sin terminar), volvió a entrar y empezó otro descanso a las 13:00,
  // todo con internet. Sin internet, en cajas que no lo saben: dos regresos del primero, uno del segundo que nombra el turno viejo, y la salida.
  it('desde una caja que no sabe de qué turno es: los mismos minutos en cualquier orden', async () => {
    const mal: string[] = []
    let ordenes = 0
    for (const orden of permutaciones([0, 1, 2, 3])) {
      ordenes++
      await prisma.timeEntry.deleteMany({ where: { staffId } })
      const uno = await turno({ clockInTime: alas(9), clockOutTime: alas(12), status: 'CLOCKED_OUT', totalHours: 1, breakMinutes: 120 }, [
        alas(10),
        alas(12),
      ])
      await turno({ clockInTime: alas(12, 0, 20) }, [alas(13)])
      const toques = [
        { tipo: 'FIN_DESCANSO', llave: randomUUID(), hora: alas(10, 30) },
        { tipo: 'FIN_DESCANSO', llave: randomUUID(), hora: alas(10, 45), timeEntryId: uno.id },
        { tipo: 'FIN_DESCANSO', llave: randomUUID(), hora: alas(13, 30), timeEntryId: uno.id },
        { tipo: 'SALIDA', llave: randomUUID(), hora: alas(18) },
      ]
      const codigos: unknown[] = []
      for (const i of [...orden, ...orden]) {
        const r = await registrar(toques[i])
        if (r.status >= 300) codigos.push(r.body.code)
      }
      const dicho = [...(await lasDeAna()).map(e => `${e.status} ${e.breakMinutes} ${Number(e.totalHours)}`), ...codigos].join(' · ')
      if (dicho !== 'CLOCKED_OUT 30 2.5 · CLOCKED_OUT 30 5.49') mal.push(`${orden.join('')}: ${dicho}`)
    }
    expect([ordenes, mal]).toEqual([24, []])
  })

  // Un descanso empezó a segundos del toque y la caja no dice que es ése. Con la hora sola no se sabe cuál fue primero (la hora trae lo que tardó
  // la petición): ni se recorta ni se da por terminado. Lo ve su gerente (Codex c7 #1, c9 #1 y revisión de dirección).
  it.each<[string, [Date, Date?], Date, string | undefined]>([
    ['tocó de más y empezó otro 3 s después, en otra caja', [alas(12, 10, 3), alas(12, 40, 3)], alas(12, 10), undefined],
    ['lo mismo, y la petición tardó 40 s', [alas(12, 10, 3), alas(12, 40, 3)], alas(12, 10, 40), undefined],
    ['lo terminó a los 20 s en otra caja, que no lo sabía', [alas(13)], alas(13, 0, 20), undefined],
    ['la caja se quedó con la llave de otro intento', [alas(13)], alas(13, 0, 20), randomUUID()],
    ['y el inicio se registró después de su regreso', [alas(13, 0, 15)], alas(13, 0, 5), randomUUID()],
  ])('si no se sabe qué descanso terminó, no cambia nada y queda por revisar: %s', async (_caso, suyo, hora, descanso) => {
    const e = await turno({ clockInTime: alas(9) }, [alas(10), alas(10, 30)], suyo)
    const antes = await lasDeAna()
    const r = await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso, hora })
    expect([r.status, r.body.code]).toEqual([409, 'DESCANSO_POR_REVISAR'])
    expect(await lasDeAna()).toEqual(antes)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TIME_ENTRY_OFFLINE_REJECTED',
        entityId: e.id,
        staffId,
        data: expect.objectContaining({ tipo: 'FIN_DESCANSO', razon: 'DESCANSO_POR_REVISAR' }),
      }),
    )
  })

  it('la caja que se quedó con un descanso anterior también termina el de ahora', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(10), alas(10, 30)], [alas(13)])
    const viejo = e.breaks.find(b => b.endTime)!
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: viejo.id, hora: alas(13, 30) })
    const [ana] = await lasDeAna()
    expect(ana.status).toBe('CLOCKED_IN')
    cercaDe(ana.breaks.find(b => b.id !== viejo.id)!.endTime, alas(13, 30))
  })

  it.each([
    ['su id', true],
    ['la llave con que lo pidió, si se quedó sin respuesta (Codex c8 #1)', false],
  ])('un descanso iniciado por error se termina a los segundos: la caja que lo inició dice %s', async (_caso, conId) => {
    const e = await turno({ clockInTime: alas(9) }, [alas(13)])
    const llaveInicio = randomUUID()
    await prisma.timeEntryBreak.update({ where: { id: e.breaks[0].id }, data: { llaveInicio } })
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: conId ? e.breaks[0].id : llaveInicio, hora: alas(13, 0, 5) })
    const [ana] = await lasDeAna()
    expect(ana.status).toBe('CLOCKED_IN')
    cercaDe(ana.breaks[0].endTime, alas(13, 0, 5))
  })

  it('si el regreso llega antes de que se guarde su inicio, no se da por hecho: la caja lo reintenta y entonces sí lo termina', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(10), alas(10, 30)])
    const llaveInicio = randomUUID()
    const fila = { tipo: 'FIN_DESCANSO', llave: randomUUID(), timeEntryId: e.id, descanso: llaveInicio, hora: alas(13, 0, 20) }
    const pronto = await registrar(fila)
    expect([pronto.status, pronto.body.code]).toEqual([404, 'DESCANSO_NO_ENCONTRADO'])
    expect(logAction).not.toHaveBeenCalled() // la caja lo va a reintentar

    await prisma.timeEntryBreak.create({ data: { timeEntryId: e.id, startTime: alas(13, 0, 30), llaveInicio } })
    expect((await registrar(fila)).status).toBe(201)
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(17) })
    const [ana] = await lasDeAna()
    expect([ana.breakMinutes, Number(ana.totalHours)]).toEqual([30, 7.5])
  })

  it('un inicio que nunca llegó no impide terminar el descanso que sí tenía abierto', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(13)])
    expect((await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: randomUUID(), hora: alas(13, 30) })).status).toBe(201)
    cercaDe((await lasDeAna())[0].breaks[0].endTime, alas(13, 30))
  })

  // hz:47a60776:D8. El gerente corrigió el descanso (`corregidoAt`) antes de que subiera el toque que la caja tenía guardado.
  it.each<[string, Date, Date, Partial<Prisma.TimeEntryUncheckedCreateInput>]>([
    ['con el turno abierto', alas(14), alas(14, 30), {}],
    [
      'con el turno ya cerrado',
      alas(14),
      alas(14, 30),
      { clockOutTime: alas(18), status: 'CLOCKED_OUT', totalHours: 8.5, breakMinutes: 30 },
    ],
    ['si le movió el inicio a un minuto del toque', alas(14, 19), alas(14, 45), {}],
    ['si lo quitó (cero minutos)', alas(14), alas(14), {}],
  ])('manda lo que corrigió el gerente, no el regreso guardado: %s', async (_caso, inicio, fin, datos) => {
    const e = await turno({ clockInTime: alas(9), ...datos }, [inicio, fin])
    const llaveInicio = randomUUID()
    await prisma.timeEntryBreak.updateMany({ where: { timeEntryId: e.id }, data: { corregidoAt: alas(15), llaveInicio } })
    const antes = (await lasDeAna())[0]
    for (const descanso of [llaveInicio, undefined]) {
      const r = await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso, hora: alas(14, 20) })
      expect([r.status, r.body.code]).toEqual([201, undefined])
    }
    expect((await lasDeAna())[0]).toEqual(antes)
  })

  it('junta #1: el corregido no se traga el regreso de otro cuyo inicio viene en camino: la caja lo reintenta', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(10), alas(10, 30)])
    await prisma.timeEntryBreak.updateMany({ where: { timeEntryId: e.id }, data: { corregidoAt: alas(11) } })
    const [descanso, llave] = [randomUUID(), randomUUID()]
    const regreso = () => registrar({ tipo: 'FIN_DESCANSO', llave, timeEntryId: e.id, descanso, hora: alas(13, 0, 20) })
    const antes = await regreso()
    expect([antes.status, antes.body.code]).toEqual([404, 'DESCANSO_NO_ENCONTRADO'])
    await prisma.timeEntryBreak.create({ data: { timeEntryId: e.id, startTime: alas(13, 0, 25), llaveInicio: descanso } })
    await prisma.timeEntry.update({ where: { id: e.id }, data: { status: 'ON_BREAK' } })
    expect((await regreso()).status).toBe(201)
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(17) })
    const [ana] = await lasDeAna()
    expect([ana.breakMinutes, Number(ana.totalHours)]).toEqual([30, 7.5])
  })

  it('junta #2: la caja nombra un descanso viejo que el gerente movió a más tarde: el regreso es del que tenía a esa hora', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(16, 15), alas(16, 45)], [alas(13), alas(16)])
    const viejo = e.breaks.find(b => +b.startTime === +alas(16, 15))!
    await prisma.timeEntryBreak.update({ where: { id: viejo.id }, data: { corregidoAt: alas(17) } })
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: viejo.id, hora: alas(13, 30) })
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(18) })
    const [ana] = await lasDeAna()
    expect([ana.breakMinutes, Number(ana.totalHours)]).toEqual([60, 8])
  })

  it('junta r2 #4: uno que el gerente movió a después del toque no tapa al que terminó con ese toque', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(13), alas(13, 30)], [alas(13, 30), alas(14)])
    const [suyo, movido] = [alas(13), alas(13, 30)].map(t => e.breaks.find(b => +b.startTime === +t)!)
    await prisma.timeEntryBreak.update({ where: { id: movido.id }, data: { corregidoAt: alas(15) } })
    expect((await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: suyo.id, hora: alas(13, 28, 40) })).status).toBe(201)
    const [ana] = await lasDeAna()
    cercaDe(ana.breaks.find(b => b.id === suyo.id)!.endTime, alas(13, 28, 40))
    expect(ana.breaks.find(b => b.id === movido.id)!.endTime).toEqual(alas(14))
  })

  it('junta r3 B: el regreso cuyo inicio viene en camino no se va al descanso que el sistema terminó en la mañana', async () => {
    const manana = await turno(
      { clockInTime: alas(8), clockOutTime: alas(12), status: 'CLOCKED_OUT', autoClockOut: true, totalHours: 3.5, breakMinutes: 30 },
      [alas(11, 30), alas(12)],
    )
    const tarde = await turno({ clockInTime: alas(13) })
    const [descanso, llave] = [randomUUID(), randomUUID()]
    const regreso = () => registrar({ tipo: 'FIN_DESCANSO', llave, timeEntryId: tarde.id, descanso, hora: alas(14, 0, 20) })
    const antes = await regreso()
    expect([antes.status, antes.body.code]).toEqual([404, 'DESCANSO_NO_ENCONTRADO'])
    expect((await prisma.timeEntryBreak.findFirstOrThrow({ where: { timeEntryId: manana.id } })).endTime).toEqual(alas(12))
    await prisma.timeEntryBreak.create({ data: { timeEntryId: tarde.id, startTime: alas(14, 0, 25), llaveInicio: descanso } })
    await prisma.timeEntry.update({ where: { id: tarde.id }, data: { status: 'ON_BREAK' } })
    expect((await regreso()).status).toBe(201)
    const { body } = await registrar({ tipo: 'SALIDA', timeEntryId: tarde.id, hora: alas(17) })
    expect(body.totalHours).toBe(4)
  })

  it('un descanso que corrigió el gerente ya no dice que su hora es la del aparato: es la que él puso', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(14), alas(14, 30)])
    await prisma.timeEntryBreak.updateMany({ where: { timeEntryId: e.id }, data: { horaDelAparato: true } })
    const { id: breakId, updatedAt: visto } = await prisma.timeEntryBreak.findFirstOrThrow({ where: { timeEntryId: e.id } })
    const actorStaffId = (
      await prisma.staff.create({ data: { email: `gerente-${randomUUID()}@prueba.local`, firstName: 'Gerente', lastName: 'Prueba' } })
    ).id
    await corregirDescanso({
      venueId,
      timeEntryId: e.id,
      breakId,
      visto,
      despues: { startTime: alas(14), endTime: alas(14, 45) },
      motivo: 'Se le olvidó',
      actorStaffId,
    })
    const [b] = await prisma.timeEntryBreak.findMany({ where: { timeEntryId: e.id } })
    await prisma.activityLog.deleteMany({ where: { staffId: actorStaffId } })
    await prisma.staff.delete({ where: { id: actorStaffId } })
    expect([b.endTime, b.horaDelAparato]).toEqual([alas(14, 45), false])
  })

  it('Codex c9 #2: si el inicio se registró tarde, después de que lo terminó, queda en cero y no abierto', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(13, 0, 30)])
    const llaveInicio = randomUUID()
    await prisma.timeEntryBreak.update({ where: { id: e.breaks[0].id }, data: { llaveInicio } })
    await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: llaveInicio, hora: alas(13, 0, 20) })
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(17) })
    const [ana] = await lasDeAna()
    expect(ana.breaks[0].endTime).toEqual(ana.breaks[0].startTime)
    expect([ana.breakMinutes, Number(ana.totalHours)]).toEqual([0, 8])
  })

  it('si a esa hora no estaba en descanso, contesta bien y no cambia nada (la hora extra ya autorizada sigue valiendo)', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(12, 30), alas(12, 55)], [alas(13)])
    const antes = await lasDeAna()
    // Antes de su primer descanso, y entre los dos: el de las 13:00 empezó después y sigue abierto (Codex c2 #4 y c3 #4).
    for (const hora of [alas(11), alas(12, 57)]) {
      const r = await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, hora })
      expect([r.status, r.body.timeEntryId]).toEqual([201, e.id])
    }
    expect(await lasDeAna()).toEqual(antes)
  })

  it('Codex c4 #3 y Opus #1: el mismo toque que se quedó atorado y llega después no termina el descanso siguiente', async () => {
    const e = await turno({ clockInTime: alas(9) }, [alas(13)])
    const fila = { tipo: 'FIN_DESCANSO', llave: randomUUID(), timeEntryId: e.id }
    await registrar({ ...fila, hora: alas(13, 30) })
    await prisma.timeEntryBreak.create({ data: { timeEntryId: e.id, startTime: alas(16) } })
    await prisma.timeEntry.update({ where: { id: e.id }, data: { status: 'ON_BREAK' } })
    // La petición tardó: el SERVIDOR le calcula una hora más tarde que la del toque.
    const tarde = await registrar({ ...fila, hora: alas(16, 0, 10) })
    expect([tarde.status, tarde.body.repetida]).toEqual([200, true])
    const [ana] = await lasDeAna()
    expect([ana.status, ana.breaks.filter(b => !b.endTime).length]).toEqual(['ON_BREAK', 1])
  })

  it.each(['la Salida de verdad', 'la corrección del gerente'])(
    'Codex c1 #2: un descanso de cero minutos que la persona SÍ terminó no se alarga con %s',
    async conQue => {
      const e = await turno({ clockInTime: a(0) }, [a(4)])
      await elSistemaCierra()
      await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, descanso: e.breaks[0].id, hora: a(4) })
      if (conQue === 'la Salida de verdad') await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: a(9) })
      else await corregirSalidaOlvidada({ venueId, timeEntryId: e.id, clockOutTime: a(9), actorStaffId: 'gerente' })
      const [ana] = await lasDeAna()
      expect([Number(ana.totalHours), ana.breakMinutes]).toEqual([9, 0])
    },
  )

  it.each<[string, Prisma.TimeEntryUncheckedUpdateInput]>([
    ['ya aprobó', { validationStatus: 'APPROVED' }],
    ['ya corrigió', { editedBy: 'gerente' }],
    ['ya aprobó tras cerrarlo el sistema (Codex c5 #1)', { validationStatus: 'APPROVED', autoClockOut: true }],
  ])('no cambia las horas de un turno que el gerente %s: queda por revisar y en la bitácora', async (_caso, revision) => {
    const e = await turno({ clockInTime: alas(9), clockOutTime: alas(18), status: 'CLOCKED_OUT', totalHours: 4 }, [alas(13), alas(18)])
    await prisma.timeEntry.update({ where: { id: e.id }, data: revision })
    const antes = await lasDeAna()
    const r = await registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, hora: alas(13, 30) })
    expect([r.status, r.body.code]).toEqual([409, 'YA_TIENE_SALIDA'])
    expect(await lasDeAna()).toEqual(antes)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'TIME_ENTRY_OFFLINE_REJECTED', entityId: e.id }))
  })

  it.each([
    ['el regreso', 'la salida'],
    ['la salida', 'el regreso'],
  ])('Codex c5 #1: lo que el gerente ya aprobó no se mueve si suben %s y luego %s: la salida queda anotada', async primero => {
    const e = await turno(
      { clockInTime: alas(9), clockOutTime: alas(18), status: 'CLOCKED_OUT', totalHours: 4, breakMinutes: 300, autoClockOut: true },
      [alas(13), alas(18)],
    )
    await prisma.timeEntry.update({ where: { id: e.id }, data: { validationStatus: 'APPROVED' } })
    const regreso = () => registrar({ tipo: 'FIN_DESCANSO', timeEntryId: e.id, hora: alas(13, 30) })
    const salida = () => registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: alas(17) })
    for (const sube of primero === 'el regreso' ? [regreso, salida] : [salida, regreso]) await sube()
    const [ana] = await lasDeAna()
    expect([Number(ana.totalHours), ana.breakMinutes, ana.clockOutTime]).toEqual([4, 300, alas(18)])
    expect([ana.notes, ana.salidaOlvidada]).toEqual([expect.stringContaining('después de que el gerente revisó el turno'), true])
  })
})

describe('iniciar un descanso cuya respuesta se perdió', () => {
  it('Codex c5 #5: el reintento que llega después de su regreso en otra caja no abre otro', async () => {
    await turno({ clockInTime: a(24) })
    const llave = randomUUID()
    const uno = await iniciaDescanso(llave)
    const otraVez = await iniciaDescanso(llave)
    expect([otraVez.status, otraVez.body.timeEntry.activeBreak.id]).toEqual([200, uno.body.timeEntry.activeBreak.id])
    expect((await registrar({ tipo: 'FIN_DESCANSO', descanso: uno.body.timeEntry.activeBreak.id })).status).toBe(201)

    // Rechazo sin código: la hoja relee y dice lo que el SERVIDOR tiene, en vez de «Descanso iniciado» (Codex c6 #3).
    const tarde = await iniciaDescanso(llave)
    expect([tarde.status, tarde.body.message, tarde.body.code]).toEqual([400, 'Ese descanso ya terminó.', undefined])
    const [ana] = await lasDeAna()
    expect([ana.status, ana.breaks.length]).toEqual(['CLOCKED_IN', 1])
    // Otro toque sí empieza otro, y una app vieja (sin llave) sigue como hoy.
    expect((await iniciaDescanso(randomUUID())).status).toBe(200)
    expect((await iniciaDescanso()).status).toBe(400)
  })

  it('una llave que no es un UUID se ignora: empieza como hoy', async () => {
    await turno({ clockInTime: a(24) })
    expect((await iniciaDescanso('x')).status).toBe(200)
    expect((await lasDeAna())[0].breaks).toHaveLength(1)
  })
})

describe('una Salida o un descanso que no nombra su entrada (la caja no la conoce)', () => {
  it('toma la que sigue abierta en esta sucursal, y repetir la misma llave devuelve lo mismo', async () => {
    const abierta = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(20), status: 'CLOCKED_IN' } })
    await prisma.timeEntryBreak.create({ data: { timeEntryId: abierta.id, startTime: a(24) } })
    await registrar({ tipo: 'FIN_DESCANSO', hora: a(25) })
    const llave = randomUUID()
    const uno = await registrar({ tipo: 'SALIDA', llave, hora: a(28) })
    const dos = await registrar({ tipo: 'SALIDA', llave, hora: a(28) })
    expect([uno.status, uno.body.timeEntryId, uno.body.totalHours]).toEqual([201, abierta.id, 7])
    expect([dos.status, dos.body.timeEntryId, dos.body.repetida]).toEqual([200, abierta.id, true])
  })

  // Codex junta r1 #3 y r2 #1 a #3. No se calcula cuánto se enciman: si el gerente ya puso horas ahí o después, la checada que sube tarde
  // espera a que él decida (la caja la reintenta 48 h y luego la enseña «por revisar»).
  describe('el gerente agregó horas antes de que subieran las de verdad', () => {
    const agregada = (clockInTime: Date, clockOutTime: Date, donde = otraId) =>
      prisma.timeEntry.create({
        data: { staffId, venueId: donde, clockInTime, clockOutTime, status: 'CLOCKED_OUT', totalHours: 8, agregadaAMano: true },
      })

    it.each<[string, () => string, [number, number][], number]>([
      ['las mismas horas en otra sucursal', () => otraId, [[20, 28]], 20],
      ['en otra sucursal, y ella entró unos minutos antes', () => otraId, [[20.05, 28]], 20],
      ['en otra sucursal, desde la hora en que ella salió', () => otraId, [[23, 28]], 20],
      [
        'dos turnos seguidos en otra sucursal',
        () => otraId,
        [
          [19, 20],
          [20, 28],
        ],
        20 - 20 / 3600,
      ],
      ['más tarde ese día, en ésta', () => venueId, [[25, 28]], 20],
    ])('%s: su entrada espera, y sube sola si él las quita', async (_caso, donde, tramos, entrada) => {
      for (const [de, hasta] of tramos) await agregada(a(de), a(hasta), donde())
      const toque = { tipo: 'ENTRADA', llave: randomUUID(), hora: a(entrada) } as const
      const r = await registrar(toque)
      expect([r.status, r.body.code]).toEqual([409, 'ENTRADA_SE_ENCIMA'])
      expect(await prisma.timeEntry.count({ where: { staffId, agregadaAMano: false } })).toBe(0)
      await prisma.timeEntry.deleteMany({ where: { staffId, agregadaAMano: true } })
      expect((await registrar(toque)).status).toBe(201)
    })

    it('si las agregó antes de la entrada, las dos cuentan', async () => {
      await agregada(a(20), a(23))
      const { body } = await registrar({ tipo: 'ENTRADA', hora: a(24) })
      const r = await registrar({ tipo: 'SALIDA', timeEntryId: body.timeEntryId, hora: a(28) })
      expect([r.status, r.body.totalHours]).toEqual([201, 4])
    })

    it('si el sistema ya cerró su turno y él agregó en otra sucursal lo que seguía, la salida tardía no se le encima', async () => {
      const e = await turno({
        clockInTime: a(20),
        clockOutTime: a(23),
        status: 'CLOCKED_OUT',
        autoClockOut: true,
        salidaOlvidada: true,
        limiteOlvidada: a(29),
        totalHours: 3,
      })
      await agregada(a(23), a(28))
      const r = await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: a(24) })
      expect([r.status, r.body.code]).toEqual([409, 'SALIDA_SE_ENCIMA'])
      expect((await prisma.timeEntry.findUniqueOrThrow({ where: { id: e.id } })).clockOutTime).toEqual(a(23))
    })
  })

  it('una que agregó el gerente y se rechazó no cuenta: toma la que ella marcó (hz:47a60776:D3)', async () => {
    const suya = await turno({ clockInTime: a(20) })
    const agregada = await turno({
      clockInTime: a(21),
      clockOutTime: a(22),
      status: 'CLOCKED_OUT',
      agregadaAMano: true,
      validationStatus: 'REJECTED',
    })
    const r = await registrar({ tipo: 'SALIDA', hora: a(28) })
    expect([r.status, r.body.timeEntryId]).toEqual([201, suya.id])
    expect((await prisma.timeEntry.findUniqueOrThrow({ where: { id: agregada.id } })).clockOutTime).toEqual(agregada.clockOutTime)
  })

  it('toma la que cerró el sistema si todavía es del mismo turno', async () => {
    await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: a(0), status: 'CLOCKED_IN' } })
    await elSistemaCierra()
    const r = await registrar({ tipo: 'SALIDA', hora: a(8) })
    expect([r.status, r.body.totalHours]).toEqual([201, 8])
  })

  it('Codex c5 #2: si volvió a entrar segundos después, la Salida es del turno que terminaba, no del que empieza', async () => {
    const uno = await turno({
      clockInTime: a(20),
      clockOutTime: a(27.75),
      status: 'CLOCKED_OUT',
      totalHours: 7.75,
      autoClockOut: true,
      limiteOlvidada: a(29),
    })
    const dos = await turno({ clockInTime: new Date(a(28).getTime() + 20_000) })
    const r = await registrar({ tipo: 'SALIDA', hora: new Date(a(28).getTime() - 10_000) })
    expect([r.status, r.body.timeEntryId, r.body.totalHours]).toEqual([201, uno.id, 8])
    expect((await lasDeAna()).map(e => [e.id, e.status])).toEqual([
      [uno.id, 'CLOCKED_OUT'],
      [dos.id, 'CLOCKED_IN'],
    ])
  })

  it('Codex c6 #2: si su turno ya tiene salida, la que no nombra ninguno no cierra el que empezó segundos después', async () => {
    const seg = (s: number) => new Date(a(28).getTime() + s * 1000)
    await turno({ clockInTime: a(20), clockOutTime: seg(0), status: 'CLOCKED_OUT', totalHours: 8 })
    await turno({ clockInTime: seg(5) })
    const antes = await lasDeAna()
    expect((await registrar({ tipo: 'SALIDA', hora: seg(-10) })).body.code).toBe('ENTRADA_NO_ENCONTRADA')
    expect(await lasDeAna()).toEqual(antes)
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
    const r = await registrar({ tipo: 'SALIDA', hora: a(27) })
    expect([r.status, r.body.code]).toEqual([404, 'ENTRADA_NO_ENCONTRADA'])
    // Un regreso no necesita turno, sino descanso: sin ninguno, no hay nada que terminar.
    await registrar({ tipo: 'FIN_DESCANSO', hora: a(27) })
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

  it('ya la cerró una persona: YA_TIENE_SALIDA con la hora en que se cerró', async () => {
    const e = await prisma.timeEntry.create({
      data: { staffId, venueId, clockInTime: a(20), clockOutTime: a(26), status: 'CLOCKED_OUT', totalHours: 6 },
    })
    const r = await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: a(25) })
    expect([r.status, r.body.code, r.body.details]).toEqual([
      409,
      'YA_TIENE_SALIDA',
      { timeEntryId: e.id, clockOutTime: a(26).toISOString() },
    ])
  })

  it('Opus #2: la Entrada tocada segundos después de una Salida por error entra, aunque la Salida haya tardado en llegar', async () => {
    const e = await turno({ clockInTime: a(20) })
    await registrar({ tipo: 'SALIDA', timeEntryId: e.id, hora: new Date(a(25).getTime() + 16_000) }) // tocada a las 25:00:00, tardó 16 s
    const salida = (await lasDeAna())[0].clockOutTime!
    const entrada = await registrar({ tipo: 'ENTRADA', hora: new Date(a(25).getTime() + 8_000) })
    expect([entrada.status, entrada.body.hora]).toEqual([201, salida.toISOString()]) // empieza donde acabó el otro: ningún minuto dos veces
    // Una que sí cae dentro de otro turno se sigue rechazando.
    await registrar({ tipo: 'SALIDA', timeEntryId: entrada.body.timeEntryId, hora: a(28) })
    expect((await registrar({ tipo: 'ENTRADA', hora: a(27) })).body.code).toBe('ENTRADA_SE_ENCIMA')
  })

  it('Codex c5 #3: una Entrada que esperaba en la fila no abre otro turno si todo el turno pasó después de ella', async () => {
    const seg = (s: number) => new Date(a(20).getTime() + s * 1000)
    await turno({ clockInTime: seg(5), clockOutTime: seg(25), status: 'CLOCKED_OUT', totalHours: 0 })
    expect((await registrar({ tipo: 'ENTRADA', hora: seg(-10) })).body.code).toBe('ENTRADA_SE_ENCIMA')
    expect(await lasDeAna()).toHaveLength(1)
  })

  it('Codex c5: la misma jornada marcada en dos cajas sin internet, con segundos de diferencia, no se cuenta dos veces', async () => {
    const b = { tipo: 'ENTRADA', llave: randomUUID(), hora: new Date(a(0).getTime() + 20_000) }
    await registrar(b)
    await elSistemaCierra() // en 0 horas: la entrada de la otra caja es «segundos antes» de ese cierre
    expect((await registrar({ tipo: 'ENTRADA', hora: a(0) })).status).toBe(409)
    expect((await registrar({ tipo: 'SALIDA', llaveEntrada: b.llave, hora: a(8) })).status).toBe(201)
    const suyas = await lasDeAna()
    expect([suyas.length, Number(suyas[0].totalHours)]).toEqual([1, 7.99])
  })

  it('un regreso de antes de la entrada, y uno con la llave de otra checada', async () => {
    const e = await turno({ clockInTime: a(20) }, [a(24)])
    expect((await registrar({ timeEntryId: e.id, tipo: 'FIN_DESCANSO', hora: a(19) })).body.code).toBe('ENTRADA_NO_ENCONTRADA')
    const llave = randomUUID()
    expect((await registrar({ timeEntryId: e.id, tipo: 'FIN_DESCANSO', llave, hora: a(25) })).status).toBe(201)
    const otra = await registrar(
      { tipo: 'FIN_DESCANSO', llave, hora: a(25), firma: (await identificar(undefined, otraId)).body.firma },
      otraId,
    )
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
    [{ tipo: 'INICIO_DESCANSO' }], // pide internet: va por `break/start`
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

  it('Codex c5 #7: su Salida de otra caja entra mientras ésta espera: la entrada nace con su foto', async () => {
    const e = await turno({ clockInTime: a(20) })
    let soltar = () => undefined as void
    const puede = new Promise<void>(r => (soltar = r))
    let avisar = (_pid: number) => undefined as void
    const tomado = new Promise<number>(r => (avisar = r))
    const salida = prisma.$transaction(
      async tx => {
        await candadoDeLaChecada(tx, staffId)
        await tx.timeEntry.update({ where: { id: e.id }, data: { clockOutTime: a(23), status: 'CLOCKED_OUT' } })
        avisar(Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid))
        await puede
      },
      { timeout: 30_000 },
    )
    const pid = await tomado
    const entrada = registrar({ tipo: 'ENTRADA', checkInPhoto: FOTO, hora: a(25) }).then(r => r)
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /pg_advisory/ })).not.toBeNull()
    soltar()
    await salida
    const r = await entrada
    expect([r.status, r.body.fotoGuardada]).toEqual([201, true])
    expect((await lasDeAna())[1].checkInPhotoUrl).toMatch(/^private\//)
  })

  it('Codex c6 #4: si la foto subió y no se pudo ligar, queda anotada; la misma fila otra vez la guarda y la liga', async () => {
    const fila = { tipo: 'ENTRADA', llave: randomUUID(), checkInPhoto: FOTO, hora: a(25) }
    await turno({ clockInTime: a(25), llaveEntrada: fila.llave }) // nació en el intento que no pudo ligarla
    const ligar = jest.spyOn(prisma.timeEntry, 'updateMany').mockRejectedValueOnce(new Error('se cayó la base'))
    expect((await registrar(fila)).status).toBe(500)
    ligar.mockRestore()
    expect([jest.mocked(savePrivateFile).mock.calls.length, jest.mocked(deletePrivateFile).mock.calls.length]).toEqual([1, 0])
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'CLOCK_IN_PHOTO_ORPHANED', staffId, venueId }))

    const otraVez = await registrar(fila)
    expect([otraVez.status, otraVez.body.repetida, otraVez.body.fotoGuardada]).toEqual([200, true, true])
    expect((await lasDeAna()).map(e => e.checkInPhotoUrl)).toEqual([expect.stringMatching(/^private\//)])
  })

  it.each([
    ['ya la había ligado', 0],
    ['la liga un momento después (Codex c8 #2)', 300],
  ])('Codex c7 #2: si se pierde la respuesta de la base y ella %s, la foto no se borra', async (_caso, tarda) => {
    const fila = { tipo: 'ENTRADA', llave: randomUUID(), checkInPhoto: FOTO, hora: a(25) }
    await turno({ clockInTime: a(25), llaveEntrada: fila.llave })
    const deVerdad = prisma.timeEntry.updateMany.bind(prisma.timeEntry)
    let ligada: Promise<unknown> = Promise.resolve()
    const ligar = jest.spyOn(prisma.timeEntry, 'updateMany').mockImplementationOnce((async (args: Prisma.TimeEntryUpdateManyArgs) => {
      ligada = new Promise(r => setTimeout(r, tarda)).then(() => deVerdad(args))
      if (!tarda) await ligada
      throw new Error('se cortó antes de contestar')
    }) as never)
    expect((await registrar(fila)).status).toBe(500)
    ligar.mockRestore()
    await ligada

    expect((await registrar(fila)).body.fotoGuardada).toBe(true)
    expect((await lasDeAna())[0].checkInPhotoUrl).toMatch(/^private\//)
    expect(deletePrivateFile).not.toHaveBeenCalled()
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

it('Codex c2 #6: si la hora de su regreso la dijo el aparato, la asistencia lo avisa aunque la entrada y la salida estén confirmadas', async () => {
  const de = { timeEntryId: (await registrar({ tipo: 'ENTRADA', hora: a(20) })).body.timeEntryId }
  await prisma.timeEntryBreak.create({ data: { ...de, startTime: a(24) } })
  await registrar({ ...de, tipo: 'FIN_DESCANSO', hora: a(24.5), edadMs: undefined })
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
})

/**
 * Alguien cierra el turno mientras sube el regreso que la persona marcó sin internet. El cruce se fuerza: la fila de la checada se sostiene
 * hasta que los dos esperan; entra primero el que llegó primero (el regreso).
 */
describe('el regreso que sube, a la vez que alguien cierra el turno', () => {
  const hace = (h: number) => new Date(Date.now() - h * H)
  const entraPrimeroElRegreso = async <T>(e: { id: string; clockInTime: Date }, cierra: () => Promise<T>): Promise<T> => {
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
    const cierre = cierra()
    await new Promise(r => setTimeout(r, 300)) // el cierre alcanza a leer y a formarse detrás
    soltar()
    await sosten
    expect(subiendo).not.toBeNull()
    expect((await regreso).status).toBe(201)
    return cierre
  }

  it.each<[string, (e: { id: string; clockInTime: Date }) => Promise<unknown>]>([
    ['la salida en la PAX (Codex c2 #2)', () => salirEnLaPax({ venueId, staffId, pin: PIN })],
    [
      'la salida automática (Codex c2 #5)',
      ({ id, clockInTime }) => (new AutoClockOutJob() as any).clockOutEntry({ id, clockInTime, breaks: [] }, 'prueba') as Promise<boolean>,
    ],
  ])('%s: vale la hora del regreso y las horas salen de ella', async (_quien, cierra) => {
    const e = await turno({ clockInTime: hace(9) }, [hace(5)])
    await entraPrimeroElRegreso(e, () => cierra(e))
    const [ana] = await lasDeAna()
    expect([ana.status, Number(ana.totalHours), ana.breakMinutes]).toEqual(['CLOCKED_OUT', 8.5, 30])
    cercaDe(ana.breaks[0].endTime, hace(4.5))
  })

  it('la «salida olvidada» (Codex c4 #5): no la cierra con el descanso que leyó antes; lo relee y la cierra con el bueno', async () => {
    const e = await turno({ clockInTime: hace(9) }, [hace(5), hace(2)]) // el regreso acorta un descanso ya terminado: el estado no cambia
    const pasada = () => prisma.$transaction(tx => cerrarSalidasOlvidadasDe(tx, staffId, new Date(Date.now() + 48 * H), 'JOB'))
    expect(await entraPrimeroElRegreso(e, pasada)).toHaveLength(1)
    cercaDe((await lasDeAna())[0].breaks[0].endTime, hace(4.5))
  })
})

/** hz:47a60776:D2: la PAX y la Nexgo usan la misma puerta. La firma la reciben al entrar con PIN, y llevan fotos y ubicación. */
describe('desde la terminal de cobro', () => {
  const SERIE = `PAX-${sufijo}`
  const GPS = { latitude: 19.4326, longitude: -99.1332, accuracy: 12 }
  const url = (n: string) => `https://firebasestorage.googleapis.com/v0/b/prueba/o/${n}.jpg?alt=media`
  let deLaTerminal: string
  let sesion: string

  beforeAll(async () => {
    await prisma.terminal.create({
      data: { venueId, name: 'PAX', type: 'TPV_ANDROID', serialNumber: SERIE, status: 'ACTIVE', activatedAt: new Date() },
    })
    const r = await request(server).post(`/api/v1/tpv/venues/${venueId}/auth`).send({ pin: PIN, serialNumber: SERIE })
    expect(r.status).toBe(200)
    deLaTerminal = r.body.firmaChecador
    sesion = r.body.accessToken
  })

  it('entrar con PIN trae la firma del checador, de esa persona y esa terminal', () => {
    expect(jwt.decode(deLaTerminal)).toMatchObject({ sub: staffId, venueId, deviceUid: SERIE, type: 'checador-pos' })
  })

  it('una jornada sin internet queda con su hora, sus fotos, su ubicación y por qué faltó una; repetirla no cambia nada', async () => {
    const entrada = { tipo: 'ENTRADA', llave: randomUUID(), firma: deLaTerminal, hora: a(0) }
    const extras = { ...GPS, checkInPhotoUrl: url('selfie'), facadePhotoUrl: url('fachada') }
    const salida = { tipo: 'SALIDA', llave: randomUUID(), firma: deLaTerminal, hora: a(8), llaveEntrada: entrada.llave }
    const alSalir = { ...GPS, checkOutPhotoUrl: url('salida'), depositPhotoUrl: url('deposito'), skipReason: 'No hubo ventas' }
    for (const [checada, status] of [
      [{ ...entrada, ...extras }, 201],
      [{ ...entrada, ...extras }, 200],
      [{ ...salida, ...alSalir }, 201],
      [{ ...salida, ...alSalir }, 200],
    ] as const) {
      expect((await registrar(checada)).status).toBe(status)
    }

    const [ana, ...otras] = await lasDeAna()
    expect(otras).toHaveLength(0)
    cercaDe(ana.clockInTime, a(0))
    cercaDe(ana.clockOutTime, a(8))
    expect(ana).toMatchObject({
      status: 'CLOCKED_OUT',
      checkInPhotoUrl: extras.checkInPhotoUrl,
      facadePhotoUrl: extras.facadePhotoUrl,
      checkOutPhotoUrl: alSalir.checkOutPhotoUrl,
      depositPhotoUrl: alSalir.depositPhotoUrl,
      checkoutSkipReason: 'No hubo ventas',
    })
    expect([ana.clockInLatitude, ana.clockInLongitude, ana.clockOutLatitude, ana.clockOutLongitude].map(Number)).toEqual([
      GPS.latitude,
      GPS.longitude,
      GPS.latitude,
      GPS.longitude,
    ])
  })

  /** Un turno de Ana que el sistema cerró porque nadie marcó la salida: sin horario, en 0 horas. */
  const olvidado = (entrada: Date, limite: Date) =>
    turno({
      clockInTime: entrada,
      clockOutTime: entrada,
      status: 'CLOCKED_OUT',
      totalHours: 0,
      autoClockOut: true,
      salidaOlvidada: true,
      limiteOlvidada: limite,
    })

  it('Codex plan r1 #1: la entrada repetida del mismo turno no abre otro porque el sistema ya lo haya cerrado en 0 horas', async () => {
    const tablet = await registrar({ tipo: 'ENTRADA', hora: a(0) })
    const toque = { tipo: 'ENTRADA', llave: randomUUID(), firma: deLaTerminal, hora: a(0.1) } as const
    expect((await registrar(toque)).body.code).toBe('YA_TIENE_ENTRADA')
    await prisma.timeEntry.delete({ where: { id: tablet.body.timeEntryId } })
    const suyo = await olvidado(a(0), a(20))

    // El reintento de esa fila, y la primera vez que llega otra que esperaba en la terminal.
    for (const llave of [toque.llave, randomUUID()]) {
      const r = await registrar({ ...toque, llave })
      expect([r.status, r.body.code, r.body.details?.timeEntryId]).toEqual([409, 'YA_TIENE_ENTRADA', suyo.id])
    }
    expect(await lasDeAna()).toHaveLength(1)
    // Su salida real corrige ese turno, y la entrada del día siguiente sí abre el suyo.
    expect((await registrar({ tipo: 'SALIDA', firma: deLaTerminal, timeEntryId: suyo.id, hora: a(8) })).body.totalHours).toBe(8)
    expect((await registrar({ tipo: 'ENTRADA', firma: deLaTerminal, hora: a(24) })).status).toBe(201)
  })

  it('Codex código r2 #3: la entrada que se repite dice si su turno ya terminó, para que la terminal no lo dé por abierto', async () => {
    const toque = { tipo: 'ENTRADA', llave: randomUUID(), firma: deLaTerminal, hora: a(0) } as const
    await registrar(toque)
    const abierta = await registrar(toque)
    expect([abierta.status, abierta.body.repetida, abierta.body.yaTerminada]).toEqual([200, true, undefined])
    await registrar({ tipo: 'SALIDA', firma: deLaTerminal, llaveEntrada: toque.llave, hora: a(8) })
    const cerrada = await registrar(toque)
    expect([cerrada.status, cerrada.body.repetida, cerrada.body.yaTerminada]).toEqual([200, true, true])
  })

  it('Codex dirección r2: la lectura dice qué toque abrió cada turno, abierto o cerrado, a la terminal y a la tablet', async () => {
    const llave = randomUUID()
    const enLaTerminal = async () =>
      (
        await request(server)
          .get(`/api/v1/tpv/venues/${venueId}/staff/${staffId}/time-entries?limit=10`)
          .set('Authorization', `Bearer ${sesion}`)
      ).body.data
    await registrar({ tipo: 'ENTRADA', llave, firma: deLaTerminal, hora: a(28) })
    expect(await enLaTerminal()).toMatchObject([{ status: 'CLOCKED_IN', llaveEntrada: llave }])
    expect((await identificar()).body).toMatchObject({ currentEntry: { llaveEntrada: llave }, lastEntry: null })
    await registrar({ tipo: 'SALIDA', firma: deLaTerminal, llaveEntrada: llave, hora: a(29) })
    expect(await enLaTerminal()).toMatchObject([{ status: 'CLOCKED_OUT', llaveEntrada: llave }])
    expect((await identificar()).body).toMatchObject({ currentEntry: null, lastEntry: { llaveEntrada: llave } })
  })

  it('Codex código r3 #5: YA_TIENE_SALIDA dice de qué turno habla aunque la salida sólo nombre la llave de su entrada', async () => {
    const llaveEntrada = randomUUID()
    const { timeEntryId } = (await registrar({ tipo: 'ENTRADA', llave: llaveEntrada, firma: deLaTerminal, hora: a(0) })).body
    await registrar({ tipo: 'SALIDA', firma: deLaTerminal, llaveEntrada, hora: a(8) }) // en la tablet
    const otra = await registrar({ tipo: 'SALIDA', firma: deLaTerminal, llaveEntrada, hora: a(9) })
    expect([otra.status, otra.body.code, otra.body.details.timeEntryId]).toEqual([409, 'YA_TIENE_SALIDA', timeEntryId])
  })

  it('Codex código r11 #1: una salida que nombra un turno ya cerrado nunca cierra otro, aunque haya uno abierto', async () => {
    const ayer = (await registrar({ tipo: 'ENTRADA', firma: deLaTerminal, hora: a(0) })).body.timeEntryId
    await registrar({ tipo: 'SALIDA', timeEntryId: ayer, hora: a(8) }) // en la tablet
    const hoy = (await registrar({ tipo: 'ENTRADA', firma: deLaTerminal, hora: a(23) })).body.timeEntryId

    const r = await registrar({ tipo: 'SALIDA', firma: deLaTerminal, timeEntryId: ayer, hora: a(24) })
    expect([r.status, r.body.code]).toEqual([409, 'YA_TIENE_SALIDA'])
    expect((await lasDeAna()).map(e => [e.id, e.status])).toEqual([
      [ayer, 'CLOCKED_OUT'],
      [hoy, 'CLOCKED_IN'],
    ])
  })

  /** La terminal enseñaba el turno de la mañana, que ya terminó en la tablet, y la persona tocó ahí Entrada y Salida (dirección r4).
   *  Todo pasó en las últimas 11 horas: antes de 12, el sistema no da ningún turno por olvidado. */
  describe('una salida con los dos datos: el turno que enseñaba la terminal y la entrada que tocó ahí justo antes', () => {
    const DE_ANTES = randomUUID()
    const entrada = { tipo: 'ENTRADA', llave: DE_ANTES, hora: a(24) } as const
    const salida = { tipo: 'SALIDA', llave: randomUUID(), entradaDeAntes: DE_ANTES, hora: a(29) } as const
    let manana: string
    const enTerminal = (c: Checada, llave = c.llave) => registrar({ ...c, llave, firma: deLaTerminal })
    const horas = async () => (await lasDeAna()).map(e => [e.status, Number(e.totalHours)])

    beforeEach(async () => {
      await prisma.activityLog.deleteMany({ where: { staffId } }) // las llaves son las mismas en cada prueba
      manana = (await registrar({ tipo: 'ENTRADA', hora: a(20) })).body.timeEntryId
    })

    it('es de su entrada aunque ésa nunca haya chocado, y repetirla contesta lo mismo', async () => {
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) })
      const tarde = (await enTerminal(entrada)).body.timeEntryId
      const primera = await enTerminal({ ...salida, timeEntryId: manana })
      expect([primera.status, primera.body.timeEntryId, primera.body.totalHours]).toEqual([201, tarde, 5])
      const otraVez = await enTerminal({ ...salida, timeEntryId: manana })
      expect([otraVez.status, otraVez.body.timeEntryId, otraVez.body.repetida]).toEqual([200, tarde, true])
      expect(await horas()).toEqual([
        ['CLOCKED_OUT', 3],
        ['CLOCKED_OUT', 5],
      ])
    })

    it('si su entrada todavía no llega y el de la mañana ya terminó, se reintenta sin tocar nada', async () => {
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) })
      const antes = await enTerminal({ ...salida, timeEntryId: manana })
      expect([antes.status, antes.body.code]).toEqual([404, 'ENTRADA_NO_ENCONTRADA'])
      expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'TIME_ENTRY_OFFLINE_REJECTED' }))
      const tarde = (await enTerminal(entrada)).body.timeEntryId
      expect((await enTerminal({ ...salida, timeEntryId: manana })).body.timeEntryId).toBe(tarde)
    })

    it('si el de la mañana sigue abierto, su entrada era repetida: lo cierra', async () => {
      expect((await enTerminal(entrada)).body.code).toBe('YA_TIENE_ENTRADA')
      expect((await enTerminal({ ...salida, timeEntryId: manana })).body).toMatchObject({ timeEntryId: manana, totalHours: 9 })
      expect((await enTerminal(entrada)).body.code).toBe('ENTRADA_REPETIDA')
      expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'TIME_ENTRY_OFFLINE_REJECTED' })) // ya la anotó su salida
      expect(await horas()).toEqual([['CLOCKED_OUT', 9]])
    })

    it.each([
      ['58 s antes', -58_000],
      ['2 s antes', -2000],
    ])('Codex r18 #1: una entrada por error en OTRO aparato, %s de su salida, no abre otro turno', async (_cuanto, ms) => {
      const suSalida = await enTerminal({ ...salida, timeEntryId: manana })
      const r = await registrar({ tipo: 'ENTRADA', hora: new Date(new Date(suSalida.body.hora).getTime() + ms) })
      expect([r.status, r.body.code]).toEqual([409, 'ENTRADA_SE_ENCIMA'])
      expect(await horas()).toEqual([['CLOCKED_OUT', 9]])
    })

    it('Codex r17 #2: con dos entradas y dos salidas, la que cierra el turno anota las dos, y ninguna abre otro cuando se reintente', async () => {
      const [K1, K2, S1, S2] = [0, 1, 2, 3].map(() => randomUUID())
      const antes = (s: number) => new Date(salida.hora.getTime() - s * 1000)
      const entradas = [
        { tipo: 'ENTRADA', llave: K1, hora: antes(40) },
        { tipo: 'ENTRADA', llave: K2, hora: antes(30) },
      ]
      for (const e of entradas) expect((await enTerminal(e)).body.code).toBe('YA_TIENE_ENTRADA')
      const cierra = await enTerminal({ tipo: 'SALIDA', llave: S2, hora: antes(0), entradasSinConfirmar: [K1, K2] })
      expect(cierra.body).toMatchObject({ timeEntryId: manana, totalHours: 9 })
      for (const e of entradas) {
        const r = await enTerminal(e)
        expect([r.status, r.body.code, r.body.details.timeEntryId]).toEqual([409, 'ENTRADA_REPETIDA', manana])
      }
      expect((await enTerminal({ tipo: 'SALIDA', llave: S1, hora: antes(20), llaveEntrada: K2 })).status).toBe(404)
      expect(await horas()).toEqual([['CLOCKED_OUT', 9]])
    })

    it('ni aunque mientras tanto ya tenga abierto otro turno', async () => {
      await enTerminal(entrada)
      await enTerminal({ ...salida, timeEntryId: manana })
      await registrar({ tipo: 'ENTRADA', hora: a(29.5) })
      expect((await enTerminal(entrada)).body.code).toBe('ENTRADA_REPETIDA')
    })

    it('Codex r17 #1: la que sí entró, porque su primera petición llegó tarde, no se anota: repetirla lo confirma', async () => {
      expect((await enTerminal(entrada)).body.code).toBe('YA_TIENE_ENTRADA')
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) }) // en la tablet
      const suya = (await enTerminal(entrada)).body.timeEntryId
      await enTerminal({ ...salida, timeEntryId: manana, entradasSinConfirmar: [DE_ANTES] })
      const otraVez = await enTerminal(entrada)
      expect([otraVez.status, otraVez.body]).toEqual([
        200,
        expect.objectContaining({ timeEntryId: suya, repetida: true, yaTerminada: true }),
      ])
      expect(await prisma.activityLog.count({ where: { staffId, action: 'TIME_ENTRY_OFFLINE_REJECTED' } })).toBe(0)
    })

    it('la de un turno anterior al que cerró esa salida no era repetida: se dice que hay otro después', async () => {
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) })
      const tarde = (await registrar({ tipo: 'ENTRADA', hora: a(26) })).body.timeEntryId // en la tablet
      expect((await enTerminal(entrada)).body.code).toBe('YA_TIENE_ENTRADA')
      await enTerminal({ ...salida, entradaDeAntes: undefined, timeEntryId: tarde, entradasSinConfirmar: [DE_ANTES] })
      expect((await enTerminal(entrada)).body.code).toBe('ENTRADA_SE_ENCIMA')
      expect(await horas()).toHaveLength(2)
    })

    it.each([
      ['a los segundos de su entrada', -20_000],
      ['y la petición de su entrada tardó más que la de la salida', 5_000],
      ['y la terminal, con la hora adelantada, se reinició antes de repetir su entrada (Codex r14 #5)', 140_000],
    ])('Codex dirección r4 #1: si marcó la salida %s, la repetida no abre otro turno después de haber salido', async (_caso, ms) => {
      const repetida = { ...entrada, hora: new Date(salida.hora.getTime() + ms) }
      expect((await enTerminal({ ...repetida, hora: a(28) })).body.code).toBe('YA_TIENE_ENTRADA')
      expect((await enTerminal({ ...salida, timeEntryId: manana })).body.timeEntryId).toBe(manana)
      const otraVez = await enTerminal(repetida)
      expect([otraVez.status, otraVez.body.code]).toEqual([409, 'ENTRADA_REPETIDA'])
      expect(await horas()).toEqual([['CLOCKED_OUT', 9]])
      // Otra entrada, tocada después de esa salida, sí es de otro turno.
      expect((await enTerminal({ ...repetida, llave: randomUUID() })).status).toBe(201)
    })

    it('Codex r15 #2: ni aunque mientras tanto haya trabajado otro turno en la tablet', async () => {
      const repetida = { ...entrada, hora: new Date(salida.hora.getTime() + 140_000) }
      expect((await enTerminal({ ...repetida, hora: a(28) })).body.code).toBe('YA_TIENE_ENTRADA')
      await enTerminal({ ...salida, timeEntryId: manana })
      const otro = (await registrar({ tipo: 'ENTRADA', hora: new Date(salida.hora.getTime() + 60_000) })).body.timeEntryId
      await registrar({ tipo: 'SALIDA', timeEntryId: otro, hora: new Date(salida.hora.getTime() + 120_000) })
      const otraVez = await enTerminal(repetida)
      expect([otraVez.status, otraVez.body.code, otraVez.body.details.timeEntryId]).toEqual([409, 'ENTRADA_REPETIDA', manana])
      expect(await horas()).toHaveLength(2)
    })

    it('si el turno que enseñaba empezó después, es de ése y no de la entrada de antes', async () => {
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) })
      const suya = (await enTerminal(entrada)).body.timeEntryId
      await registrar({ tipo: 'SALIDA', timeEntryId: suya, hora: a(25) }) // en la tablet, y ahí volvió a entrar
      const tarde = (await registrar({ tipo: 'ENTRADA', hora: a(26) })).body.timeEntryId
      expect((await enTerminal({ ...salida, timeEntryId: tarde })).body).toMatchObject({ timeEntryId: tarde, totalHours: 3 })
      expect(await horas()).toEqual([
        ['CLOCKED_OUT', 3],
        ['CLOCKED_OUT', 1],
        ['CLOCKED_OUT', 3],
      ])
    })

    it('si los dos ya terminaron, dice que ya tiene salida, del último', async () => {
      await registrar({ tipo: 'SALIDA', timeEntryId: manana, hora: a(23) })
      const suya = (await enTerminal(entrada)).body.timeEntryId
      await registrar({ tipo: 'SALIDA', timeEntryId: suya, hora: a(25) })
      const r = await enTerminal({ ...salida, timeEntryId: manana })
      expect([r.status, r.body.code, r.body.details.timeEntryId]).toEqual([409, 'YA_TIENE_SALIDA', suya])
    })

    it('si el de la mañana lo cerró el sistema: del mismo día, lo corrige; de otro día, espera a su entrada', async () => {
      await prisma.timeEntry.deleteMany({ where: { staffId } })
      const suyo = await olvidado(a(0), a(12))
      const tarde = await enTerminal({ ...salida, timeEntryId: suyo.id, hora: a(20) })
      expect([tarde.status, tarde.body.code]).toEqual([404, 'ENTRADA_NO_ENCONTRADA'])
      expect((await lasDeAna())[0].notes).toBeNull()
      expect((await enTerminal({ ...salida, timeEntryId: suyo.id, hora: a(8) })).body).toMatchObject({
        timeEntryId: suyo.id,
        totalHours: 8,
      })
    })
  })

  it('la entrada del día siguiente entra aunque nadie haya marcado la salida de ayer', async () => {
    await olvidado(a(0), a(20))
    expect((await registrar({ tipo: 'ENTRADA', firma: deLaTerminal, hora: a(24) })).status).toBe(201)
  })

  it.each([
    ['la terminal', () => deLaTerminal, 'PAX', 'Salida de la PAX'],
    ['la tablet', () => firma, 'POS', 'Salida del POS'],
  ])('Codex plan r1 #7: una salida tardía que no se usó dice que la mandó %s, no el celular', async (_caso, conFirma, origen, dice) => {
    const e = await olvidado(a(0), a(12))
    const r = await registrar({ tipo: 'SALIDA', firma: conFirma(), timeEntryId: e.id, hora: a(20) })
    expect([r.status, r.body.salidaNoUsada]).toEqual([201, true])
    expect((await lasDeAna())[0].notes).toContain(dice)
    const { data } = await prisma.activityLog.findFirstOrThrow({
      where: { venueId, entityId: e.id, action: 'TIME_ENTRY_LATE_CLOCKOUT_NOT_USED' },
    })
    expect(data).toMatchObject({ origen, salidaRecibida: expect.any(String) })
    expect(data).not.toHaveProperty('salidaDelCelular')
    // Lo que lee su gerente en la bitácora.
    expect((await notasDeSalidasNoUsadas([{ id: e.id, venueId, timezone: null }])).get(e.id)).toMatch(new RegExp(`^${dice} a las`))
  })

  it.each(['private/dev/attendance/otra/foto.jpg', 'no es una dirección'])(
    'una foto que no es una dirección se rechaza: %s',
    async foto => {
      expect((await registrar({ tipo: 'ENTRADA', firma: deLaTerminal, checkInPhotoUrl: foto })).status).toBe(400)
      expect(await lasDeAna()).toHaveLength(0)
    },
  )
})
