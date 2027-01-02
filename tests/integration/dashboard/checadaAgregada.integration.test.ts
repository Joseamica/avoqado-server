/**
 * hz:47a60776:D3, contra Postgres REAL: el gerente agrega desde Asistencia la checada que faltó, y puede quitar la que agregó.
 * Promesa: Avoqado/docs/audit/2026-12-26-asistencia-nomina/promesa-d3.md
 */
import prisma from '@/utils/prismaClient'
import { agregarChecada, quitarChecadaAgregada } from '@/services/dashboard/checadaAgregada.service'
import { corregirSalidaOlvidada } from '@/services/shared/salidaOlvidada'
import { getAttendanceReport } from '@/services/dashboard/attendance.dashboard.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

// Martes 15-dic-2026 en la Ciudad de México (UTC-6). «Ahora» = miércoles 16 a las 12:00.
const AHORA = new Date('2026-12-16T18:00:00Z')
const cdmx = (h: string) => new Date(`${h}:00-06:00`)
const ENTRADA = cdmx('2026-12-15T09:00')
const SALIDA = cdmx('2026-12-15T18:00')

let m: MundoComisiones

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('checada-agregada')
  await prisma.staffVenue.updateMany({ where: { venueId: m.venueId }, data: { startDate: new Date('2026-12-01T12:00:00Z') } })
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await prisma.timeEntry.deleteMany({ where: { staffId: { in: [mundo.ana, mundo.bea, mundo.owner] } } })
  await prisma.cashDeposit.deleteMany({ where: { staffId: { in: [mundo.ana, mundo.bea, mundo.owner] } } })
  await prisma.activityLog.deleteMany({ where: { staffId: { in: [mundo.ana, mundo.bea, mundo.owner] } } })
  await borrarMundoComisiones(mundo)
})

const agregar = (cambios: Partial<Parameters<typeof agregarChecada>[0]> = {}) =>
  agregarChecada({
    venueId: m.venueId,
    staffId: m.ana,
    clockInTime: ENTRADA,
    clockOutTime: SALIDA,
    motivo: 'Se le olvidó checar',
    actorStaffId: m.owner,
    ahora: AHORA,
    ...cambios,
  })
const suyas = (staffId = m.ana) => prisma.timeEntry.findMany({ where: { staffId }, orderBy: { clockInTime: 'asc' } })
const checada = (data: { clockInTime: Date; clockOutTime?: Date | null } & Record<string, unknown>) =>
  prisma.timeEntry.create({
    data: {
      staffId: m.ana,
      venueId: m.venueId,
      status: data.clockOutTime ? 'CLOCKED_OUT' : 'CLOCKED_IN',
      ...data,
    } as never,
  })

describe('agregar', () => {
  it('queda cerrada, con sus horas, marcada a mano, con quién y por qué; y el día deja de ser falta', async () => {
    const semana = Object.fromEntries(
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
        d,
        { enabled: d === 'tuesday', ranges: d === 'tuesday' ? [{ open: '09:00', close: '18:00' }] : [] },
      ]),
    )
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: m.ana, venueId: m.venueId }, select: { id: true } })
    await prisma.staffWorkSchedule.create({ data: { staffVenueId: sv.id, venueId: m.venueId, weekly: semana } })
    const dia = async () => (await getAttendanceReport(m.venueId, '2026-12-15', '2026-12-15')).rows.find(r => r.staffId === m.ana)
    expect((await dia())?.status).toBe('ABSENT')

    const r = await agregar()

    expect(r).toMatchObject({ clockInTime: ENTRADA.toISOString(), clockOutTime: SALIDA.toISOString(), totalHours: 9, repetida: false })
    const [e] = await suyas()
    expect(e).toMatchObject({ status: 'CLOCKED_OUT', agregadaAMano: true, editedBy: m.owner, breakMinutes: 0, autoClockOut: false })
    expect(Number(e.totalHours)).toBe(9)
    expect(e.notes).toBe('Agregada a mano por owner QA el 16/12/2026: Se le olvidó checar')
    expect((await dia())?.status).toBe('ON_TIME')
    const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'TIME_ENTRY_ADDED_BY_MANAGER', entityId: e.id } })
    expect(log).toMatchObject({ staffId: m.owner, venueId: m.venueId })
  })

  it('mandarla dos veces (doble toque o respuesta perdida), también a la vez, deja una sola', async () => {
    const [a, b] = await Promise.all([agregar(), agregar()])
    const c = await agregar()
    expect(new Set([a.timeEntryId, b.timeEntryId, c.timeEntryId]).size).toBe(1)
    expect([a.repetida, b.repetida].sort()).toEqual([false, true])
    expect(c.repetida).toBe(true)
    expect(await suyas()).toHaveLength(1)
    expect(await prisma.activityLog.count({ where: { action: 'TIME_ENTRY_ADDED_BY_MANAGER', venueId: m.venueId } })).toBe(1)
  })

  it('un turno que cruza la medianoche entra completo', async () => {
    const r = await agregar({ clockInTime: cdmx('2026-12-14T22:00'), clockOutTime: cdmx('2026-12-15T06:00') })
    expect(r.totalHours).toBe(8)
  })

  it('lo que se sabe sin mirar la base se rechaza sin abrir la transacción (hz:3d4be3d8:D1)', async () => {
    const transaccion = jest.spyOn(prisma, '$transaction')
    await expect(agregar({ clockOutTime: cdmx('2026-12-15T08:00') })).rejects.toMatchObject({ code: 'SALIDA_ANTES_DE_ENTRADA' })
    expect(transaccion).not.toHaveBeenCalled()
    transaccion.mockRestore()
  })

  it('nadie agrega la suya', async () => {
    await expect(agregar({ staffId: m.owner })).rejects.toMatchObject({ statusCode: 403, code: 'SELF_VALIDATION_FORBIDDEN' })
  })

  it.each([
    ['la salida antes de la entrada', { clockOutTime: cdmx('2026-12-15T08:00') }, 'SALIDA_ANTES_DE_ENTRADA'],
    ['la salida igual a la entrada', { clockOutTime: ENTRADA }, 'SALIDA_ANTES_DE_ENTRADA'],
    ['la salida en el futuro', { clockInTime: cdmx('2026-12-16T09:00'), clockOutTime: cdmx('2026-12-16T18:00') }, 'SALIDA_EN_EL_FUTURO'],
    ['un turno de días', { clockOutTime: cdmx('2026-12-16T09:30') }, 'SALIDA_DESPUES_DEL_DIA'],
    ['antes de entrar al equipo', { clockInTime: cdmx('2026-11-30T09:00'), clockOutTime: cdmx('2026-11-30T18:00') }, 'FUERA_DEL_EQUIPO'],
  ])('no deja: %s', async (_caso, cambios, code) => {
    await expect(agregar(cambios)).rejects.toMatchObject({ statusCode: 400, code })
    expect(await suyas()).toHaveLength(0)
  })

  it('ni después de su baja; a quien ya no trabaja aquí sí se le agrega un día que sí trabajó', async () => {
    await prisma.staffVenue.updateMany({
      where: { staffId: m.ana, venueId: m.venueId },
      data: { active: false, endDate: cdmx('2026-12-14T20:00') },
    })
    await expect(agregar()).rejects.toMatchObject({ code: 'FUERA_DEL_EQUIPO' })
    await agregar({ clockInTime: cdmx('2026-12-14T09:00'), clockOutTime: cdmx('2026-12-14T18:00') })
    expect(await suyas()).toHaveLength(1)
  })

  it('una persona de otro negocio no existe aquí', async () => {
    const otro = await crearMundoComisiones('checada-otro')
    try {
      await expect(agregar({ staffId: otro.ana })).rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await borrarMundoComisiones(otro)
    }
  })
})

describe('no se encima', () => {
  it.each([
    ['una cerrada que la pisa', { clockInTime: cdmx('2026-12-15T17:00'), clockOutTime: cdmx('2026-12-15T20:00') }, 'de 17:00 a 20:00'],
    ['una que la contiene', { clockInTime: cdmx('2026-12-15T08:00'), clockOutTime: cdmx('2026-12-15T19:00') }, 'de 08:00 a 19:00'],
    ['una que sigue abierta', { clockInTime: cdmx('2026-12-15T08:00') }, 'sigue abierta desde las 08:00'],
  ])('%s', async (_caso, data, dice) => {
    await checada(data)
    await expect(agregar()).rejects.toMatchObject({ statusCode: 409, code: 'CHECADA_SE_ENCIMA', message: expect.stringContaining(dice) })
    expect(await suyas()).toHaveLength(1)
  })

  it('una «Salida olvidada» en 0 h ese día manda a corregir ésa, no a agregar otra', async () => {
    await checada({ clockInTime: cdmx('2026-12-15T09:10'), clockOutTime: cdmx('2026-12-15T09:10'), salidaOlvidada: true, totalHours: 0 })
    await expect(agregar()).rejects.toMatchObject({ code: 'CHECADA_SE_ENCIMA', message: expect.stringContaining('Salida olvidada') })
  })

  // Codex r1 #9: con la olvidada de las 09:10 en 0 h, agregar de 09:11 a 17:00 pasaba y luego ya no se podía corregir la primera.
  it('🔴 y también si la nueva empieza después de esa entrada; ya corregida, o al otro día, no estorba', async () => {
    const olvidada = await checada({
      clockInTime: cdmx('2026-12-15T09:10'),
      clockOutTime: cdmx('2026-12-15T09:10'),
      salidaOlvidada: true,
      totalHours: 0,
    })
    const tarde = { clockInTime: cdmx('2026-12-15T09:11'), clockOutTime: cdmx('2026-12-15T17:00') }
    await expect(agregar(tarde)).rejects.toMatchObject({ code: 'CHECADA_SE_ENCIMA', message: expect.stringContaining('corrige ésa') })
    await agregar({ clockInTime: cdmx('2026-12-16T09:00'), clockOutTime: cdmx('2026-12-16T11:00') })
    await prisma.timeEntry.update({
      where: { id: olvidada.id },
      data: { salidaOlvidada: false, clockOutTime: cdmx('2026-12-15T14:00'), totalHours: 4.83 },
    })
    await agregar({ clockInTime: cdmx('2026-12-15T16:00'), clockOutTime: cdmx('2026-12-15T20:00') })
    expect(await suyas()).toHaveLength(3)
  })

  it('en otra sucursal también cuenta, sin decir sus horas', async () => {
    const otro = await crearMundoComisiones('checada-suc2')
    try {
      await prisma.timeEntry.create({
        data: { staffId: m.ana, venueId: otro.venueId, clockInTime: ENTRADA, clockOutTime: SALIDA, status: 'CLOCKED_OUT' },
      })
      const error = await agregar().catch(e => e)
      expect(error).toMatchObject({ code: 'CHECADA_SE_ENCIMA', message: expect.stringContaining('otra sucursal') })
      expect(error.message).not.toMatch(/\d\d:\d\d/)
    } finally {
      await prisma.timeEntry.deleteMany({ where: { venueId: otro.venueId } })
      await borrarMundoComisiones(otro)
    }
  })

  // Codex r2 #3: 03:30 en Mazatlán son las 04:30 aquí; con la zona de ESTA sucursal su turno llegaba hasta mañana a las 04:00.
  it('🔴 una olvidada en 0 h de otra sucursal estorba sólo hasta donde llega su turno, en la zona de ELLA', async () => {
    const otro = await crearMundoComisiones('checada-mazatlan')
    try {
      await prisma.venue.update({ where: { id: otro.venueId }, data: { timezone: 'America/Mazatlan' } })
      const olvidada = cdmx('2026-12-15T04:30')
      await prisma.timeEntry.create({
        data: {
          staffId: m.ana,
          venueId: otro.venueId,
          clockInTime: olvidada,
          clockOutTime: olvidada,
          status: 'CLOCKED_OUT',
          salidaOlvidada: true,
        },
      })
      await expect(agregar({ clockInTime: cdmx('2026-12-15T15:00') })).rejects.toMatchObject({ code: 'CHECADA_SE_ENCIMA' })
      expect((await agregar({ clockInTime: cdmx('2026-12-15T18:00'), clockOutTime: cdmx('2026-12-15T21:00') })).totalHours).toBe(3)
    } finally {
      await prisma.timeEntry.deleteMany({ where: { venueId: otro.venueId } })
      await borrarMundoComisiones(otro)
    }
  })

  it('pegada a otra (una termina cuando empieza la siguiente) sí se puede, y una rechazada no estorba', async () => {
    await checada({ clockInTime: SALIDA, clockOutTime: cdmx('2026-12-15T20:00') })
    await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA, validationStatus: 'REJECTED' })
    await agregar()
    expect((await suyas()).filter(e => e.agregadaAMano)).toHaveLength(1)
  })

  it('una entrada abierta que empezó DESPUÉS no estorba: es lo que faltó de la mañana', async () => {
    await checada({ clockInTime: cdmx('2026-12-15T18:30') })
    await agregar()
    expect(await suyas()).toHaveLength(2)
  })
})

describe('quitar la que se agregó', () => {
  const quitar = (timeEntryId: string, actorStaffId = m.owner) => quitarChecadaAgregada({ venueId: m.venueId, timeEntryId, actorStaffId })

  it('se va, y queda en la bitácora con sus horas y su motivo', async () => {
    const { timeEntryId } = await agregar()
    await quitar(timeEntryId)
    expect(await suyas()).toHaveLength(0)
    const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'TIME_ENTRY_ADDED_REMOVED', entityId: timeEntryId } })
    expect(log.data).toMatchObject({ clockInTime: ENTRADA.toISOString(), clockOutTime: SALIDA.toISOString(), staffId: m.ana })
  })

  it('una checada que sí marcó la persona no se puede quitar', async () => {
    const e = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA })
    await expect(quitar(e.id)).rejects.toMatchObject({ statusCode: 409, code: 'NO_ES_AGREGADA' })
    expect(await suyas()).toHaveLength(1)
  })

  it('ni la suya, ni la de otro negocio', async () => {
    const { timeEntryId } = await agregar()
    await expect(quitar(timeEntryId, m.ana)).rejects.toMatchObject({ code: 'SELF_VALIDATION_FORBIDDEN' })
    await expect(quitarChecadaAgregada({ venueId: 'cotro', timeEntryId, actorStaffId: m.owner })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('quitarla dos veces: la segunda dice que ya no está', async () => {
    const { timeEntryId } = await agregar()
    await quitar(timeEntryId)
    await expect(quitar(timeEntryId)).rejects.toMatchObject({ statusCode: 404 })
  })
})

// Codex r1 #1 y #2: aprobar, rechazar y «Deshacer» viven en la bitácora de la organización y no sabían de las agregadas a mano.
describe('con la validación de la organización', () => {
  const org = async () =>
    (await prisma.venue.findUniqueOrThrow({ where: { id: m.venueId }, select: { organizationId: true } })).organizationId
  const deshacer = async (id: string) => organizationDashboardService.resetTimeEntryValidation(id, await org(), m.owner)

  it('🔴 la bitácora de la organización dice cuál se agregó a mano (si no, la acusa de «Sin foto» y «Sin GPS»)', async () => {
    const { timeEntryId } = await agregar()
    const marcada = await checada({ clockInTime: cdmx('2026-12-15T19:00'), clockOutTime: cdmx('2026-12-15T20:00') })
    const { staff } = await organizationDashboardService.getStaffAttendance(await org(), '2026-12-15', m.venueId)
    expect(staff.find(p => p.id === m.ana)).toMatchObject({
      allTimeEntries: [
        { id: marcada.id, agregadaAMano: false },
        { id: timeEntryId, agregadaAMano: true },
      ],
    })
  })

  it('🔴 «Deshacer» una rechazada que ya se reemplazó no la revive: serían las mismas horas dos veces', async () => {
    const mala = await checada({
      clockInTime: cdmx('2026-12-15T09:10'),
      clockOutTime: cdmx('2026-12-15T17:10'),
      validationStatus: 'REJECTED',
    })
    const { timeEntryId } = await agregar()
    await expect(deshacer(mala.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CHECADA_SE_ENCIMA',
      message: expect.stringContaining('09:00'),
    })
    expect((await prisma.timeEntry.findUniqueOrThrow({ where: { id: mala.id } })).validationStatus).toBe('REJECTED')

    await quitarChecadaAgregada({ venueId: m.venueId, timeEntryId, actorStaffId: m.owner })
    expect((await deshacer(mala.id))?.validationStatus).toBe('PENDING')
  })

  // Codex r2 #1: con las dos rechazadas, «Deshacer» la marcada y luego la agregada dejaba 16 h por una jornada de 8.
  it('🔴 rechazadas las dos, sólo una puede volver: ni la marcada ni la agregada reviven encima de la otra', async () => {
    const { timeEntryId } = await agregar()
    await organizationDashboardService.validateTimeEntry(timeEntryId, await org(), m.owner, 'REJECTED')
    const marcada = await checada({
      clockInTime: cdmx('2026-12-15T09:10'),
      clockOutTime: cdmx('2026-12-15T17:10'),
      validationStatus: 'REJECTED',
    })
    expect((await deshacer(marcada.id))?.validationStatus).toBe('PENDING')
    await expect(deshacer(timeEntryId)).rejects.toMatchObject({
      code: 'CHECADA_SE_ENCIMA',
      message: expect.stringMatching(/de 09:10 a 17:10 .*recházala/),
    })
    await prisma.timeEntry.delete({ where: { id: marcada.id } })
    expect((await deshacer(timeEntryId))?.validationStatus).toBe('PENDING')
  })

  // Codex r2 #2: 09:10 a 09:10 no «se encima» con 09:11, pero su salida ya no se podría corregir.
  it('🔴 una «Salida olvidada» en 0 h tampoco vuelve si ya se agregó a mano algo de ese mismo turno', async () => {
    const olvidada = await checada({
      clockInTime: cdmx('2026-12-15T09:10'),
      clockOutTime: cdmx('2026-12-15T09:10'),
      salidaOlvidada: true,
      totalHours: 0,
      validationStatus: 'REJECTED',
    })
    const { timeEntryId } = await agregar({ clockInTime: cdmx('2026-12-15T09:11'), clockOutTime: cdmx('2026-12-15T17:00') })
    await agregar({ clockInTime: cdmx('2026-12-16T08:00'), clockOutTime: cdmx('2026-12-16T11:00') })
    await expect(deshacer(olvidada.id)).rejects.toMatchObject({ code: 'CHECADA_SE_ENCIMA', message: expect.stringContaining('quítala') })
    await quitarChecadaAgregada({ venueId: m.venueId, timeEntryId, actorStaffId: m.owner })
    expect((await deshacer(olvidada.id))?.validationStatus).toBe('PENDING')
  })

  it('«Deshacer» una aprobada, o una rechazada que no se encima con una agregada, sigue igual', async () => {
    const aprobada = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA, validationStatus: 'APPROVED' })
    const rechazada = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA, validationStatus: 'REJECTED' })
    expect((await deshacer(aprobada.id))?.validationStatus).toBe('PENDING')
    expect((await deshacer(rechazada.id))?.validationStatus).toBe('PENDING')
  })

  it('🔴 una agregada que ya se aprobó no se quita: su depósito quedaría sin checada y al repetirla nacería otro', async () => {
    const { timeEntryId } = await agregar()
    await organizationDashboardService.validateTimeEntry(timeEntryId, await org(), m.owner, 'APPROVED', undefined, 150)
    const quitar = () => quitarChecadaAgregada({ venueId: m.venueId, timeEntryId, actorStaffId: m.owner })
    await expect(quitar()).rejects.toMatchObject({ statusCode: 409, code: 'CHECADA_APROBADA' })
    expect(await prisma.cashDeposit.count({ where: { staffId: m.ana } })).toBe(1)

    await deshacer(timeEntryId)
    await quitar()
    expect(await prisma.cashDeposit.count({ where: { staffId: m.ana } })).toBe(0)
    expect(await suyas()).toHaveLength(0)
  })

  // hz:0e225ce4:D2: el depósito se buscaba por persona, sucursal y ±5 s, y «Deshacer» se llevaba el de la checada de al lado.
  describe('«Deshacer» sólo borra el depósito de SU checada', () => {
    const tarde = { clockInTime: cdmx('2026-12-15T19:00'), clockOutTime: cdmx('2026-12-15T21:00') }
    const validar = async (id: string, status: 'APPROVED' | 'REJECTED', deposito?: number) =>
      organizationDashboardService.validateTimeEntry(id, await org(), m.owner, status, undefined, deposito)
    const depositos = async () =>
      (await prisma.cashDeposit.findMany({ where: { staffId: m.ana }, orderBy: { amount: 'asc' } })).map(d => Number(d.amount))

    it.each([
      ['rechazada', 'REJECTED' as const],
      ['aprobada sin depósito', 'APPROVED' as const],
    ])('🔴 deshacer una %s en los mismos segundos no toca el depósito de la otra', async (_caso, status) => {
      const conDeposito = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA })
      const otra = await checada(tarde)
      await validar(conDeposito.id, 'APPROVED', 150)
      await validar(otra.id, status)

      await deshacer(otra.id)
      expect(await depositos()).toEqual([150])
      await deshacer(conDeposito.id)
      expect(await depositos()).toEqual([])
    })

    it('🔴 con depósito en las dos, cada una borra el suyo', async () => {
      const una = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA })
      const otra = await checada(tarde)
      await validar(una.id, 'APPROVED', 150)
      await validar(otra.id, 'APPROVED', 90)

      await deshacer(otra.id)
      expect(await depositos()).toEqual([150])
    })

    it('un depósito de antes, que no dice de qué checada es, se borra al deshacer la aprobada y no al deshacer una rechazada', async () => {
      const ahora = new Date()
      const deAntes = () =>
        prisma.cashDeposit.create({
          data: { staffId: m.ana, venueId: m.venueId, amount: 150, method: 'BANK_TRANSFER', status: 'APPROVED', createdAt: ahora },
        })
      const validada = { validatedAt: ahora, validatedBy: m.owner }
      const aprobada = await checada({ clockInTime: ENTRADA, clockOutTime: SALIDA, validationStatus: 'APPROVED', ...validada })
      const rechazada = await checada({ ...tarde, validationStatus: 'REJECTED', ...validada })
      await deAntes()

      await deshacer(rechazada.id)
      expect(await depositos()).toEqual([150])
      await deshacer(aprobada.id)
      expect(await depositos()).toEqual([])
    })
  })

  // Codex r3 #1: la ventana decía «Está rechazada: sus horas ya no cuentan», otra persona la regresó a pendiente y «Quitar» borraba 9 h vivas.
  it('🔴 si cambió desde que la vieron (rechazada y ya no), no se quita: se dice cómo está ahora', async () => {
    const { timeEntryId } = await agregar()
    await organizationDashboardService.validateTimeEntry(timeEntryId, await org(), m.owner, 'REJECTED')
    await deshacer(timeEntryId)
    const quitar = (vista: 'PENDING' | 'REJECTED') =>
      quitarChecadaAgregada({ venueId: m.venueId, timeEntryId, actorStaffId: m.owner, vista })
    await expect(quitar('REJECTED')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CHECADA_CAMBIO',
      message: expect.stringContaining('cuentan'),
    })
    expect(await suyas()).toHaveLength(1)
    await quitar('PENDING')
    expect(await suyas()).toHaveLength(0)
  })

  // Codex r3 #4: la agregada se rechazó y la original volvió a «Salida olvidada», pero la rechazada no dejaba ponerle su salida.
  it('🔴 una agregada RECHAZADA no estorba al corregir la salida olvidada; una viva, o una que marcó la persona, sí', async () => {
    const olvidada = await checada({
      clockInTime: cdmx('2026-12-15T09:10'),
      clockOutTime: cdmx('2026-12-15T09:10'),
      salidaOlvidada: true,
      totalHours: 0,
    })
    const estorba = (mas: object) => checada({ clockInTime: cdmx('2026-12-15T09:11'), clockOutTime: cdmx('2026-12-15T16:00'), ...mas })
    const corregir = () =>
      corregirSalidaOlvidada({
        venueId: m.venueId,
        timeEntryId: olvidada.id,
        clockOutTime: cdmx('2026-12-15T17:00'),
        actorStaffId: m.owner,
        ahora: AHORA,
      })
    const agregada = await estorba({ agregadaAMano: true })
    await expect(corregir()).rejects.toMatchObject({ code: 'SALIDA_SE_ENCIMA' })
    await prisma.timeEntry.update({ where: { id: agregada.id }, data: { validationStatus: 'REJECTED' } })
    // La que marcó la persona sí estorba aun rechazada: «Deshacer» no revisa que se encime con otra marcada, y contaría doble.
    const marcada = await estorba({ validationStatus: 'REJECTED' })
    await expect(corregir()).rejects.toMatchObject({ code: 'SALIDA_SE_ENCIMA' })
    await prisma.timeEntry.delete({ where: { id: marcada.id } })
    expect((await corregir()).totalHours).toBe(7.83)
    // Y la rechazada ya no revive encima de la corregida.
    await expect(deshacer(agregada.id)).rejects.toMatchObject({ code: 'CHECADA_SE_ENCIMA' })
  })
})
