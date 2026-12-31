/**
 * La comida del promotor (hz:c2377907) por la RUTA real y contra Postgres REAL: una por turno, 45 minutos a lo más, y lo que ve nómina al final.
 * Lo que el unit no puede probar: los candados (dos a la vez), que el renglón y los toques digan lo mismo, y las salidas que marca otro aparato.
 *
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern "tpv/comidaDeCampo" --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import { formatInTimeZone } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import { AutoClockOutJob } from '@/jobs/auto-clockout.job'
import { corregirDescanso } from '@/services/dashboard/descansoCorregido.service'
import { clockOut as salirEnElPos, startBreak } from '@/services/mobile/time-entry.mobile.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import { aplicarEnvio, efectoYaHecho } from '@/services/tpv/campo/celular/envioDeCampo'
import { registrarInicioDeComida } from '@/services/tpv/campo/comidaDeCampo.service'
import { clockOut as salirEnLaPax, getTimeEntries } from '@/services/tpv/time-entry.tpv.service'
import prisma from '@/utils/prismaClient'
import { crearCelularConSesion } from '../../helpers/celularDeCampo'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const PIN = String(100000 + Math.floor(Math.random() * 899999))
const MIN = 60_000
const H = 60 * MIN
let server: Server
let orgId: string
let venueId: string
let otraId: string
let staffId: string
let gerenteId: string
let token: string

/** «Las 9:00 de ayer»: `a(5)` = las 14:00, y `a(5, 45)` = las 14:45. */
const base = new Date(Math.floor((Date.now() - 30 * H) / H) * H)
const a = (horas: number, minutos = 0) => new Date(+base + horas * H + minutos * MIN)
const hace = (minutos: number) => new Date(Date.now() - minutos * MIN)

const mandar = (ruta: string, hora: Date, mas: Record<string, unknown> = {}) =>
  request(server)
    .post(`/api/v1/tpv/campo/venues/${venueId}/checadas/${ruta}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ llave: randomUUID(), ocurrioAt: hora.toISOString(), origenHora: 'RELOJ_ANCLADO', ...mas })
const entrar = async (hora: Date) => {
  const r = await mandar('entrada', hora)
  expect(r.status).toBe(201)
  return r.body.timeEntryId as string
}
const comer = (timeEntryId: string, hora: Date, llave: string = randomUUID()) => mandar('comida/inicio', hora, { llave, timeEntryId })
const suTurno = async (id: string) => {
  const t = await prisma.timeEntry.findUniqueOrThrow({ where: { id }, include: { breaks: { orderBy: { startTime: 'asc' } } } })
  return { estado: t.status, minutos: t.breakMinutes, horas: Number(t.totalHours), comidas: t.breaks.map(b => [b.startTime, b.endTime]) }
}
const toques = () => prisma.toqueDeDescanso.findMany({ where: { staffId }, orderBy: { hora: 'asc' } })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: `Comida ${sufijo}`, email: `comida-${sufijo}@example.test`, phone: '5500000000' } })
  ).id
  const sucursal = async (cual: string) =>
    (await prisma.venue.create({ data: { organizationId: orgId, name: `Comida ${cual} ${sufijo}`, slug: `comida-${cual}-${sufijo}` } })).id
  venueId = await sucursal('a')
  otraId = await sucursal('b')
  const persona = async (nombre: string, role: 'CASHIER' | 'MANAGER', pin?: string) =>
    (
      await prisma.staff.create({
        data: {
          email: `comida-${nombre}-${sufijo}@example.test`,
          firstName: nombre,
          lastName: 'Comida',
          organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role, active: true, pin } },
        },
      })
    ).id
  staffId = await persona('promotor', 'CASHIER', PIN)
  gerenteId = await persona('gerente', 'MANAGER')
  token = (await crearCelularConSesion({ staffId, organizationId: orgId, venueId, role: 'CASHIER' })).token
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

const sinChecadas = async () => {
  if (!staffId) throw new Error('La preparación no creó al promotor de prueba')
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.toqueDeDescanso.deleteMany({ where: { staffId } })
}
beforeEach(sinChecadas)

afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  if (!orgId) return
  const [personas, sucursales] = [
    [staffId, gerenteId],
    [venueId, otraId],
  ]
  await prisma.timeEntry.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.toqueDeDescanso.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.celularDeCampo.deleteMany({ where: { organizationId: orgId } })
  await prisma.refreshGrant.deleteMany({ where: { session: { staffId: { in: personas } } } })
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.organizationAttendanceConfig.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.venueSettings.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.venue.deleteMany({ where: { id: { in: sucursales } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('lo que ve nómina', () => {
  it('no marca el fin: se cierra sola a los 45 minutos, con su ubicación, y nunca dice «en descanso»', async () => {
    const id = await entrar(a(0))
    const llave = randomUUID()
    const r = await mandar('comida/inicio', a(5), {
      llave,
      timeEntryId: id,
      latitude: 20.5,
      longitude: -100.3,
      accuracy: 12,
      ubicacionFalsa: true,
    })
    expect([r.status, r.body]).toEqual([201, { timeEntryId: id, repetida: false, hora: a(5).toISOString() }])
    expect(await suTurno(id)).toMatchObject({ estado: 'CLOCKED_IN', comidas: [[a(5), a(5, 45)]] })

    expect((await mandar('salida', a(9), { timeEntryId: id })).status).toBe(200)
    expect(await suTurno(id)).toEqual({ estado: 'CLOCKED_OUT', minutos: 45, horas: 8.25, comidas: [[a(5), a(5, 45)]] })
    // Uno solo: el tope no se guarda como si ella hubiera marcado su regreso.
    expect(await toques()).toEqual([
      expect.objectContaining({
        llave,
        tipo: 'INICIO',
        tope: a(5, 45),
        latitude: 20.5,
        longitude: -100.3,
        accuracy: 12,
        ubicacionFalsa: true,
      }),
    ])
  })

  it('la termina a los 30: cuentan 30, y al salir hay dos toques y no tres', async () => {
    const id = await entrar(a(0))
    const llaveInicio = randomUUID()
    await comer(id, a(5), llaveInicio)
    const fin = await mandar('comida/fin', a(5, 30), { llaveInicio })
    expect([fin.status, fin.body.timeEntryId]).toEqual([201, id])
    await mandar('salida', a(9), { timeEntryId: id })
    expect(await suTurno(id)).toMatchObject({ minutos: 30, horas: 8.5, comidas: [[a(5), a(5, 30)]] })
    expect((await toques()).map(t => t.tipo)).toEqual(['INICIO', 'REGRESO'])
  })

  it('un fin que sube con más de 45 minutos guarda su hora y la comida se queda en 45', async () => {
    const id = await entrar(a(0))
    const llaveInicio = randomUUID()
    await comer(id, a(5), llaveInicio)
    expect((await mandar('comida/fin', a(6), { llaveInicio })).status).toBe(201)
    expect((await suTurno(id)).comidas).toEqual([[a(5), a(5, 45)]])
    expect((await toques()).map(t => t.hora)).toEqual([a(5), a(6)])
  })

  it('sale en plena comida: acaba a esa hora', async () => {
    const id = await entrar(a(0))
    await comer(id, a(5))
    await mandar('salida', a(5, 20), { timeEntryId: id })
    expect(await suTurno(id)).toMatchObject({ minutos: 20, horas: 5, comidas: [[a(5), a(5, 20)]] })
  })

  it('todo sin señal y sube en desorden: el inicio después de la salida da lo mismo', async () => {
    const id = await entrar(a(0))
    await mandar('salida', a(9), { timeEntryId: id })
    const [llaveInicio, llave] = [randomUUID(), randomUUID()]
    // El celular no manda el fin antes que su inicio; si pasara, espera.
    const antes = await mandar('comida/fin', a(5, 40), { llave, llaveInicio })
    expect([antes.status, antes.body.code]).toEqual([404, 'COMIDA_NO_ENCONTRADA'])
    expect((await comer(id, a(5), llaveInicio)).status).toBe(201)
    expect((await mandar('comida/fin', a(5, 40), { llave, llaveInicio })).status).toBe(201)
    expect(await suTurno(id)).toMatchObject({ minutos: 40, comidas: [[a(5), a(5, 40)]] })
  })

  it('el sistema lo cerró en 0 horas, sube la comida y después la salida real: 45 minutos', async () => {
    const id = await entrar(a(0))
    await prisma.timeEntry.update({
      where: { id },
      data: { clockOutTime: a(0), status: 'CLOCKED_OUT', totalHours: 0, autoClockOut: true, salidaOlvidada: true, limiteOlvidada: a(14) },
    })
    expect((await comer(id, a(5))).status).toBe(201)
    expect(await suTurno(id)).toMatchObject({ minutos: 0, horas: 0, comidas: [[a(5), a(5, 45)]] })
    expect((await mandar('salida', a(9), { timeEntryId: id })).status).toBe(200)
    expect(await suTurno(id)).toMatchObject({ minutos: 45, horas: 8.25, comidas: [[a(5), a(5, 45)]] })
  })
})

describe('otro aparato mientras come', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['la terminal', () => salirEnLaPax({ venueId, staffId, pin: PIN } as never)],
    ['el POS', () => salirEnElPos({ venueId, pin: PIN } as never)],
    [
      'el cierre automático',
      async () => {
        const e = await prisma.timeEntry.findFirstOrThrow({ where: { staffId } })
        return (new AutoClockOutJob() as any).clockOutEntry(e, 'prueba')
      },
    ],
  ])('%s marca su salida: la comida acaba con ella', async (_n, salir) => {
    const id = await entrar(hace(120))
    await comer(id, hace(10))
    await salir()
    const t = await prisma.timeEntry.findUniqueOrThrow({ where: { id }, include: { breaks: true } })
    expect(t.clockOutTime).not.toBeNull()
    expect(t.breaks.map(b => b.endTime)).toEqual([t.clockOutTime])
    expect(t.breakMinutes).toBe(10)
  })

  it('empieza un descanso normal en la tablet: los minutos no se cuentan dos veces', async () => {
    const id = await entrar(hace(120))
    await comer(id, hace(20))
    await startBreak(venueId, PIN)
    expect((await suTurno(id)).estado).toBe('ON_BREAK')
    await mandar('salida', new Date(), { timeEntryId: id })
    const t = await suTurno(id)
    expect(t.minutos).toBe(20)
    expect(+t.comidas[0][1]!).toBe(+t.comidas[1][0]!)
  })

  it('termina la comida después de haber salido en la terminal: se acepta y nada cambia', async () => {
    const id = await entrar(hace(120))
    const llaveInicio = randomUUID()
    await comer(id, hace(10), llaveInicio)
    await salirEnLaPax({ venueId, staffId, pin: PIN } as never)
    const antes = await suTurno(id)
    const r = await mandar('comida/fin', new Date(), { llaveInicio })
    expect([r.status, r.body.timeEntryId]).toEqual([201, id])
    expect(await suTurno(id)).toEqual(antes)
  })

  it('el gerente la corrige: queda lo suyo, suba lo que suba', async () => {
    const id = await entrar(a(0))
    const llaveInicio = randomUUID()
    await comer(id, a(5), llaveInicio)
    const b = await prisma.timeEntryBreak.findFirstOrThrow({ where: { timeEntryId: id } })
    await corregirDescanso({
      venueId,
      timeEntryId: id,
      breakId: b.id,
      visto: b.updatedAt,
      despues: { startTime: a(5), endTime: a(6) },
      motivo: 'Comió una hora',
      actorStaffId: gerenteId,
    } as never)
    await mandar('comida/fin', a(5, 30), { llaveInicio })
    await mandar('salida', a(9), { timeEntryId: id })
    expect(await suTurno(id)).toMatchObject({ minutos: 60, comidas: [[a(5), a(6)]] })
  })
})

describe('una por turno', () => {
  it('la que el gerente corrió a la hora del turno siguiente no le quita la de ese turno', async () => {
    const id = await entrar(a(0))
    await comer(id, a(3))
    const b = await prisma.timeEntryBreak.findFirstOrThrow({ where: { timeEntryId: id } })
    await corregirDescanso({
      venueId,
      timeEntryId: id,
      breakId: b.id,
      visto: b.updatedAt,
      despues: { startTime: a(8), endTime: a(8, 30) },
      motivo: 'Comió después',
      actorStaffId: gerenteId,
    })
    await mandar('salida', a(5), { timeEntryId: id })
    const otro = await entrar(a(6))
    expect((await comer(otro, a(10))).status).toBe(201)
    expect((await comer(otro, a(11))).body.code).toBe('COMIDA_YA_REGISTRADA')
  })
})

describe('lo que contesta', () => {
  it('🔴 la misma llave otra vez es la misma comida, también después de salir', async () => {
    const id = await entrar(a(0))
    const [llave, llaveFin] = [randomUUID(), randomUUID()]
    const primera = await comer(id, a(5), llave)
    expect(await comer(id, a(5), llave).then(r => [r.status, r.body])).toEqual([200, { ...primera.body, repetida: true }])
    await mandar('comida/fin', a(5, 30), { llave: llaveFin, llaveInicio: llave })
    await mandar('salida', a(9), { timeEntryId: id })
    expect((await comer(id, a(5), llave)).status).toBe(200)
    expect((await mandar('comida/fin', a(5, 30), { llave: llaveFin, llaveInicio: llave })).body).toMatchObject({
      repetida: true,
      timeEntryId: id,
    })
    expect(await toques()).toHaveLength(2)
  })

  it('una por turno: la segunda no entra, ni dos a la vez; en el turno siguiente, sí', async () => {
    const id = await entrar(a(0))
    const dos = await Promise.all([comer(id, a(3)), comer(id, a(3, 1))])
    expect(dos.map(r => r.status).sort()).toEqual([201, 409])
    expect(dos.find(r => r.status === 409)!.body).toMatchObject({ code: 'COMIDA_YA_REGISTRADA', timeEntryId: id })
    expect((await comer(id, a(7))).body.code).toBe('COMIDA_YA_REGISTRADA')
    expect(await toques()).toHaveLength(1)
    await mandar('salida', a(9), { timeEntryId: id })
    const otro = await entrar(a(10))
    expect((await comer(otro, a(12))).status).toBe(201)
  })

  it('nombra su entrada por la llave con que la marcó', async () => {
    const llaveEntrada = randomUUID()
    const e = await mandar('entrada', a(0), { llave: llaveEntrada })
    expect((await mandar('comida/inicio', a(5), { llaveEntrada })).body.timeEntryId).toBe(e.body.timeEntryId)
  })

  it('sus rechazos, y ninguno guarda nada', async () => {
    const id = await entrar(a(0))
    const casos: [Promise<request.Response>, number, string][] = [
      [comer('no-existe', a(5)), 404, 'ENTRADA_NO_ENCONTRADA'],
      [comer(id, a(-1)), 422, 'COMIDA_FUERA_DE_TURNO'],
      [mandar('comida/inicio', a(5)), 400, 'COMIDA_SIN_ENTRADA'],
      [mandar('comida/fin', a(5), { llaveInicio: randomUUID() }), 404, 'COMIDA_NO_ENCONTRADA'],
    ]
    for (const [pedido, status, code] of casos) expect(await pedido.then(r => [r.status, r.body.code])).toEqual([status, code])
    await mandar('salida', a(4), { timeEntryId: id })
    const tarde = await comer(id, a(5))
    expect([tarde.status, tarde.body]).toEqual([
      409,
      expect.objectContaining({ code: 'YA_TIENE_SALIDA', timeEntryId: id, clockOutTime: a(4).toISOString() }),
    ])
    expect(await toques()).toEqual([])
  })

  it('una llave que ya usó otra checada → LLAVE_REUSADA', async () => {
    const id = await entrar(a(0))
    const llave = randomUUID()
    await comer(id, a(5), llave)
    expect((await mandar('comida/fin', a(5, 30), { llave, llaveInicio: llave })).body.code).toBe('LLAVE_REUSADA')
    await expect(registrarInicioDeComida({ venueId: otraId, staffId }, { llave, timeEntryId: id })).rejects.toMatchObject({
      code: 'LLAVE_REUSADA',
    })
  })
})

describe('cómo se lee', () => {
  it('Asistencia y la Bitácora: comiendo, cerrada sola, terminada, corregida y quitada; un descanso normal no es comida', async () => {
    const lee = async (id: string) => {
      const dia = formatInTimeZone(
        (await prisma.timeEntry.findUniqueOrThrow({ where: { id } })).clockInTime,
        'America/Mexico_City',
        'yyyy-MM-dd',
      )
      const { timeEntries } = await getTimeEntries({ venueId } as never)
      const persona = (await organizationDashboardService.getStaffAttendance(orgId, dia, venueId)).staff.find(
        (s: any) => s.id === staffId,
      ) as any
      return {
        lista: timeEntries.find(e => e.id === id)!.breaks.map(b => [b.comida, b.seCerroSola]),
        bitacora: persona.allTimeEntries.find((e: any) => e.id === id).comida,
      }
    }
    const abierto = await entrar(hace(60))
    const llaveInicio = randomUUID()
    const inicio = hace(10)
    await comer(abierto, inicio, llaveInicio)
    expect(await lee(abierto)).toEqual({
      lista: [[true, false]],
      bitacora: { inicio: inicio.toISOString(), fin: null, seCerroSola: false },
    })
    const fin = hace(2)
    await mandar('comida/fin', fin, { llaveInicio })
    await startBreak(venueId, PIN)
    expect(await lee(abierto)).toEqual({
      lista: [
        [true, false],
        [false, false],
      ],
      bitacora: { inicio: inicio.toISOString(), fin: fin.toISOString(), seCerroSola: false },
    })

    await sinChecadas()
    const id = await entrar(a(0))
    await comer(id, a(5))
    expect(await lee(id)).toEqual({
      lista: [[true, true]],
      bitacora: { inicio: a(5).toISOString(), fin: a(5, 45).toISOString(), seCerroSola: true },
    })
    const corrige = async (despues: { startTime: Date; endTime: Date } | null) => {
      const b = await prisma.timeEntryBreak.findFirstOrThrow({ where: { timeEntryId: id } })
      const comun = { venueId, timeEntryId: id, breakId: b.id, visto: b.updatedAt, motivo: 'Comió otra cosa', actorStaffId: gerenteId }
      await corregirDescanso({ ...comun, despues })
    }
    await corrige({ startTime: a(5), endTime: a(6) })
    expect((await lee(id)).bitacora).toEqual({ inicio: a(5).toISOString(), fin: a(6).toISOString(), seCerroSola: false })
    await corrige(null)
    expect((await lee(id)).bitacora).toBeNull()
  })
})

describe('el celular desvinculado', () => {
  it('lo que traía se aplica igual, y repetirlo dice que ya estaba', async () => {
    const id = await entrar(a(0))
    const ctx = { venueId, orgId, staffId, celularId: 'celular' }
    const inicio = { llave: randomUUID(), timeEntryId: id, ocurrioAt: a(5).toISOString(), origenHora: 'RELOJ_ANCLADO' }
    const fin = { llave: randomUUID(), llaveInicio: inicio.llave, ocurrioAt: a(5, 20).toISOString(), origenHora: 'RELOJ_ANCLADO' }
    for (const [tipo, cuerpo] of [
      ['COMIDA_INICIO', inicio],
      ['COMIDA_FIN', fin],
    ] as const) {
      expect(await efectoYaHecho(tipo, ctx, cuerpo, new Date())).toEqual({ hecho: false })
      expect(await aplicarEnvio(ctx, tipo, cuerpo)).toMatchObject({ tipo: 'APLICADO', status: 201, body: { timeEntryId: id } })
      expect(await efectoYaHecho(tipo, ctx, cuerpo, new Date())).toEqual({ hecho: true, resultado: { timeEntryId: id, recuperado: true } })
      expect(await efectoYaHecho(tipo, { ...ctx, venueId: otraId }, cuerpo, new Date())).toEqual({ hecho: false })
    }
    expect((await suTurno(id)).comidas).toEqual([[a(5), a(5, 20)]])
    expect(await aplicarEnvio(ctx, 'COMIDA_INICIO', { ...inicio, llave: randomUUID() })).toMatchObject({
      tipo: 'RECHAZADO',
      rechazo: { code: 'COMIDA_YA_REGISTRADA' },
    })
    expect(await aplicarEnvio(ctx, 'COMIDA_FIN', {})).toMatchObject({ tipo: 'RECHAZADO', rechazo: { code: 'CUERPO_INVALIDO' } })
  })
})

describe('el ajuste', () => {
  const loQueBaja = async (sucursal: string) =>
    (await request(server).get('/api/v1/tpv/modules').set('X-Venue-Id', sucursal)).body.asistencia.registrarComida
  it('nace apagado; al prenderlo lo traen todas las sucursales, sin ajustes propios; y se apaga con «Restaurar»', async () => {
    expect(await loQueBaja(venueId)).toBe(false)
    await organizationDashboardService.upsertOrgAttendanceConfig(orgId, { registrarComida: true }, gerenteId)
    expect([await loQueBaja(venueId), await loQueBaja(otraId)]).toEqual([true, true])
    // Guardar otra cosa no lo apaga.
    await organizationDashboardService.upsertOrgAttendanceConfig(orgId, { latenessThresholdMinutes: 15 }, gerenteId)
    expect(await loQueBaja(otraId)).toBe(true)
    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, gerenteId)
    expect(await loQueBaja(venueId)).toBe(false)
  })
})
