/**
 * hz:47a60776:D8, contra Postgres REAL: el gerente corrige o quita un descanso desde Asistencia, y agrega el que la persona nunca
 * marcó (hz:47a60776:D7).
 * Promesas: Avoqado/docs/audit/2026-12-26-gerente-corrige-descanso/promesa.md y 2026-12-29-descanso-sin-internet/promesa.md
 */
import prisma from '@/utils/prismaClient'
import { agregarDescanso, corregirDescanso } from '@/services/dashboard/descansoCorregido.service'
import { getPayrollSummary } from '@/services/dashboard/attendancePayroll.service'
import { cerrarSalidasOlvidadasPendientes, corregirSalidaOlvidada } from '@/services/shared/salidaOlvidada'
import { registrarSalidaDeCampo } from '@/services/tpv/campo/checadaDeCampo.service'
import { cerrarEntrada } from '@/services/mobile/time-entry.mobile.service'
import * as tpv from '@/services/tpv/time-entry.tpv.service'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

// Martes 15-dic-2026 en la Ciudad de México (UTC-6). «Ahora» = ese día a las 20:00.
const AHORA = new Date('2026-12-16T02:00:00Z')
const cdmx = (h: string, dia = '2026-12-15') => new Date(`${dia}T${h}:00-06:00`)

let m: MundoComisiones

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('descanso-corregido')
  await prisma.staffVenue.updateMany({ where: { venueId: m.venueId }, data: { startDate: new Date('2026-12-01T12:00:00Z') } })
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  if (!mundo) return
  const staffId = { in: [mundo.ana, mundo.bea, mundo.owner] }
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.toqueDeDescanso.deleteMany({ where: { staffId } })
  await prisma.activityLog.deleteMany({ where: { staffId } })
  await borrarMundoComisiones(mundo)
})

type Tramo = [Date, Date | null]
/** La jornada de Ana: 9:00 a 18:00 con sus descansos, como la deja la salida del POS. */
async function jornada(descansos: Tramo[], cambios: Record<string, unknown> = {}) {
  const e = await prisma.timeEntry.create({
    data: {
      staffId: m.ana,
      venueId: m.venueId,
      clockInTime: cdmx('09:00'),
      clockOutTime: cdmx('18:00'),
      status: 'CLOCKED_OUT',
      totalHours: 5,
      breakMinutes: 240,
      breaks: { create: descansos.map(([startTime, endTime]) => ({ startTime, endTime })) },
      ...cambios,
    } as never,
    include: { breaks: { orderBy: { startTime: 'asc' } } },
  })
  return { id: e.id, breaks: (e as unknown as { breaks: { id: string; startTime: Date; endTime: Date | null; updatedAt: Date }[] }).breaks }
}
const OLVIDADO: Tramo = [cdmx('14:00'), cdmx('18:00')]

const corregir = (
  e: Awaited<ReturnType<typeof jornada>>,
  despues: Tramo | null,
  cambios: Partial<Parameters<typeof corregirDescanso>[0]> = {},
  cual = 0,
) =>
  corregirDescanso({
    venueId: m.venueId,
    timeEntryId: e.id,
    breakId: e.breaks[cual].id,
    visto: e.breaks[cual].updatedAt,
    despues: despues && { startTime: despues[0], endTime: despues[1]! },
    motivo: 'Olvidó terminarlo',
    actorStaffId: m.owner,
    ahora: AHORA,
    ...cambios,
  })
const leer = (id: string) => prisma.timeEntry.findUniqueOrThrow({ where: { id }, include: { breaks: { orderBy: { startTime: 'asc' } } } })
const bitacora = () => prisma.activityLog.findMany({ where: { action: 'TIME_ENTRY_BREAK_CORRECTED', venueId: m.venueId } })

describe('turno cerrado', () => {
  it('olvidó terminarlo: con su fin real las horas suben en la checada y en Nómina, y queda quién, cuándo y por qué', async () => {
    const e = await jornada([OLVIDADO])

    const r = await corregir(e, [cdmx('14:00'), cdmx('14:30')])

    expect(r).toEqual({ timeEntryId: e.id, totalHours: 8.5, breakMinutes: 30, rechazada: false, repetida: false })
    const quedo = await leer(e.id)
    expect(quedo).toMatchObject({ status: 'CLOCKED_OUT', breakMinutes: 30, clockOutTime: cdmx('18:00') })
    expect(Number(quedo.totalHours)).toBe(8.5)
    expect(quedo.breaks).toMatchObject([{ startTime: cdmx('14:00'), endTime: cdmx('14:30') }])
    expect(quedo.notes).toBe('Descanso corregido por owner QA el 15/12/2026: 14:00 a 14:30 (antes 14:00 a 18:00). Olvidó terminarlo')
    const nomina = await getPayrollSummary(m.venueId, '2026-12-15', '2026-12-15')
    expect(nomina.rows.find(f => f.staffId === m.ana)).toMatchObject({ hoursWorked: 8.5, breakMinutes: 30 })
    expect(await bitacora()).toMatchObject([
      {
        staffId: m.owner,
        entity: 'TimeEntry',
        entityId: e.id,
        data: {
          staffId: m.ana,
          breakId: e.breaks[0].id,
          antes: { startTime: cdmx('14:00').toISOString(), endTime: cdmx('18:00').toISOString(), totalHours: 5 },
          despues: { startTime: cdmx('14:00').toISOString(), endTime: cdmx('14:30').toISOString(), totalHours: 8.5 },
          motivo: 'Olvidó terminarlo',
        },
      },
    ])
  })

  it('quitarlo: ese tiempo cuenta como trabajado y el original queda en la bitácora', async () => {
    const e = await jornada([OLVIDADO], { notes: 'Llegó en bici' })
    const r = await corregir(e, null, { motivo: 'Lo marcó por error' })
    expect(r).toMatchObject({ totalHours: 9, breakMinutes: 0 })
    const quedo = await leer(e.id)
    expect(quedo.breaks).toMatchObject([{ startTime: cdmx('14:00'), endTime: cdmx('14:00'), corregidoAt: AHORA }]) // en cero, no borrado
    expect(quedo.notes).toBe('Llegó en bici\nDescanso quitado por owner QA el 15/12/2026: 14:00 a 18:00. Lo marcó por error')
    expect((await bitacora())[0].data).toMatchObject({ antes: { startTime: cdmx('14:00').toISOString() }, despues: { totalHours: 9 } })
  })

  it('los demás descansos siguen contando; lo que cae fuera del turno, no', async () => {
    const e = await jornada([[cdmx('08:50'), cdmx('09:10')], OLVIDADO])
    const r = await corregir(e, [cdmx('14:00'), cdmx('14:30')], {}, 1)
    expect(r).toMatchObject({ breakMinutes: 40, totalHours: 8.33 })
  })

  it('las autorizaciones de horas extra de ese día piden revisión otra vez: la jornada ya no es la que se firmó', async () => {
    const e = await jornada([OLVIDADO])
    const huella = async () => {
      const { buildAttendanceGrid } = await import('@/services/dashboard/attendance.dashboard.service')
      return (await buildAttendanceGrid(m.venueId, '2026-12-15', '2026-12-15')).cells.find(c => c.staffId === m.ana)?.overtimeFingerprint
    }
    const semana = Object.fromEntries(
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
        d,
        { enabled: d === 'tuesday', ranges: d === 'tuesday' ? [{ open: '09:00', close: '13:00' }] : [] },
      ]),
    )
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: m.ana, venueId: m.venueId }, select: { id: true } })
    await prisma.staffWorkSchedule.create({ data: { staffVenueId: sv.id, venueId: m.venueId, weekly: semana } })
    const antes = await huella()
    expect(antes).toEqual(expect.any(String))
    await corregir(e, [cdmx('14:00'), cdmx('14:30')])
    expect(await huella()).not.toBe(antes)
  })
})

describe('con la persona en turno', () => {
  const abierta = { clockOutTime: null, status: 'ON_BREAK', totalHours: null, breakMinutes: 0 }

  it('olvidó terminarlo: vuelve a «Trabajando» y su salida cuenta con el descanso corregido', async () => {
    const e = await jornada([[cdmx('14:00'), null]], abierta)
    const r = await corregir(e, [cdmx('14:00'), cdmx('14:30')])
    expect(r).toMatchObject({ totalHours: null, breakMinutes: null })
    expect(await leer(e.id)).toMatchObject({ status: 'CLOCKED_IN', clockOutTime: null, totalHours: null })
    // El aparato ya no tiene descanso que terminar, y la salida lo cuenta como quedó.
    await expect(tpv.endBreak({ timeEntryId: e.id, venueId: m.venueId, staffId: m.ana })).rejects.toMatchObject({ statusCode: 400 })
    const abiertaAun = await leer(e.id)
    await prisma.$transaction(tx => cerrarEntrada(tx, abiertaAun, { clockOutTime: cdmx('18:00') }))
    const cerrada = await leer(e.id)
    expect([Number(cerrada.totalHours), cerrada.breakMinutes]).toEqual([8.5, 30])
  })

  it('quitar el que está en curso también la regresa a «Trabajando»; corregir uno ya terminado no cambia su estado', async () => {
    const e = await jornada(
      [
        [cdmx('11:00'), cdmx('11:20')],
        [cdmx('14:00'), null],
      ],
      abierta,
    )
    await corregir(e, [cdmx('11:00'), cdmx('11:10')])
    expect(await leer(e.id)).toMatchObject({ status: 'ON_BREAK' })
    await corregir(e, null, {}, 1)
    expect(await leer(e.id)).toMatchObject({ status: 'CLOCKED_IN', breaks: [{ endTime: cdmx('11:10') }, { endTime: cdmx('14:00') }] })
  })

  it('el fin no puede quedar en el futuro', async () => {
    const e = await jornada([[cdmx('14:00'), null]], abierta)
    await expect(corregir(e, [cdmx('14:00'), cdmx('21:00')])).rejects.toMatchObject({ statusCode: 400, code: 'DESCANSO_FUERA_DEL_TURNO' })
  })
})

describe('no deja', () => {
  it.each<[string, Tramo, string]>([
    ['el fin antes del inicio', [cdmx('14:30'), cdmx('14:00')], 'FIN_ANTES_DEL_INICIO'],
    ['el fin igual al inicio', [cdmx('14:00'), cdmx('14:00')], 'FIN_ANTES_DEL_INICIO'],
    ['antes de la entrada', [cdmx('08:30'), cdmx('09:30')], 'DESCANSO_FUERA_DEL_TURNO'],
    ['después de la salida', [cdmx('17:30'), cdmx('18:30')], 'DESCANSO_FUERA_DEL_TURNO'],
    ['encima de otro descanso', [cdmx('11:10'), cdmx('11:40')], 'DESCANSO_SE_ENCIMA'],
  ])('%s', async (_caso, despues, code) => {
    const e = await jornada([[cdmx('11:00'), cdmx('11:20')], OLVIDADO])
    await expect(corregir(e, despues, {}, 1)).rejects.toMatchObject({ code })
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 240, notes: null, breaks: [{}, { endTime: cdmx('18:00') }] })
    expect(await bitacora()).toEqual([])
  })

  it('la pantalla no enseña segundos: la misma hora de la entrada o del descanso de al lado sí se acepta', async () => {
    const e = await jornada([[cdmx('09:00'), new Date(cdmx('09:20').getTime() + 40_000)], OLVIDADO], {
      clockInTime: new Date(cdmx('09:00').getTime() + 30_000),
    })
    const pedido: Tramo = [cdmx('09:20'), cdmx('09:40')]
    await corregir(e, pedido, {}, 1)
    // Empieza donde termina el de al lado: encimados, Nómina restaba esos segundos dos veces y las horas extra una.
    expect((await leer(e.id)).breaks[1].startTime).toEqual(new Date(cdmx('09:20').getTime() + 40_000))
    expect(await corregir(e, pedido, {}, 1)).toMatchObject({ repetida: true })
    await corregir(e, [cdmx('09:00'), cdmx('09:15')])
    expect((await leer(e.id)).breaks[0].startTime).toEqual(new Date(cdmx('09:00').getTime() + 30_000))
  })

  it('se guarda lo que se ve: con el inicio marcado a las 14:00:33, de 14:00 a 14:30 son 30 minutos', async () => {
    const inicio = new Date(cdmx('14:00').getTime() + 33_000)
    const e = await jornada([[inicio, null]], { clockOutTime: null, status: 'ON_BREAK', totalHours: null, breakMinutes: 0 })
    await corregir(e, [inicio, cdmx('14:30')])
    const quedo = await leer(e.id)
    expect(quedo.breaks[0]).toMatchObject({ startTime: cdmx('14:00'), endTime: cdmx('14:30') })
    expect(quedo.notes).toContain('14:00 a 14:30 (antes 14:00, sin terminar)')
  })

  it('nadie corrige el suyo, y uno de otro negocio no existe aquí', async () => {
    const e = await jornada([OLVIDADO])
    await expect(corregir(e, null, { actorStaffId: m.ana })).rejects.toMatchObject({ statusCode: 403, code: 'SELF_VALIDATION_FORBIDDEN' })
    await expect(corregir(e, null, { venueId: 'cmotronegocio000000000000' })).rejects.toMatchObject({ statusCode: 404 })
    const otra = await jornada([[cdmx('11:00'), cdmx('11:20')]])
    await expect(corregir(e, null, { timeEntryId: otra.id })).rejects.toMatchObject({ statusCode: 404, code: 'DESCANSO_NO_ENCONTRADO' })
  })

  it('con una «Salida olvidada» sin revisar, primero la salida', async () => {
    const e = await jornada([OLVIDADO], { salidaOlvidada: true, autoClockOut: true })
    await expect(corregir(e, null)).rejects.toMatchObject({ statusCode: 409, code: 'PRIMERO_LA_SALIDA' })
  })
})

describe('dos veces, o dos personas', () => {
  it('mandarlo dos veces a la vez (respuesta perdida) lo cambia una', async () => {
    const e = await jornada([OLVIDADO])
    const rs = await Promise.all([1, 2].map(() => corregir(e, [cdmx('14:00'), cdmx('14:30')])))
    expect(rs.map(r => r.repetida).sort()).toEqual([false, true])
    expect(rs.map(r => r.totalHours)).toEqual([8.5, 8.5])
    expect(await bitacora()).toHaveLength(1)
    expect((await leer(e.id)).notes?.split('\n')).toHaveLength(1)
  })

  it('si alguien lo cambió mientras lo veía, se dice y no se pisa', async () => {
    const e = await jornada([OLVIDADO])
    await corregir(e, [cdmx('14:00'), cdmx('14:30')])
    await expect(corregir(e, [cdmx('14:00'), cdmx('15:00')])).rejects.toMatchObject({ statusCode: 409, code: 'DESCANSO_CAMBIO' })
    await expect(corregir(e, null)).rejects.toMatchObject({ code: 'DESCANSO_CAMBIO' })
    expect((await leer(e.id)).breaks[0].endTime).toEqual(cdmx('14:30'))
  })

  it('quitarlo dos veces lo quita una, y ya quitado no se corrige desde una pantalla vieja', async () => {
    const e = await jornada([OLVIDADO])
    const rs = await Promise.all([1, 2].map(() => corregir(e, null)))
    expect(rs.map(r => r.repetida).sort()).toEqual([false, true])
    await expect(corregir(e, [cdmx('14:00'), cdmx('14:30')])).rejects.toMatchObject({ code: 'DESCANSO_CAMBIO' })
    expect(await bitacora()).toHaveLength(1)
  })

  it('🔴 A lo corrige y pierde la respuesta, B lo regresa como estaba y llega el reintento de A: no pisa a B', async () => {
    const e = await jornada([OLVIDADO])
    await corregir(e, [cdmx('14:00'), cdmx('14:30')])
    const visto = (await leer(e.id)).breaks[0].updatedAt
    await corregir(e, [cdmx('14:00'), cdmx('18:00')], { visto })
    await expect(corregir(e, [cdmx('14:00'), cdmx('14:30')])).rejects.toMatchObject({ code: 'DESCANSO_CAMBIO' })
    expect((await leer(e.id)).breaks[0].endTime).toEqual(cdmx('18:00'))
  })
})

describe('lo que otros escriben después no deshace la corrección', () => {
  it('🔴 corregido hasta las 18:00, el sistema cierra a las 18:00 y el gerente pone la salida a las 19:00: sigue siendo de una hora', async () => {
    const e = await jornada([[cdmx('17:00'), null]], { clockOutTime: null, status: 'ON_BREAK', totalHours: null, breakMinutes: 0 })
    await corregir(e, [cdmx('17:00'), cdmx('18:00')])
    await prisma.timeEntry.update({
      where: { id: e.id },
      data: {
        clockOutTime: cdmx('18:00'),
        status: 'CLOCKED_OUT',
        totalHours: 8,
        breakMinutes: 60,
        autoClockOut: true,
        salidaOlvidada: true,
      },
    })
    const r = await corregirSalidaOlvidada({
      venueId: m.venueId,
      timeEntryId: e.id,
      clockOutTime: cdmx('19:00'),
      actorStaffId: m.owner,
      ahora: AHORA,
    } as never)
    expect(r.totalHours).toBe(9)
    expect((await leer(e.id)).breaks[0].endTime).toEqual(cdmx('18:00'))
  })

  const salidaDelCelular = (e: { id: string }, h: string, llave: string) =>
    registrarSalidaDeCampo(
      { staffId: m.ana, venueId: m.venueId } as never,
      { timeEntryId: e.id, llave, ocurrioAt: cdmx(h).toISOString(), origenHora: 'RELOJ_ANCLADO' } as never,
      AHORA,
    )

  it('🔴 corregir un descanso no es corregir la salida: el celular repite la suya y no le dicen que «no se usó»', async () => {
    const e = await jornada([OLVIDADO], { clockOutTime: null, status: 'CLOCKED_IN', totalHours: null, breakMinutes: 0 })
    await corregir(e, [cdmx('14:00'), cdmx('14:30')])
    expect(await salidaDelCelular(e, '18:00', 'llave-salida-1')).toMatchObject({ repetida: false, totalHours: 8.5 })
    expect(await salidaDelCelular(e, '18:00', 'llave-salida-1')).not.toHaveProperty('salidaNoUsada')
    // Y con la salida ya marcada en otro aparato, la del celular se rechaza como siempre: no regresa a «Salida olvidada».
    const otra = await jornada([OLVIDADO], {
      clockInTime: cdmx('09:00', '2026-12-14'),
      clockOutTime: cdmx('18:00', '2026-12-14'),
      breaks: { create: [{ startTime: cdmx('14:00', '2026-12-14'), endTime: cdmx('18:00', '2026-12-14') }] },
    })
    await corregir(otra, [cdmx('14:00', '2026-12-14'), cdmx('14:30', '2026-12-14')])
    await expect(salidaDelCelular(otra, '18:05', 'llave-salida-2')).rejects.toMatchObject({ code: 'YA_TIENE_SALIDA' })
    expect((await leer(otra.id)).salidaOlvidada).toBe(false)
  })

  it('si la salida real fue antes del fin que puso el gerente, sólo se descuenta hasta la salida, y lo que él escribió no cambia', async () => {
    const e = await jornada([[cdmx('17:00'), null]], { clockOutTime: null, status: 'ON_BREAK', totalHours: null, breakMinutes: 0 })
    await corregir(e, [cdmx('17:00'), cdmx('17:30')])
    expect(await salidaDelCelular(e, '17:15', 'llave-salida-3')).toMatchObject({ totalHours: 8 })
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 15, breaks: [{ startTime: cdmx('17:00'), endTime: cdmx('17:30') }] })
  })

  it('🔴 el cierre de olvidadas ya había leído el descanso viejo y el gerente lo corrige: la cierra ahí mismo, con lo corregido', async () => {
    const ayer = '2026-12-14'
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: m.ana, venueId: m.venueId }, select: { id: true } })
    const dia = { enabled: true, ranges: [{ open: '09:00', close: '18:00' }] }
    const weekly = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [d, dia]))
    await prisma.staffWorkSchedule.create({ data: { staffVenueId: sv.id, venueId: m.venueId, weekly } })
    const e = await jornada([], {
      clockInTime: cdmx('09:00', ayer),
      clockOutTime: null,
      status: 'CLOCKED_IN',
      totalHours: null,
      breakMinutes: 0,
      breaks: { create: [{ startTime: cdmx('14:00', ayer), endTime: cdmx('15:00', ayer) }] },
    })
    const cierre = (alLeer: () => Promise<unknown>) =>
      cerrarSalidasOlvidadasPendientes(AHORA, {
        timeEntry: {
          findMany: async (q: never) => {
            const pagina = (await prisma.timeEntry.findMany(q)) as unknown as { id: string }[]
            await alLeer()
            return pagina.filter(x => x.id === e.id)
          },
        },
        $transaction: (f: never) => prisma.$transaction(f),
      } as never)
    // Si la dejara abierta, la TPV la cerraría con la hora de ahora como una salida normal (Codex r2 #1).
    expect(await cierre(() => corregir(e, [cdmx('14:00', ayer), cdmx('14:30', ayer)]))).toEqual({ cerradas: 1, errores: 0 })
    const quedo = await leer(e.id)
    expect([Number(quedo.totalHours), quedo.breakMinutes, quedo.salidaOlvidada]).toEqual([8.5, 30, true])
  })

  it('🔴 la salida automática del negocio y la corrección en el mismo instante: gane quien gane, las horas cuadran con los descansos', async () => {
    for (let vuelta = 0; vuelta < 6; vuelta++) {
      const e = await jornada([[cdmx('14:00'), null]], {
        clockOutTime: null,
        status: 'ON_BREAK',
        totalHours: null,
        breakMinutes: 0,
        clockInTime: cdmx('09:00', `2026-12-0${vuelta + 1}`),
        breaks: { create: [{ startTime: cdmx('14:00', `2026-12-0${vuelta + 1}`) }] },
      })
      const dia = `2026-12-0${vuelta + 1}`
      const abierta = await leer(e.id)
      const [cierre, correccion] = await Promise.allSettled([
        prisma.$transaction(tx => cerrarEntrada(tx, abierta, { clockOutTime: cdmx('18:00', dia) })),
        corregir(e, [cdmx('14:00', dia), cdmx('14:30', dia)]),
      ])
      expect(cierre.status).toBe('fulfilled')
      const quedo = await leer(e.id)
      const minutos = quedo.breaks.reduce((t, b) => t + (+b.endTime! - +b.startTime) / 60_000, 0)
      expect([Number(quedo.totalHours), quedo.breakMinutes, quedo.status]).toEqual([9 - minutos / 60, minutos, 'CLOCKED_OUT'])
      if (correccion.status === 'fulfilled') expect(minutos).toBe(30)
      else expect(correccion.reason).toMatchObject({ statusCode: 409 })
    }
  })
})

// hz:47a60776:D7 — nadie marcó ese descanso: lo agrega el gerente.
describe('agregar el que faltó', () => {
  let n = 0
  const llave = () => `0d7a0000-0000-4000-8000-${String(++n).padStart(12, '0')}`
  const agregar = (e: { id: string }, [startTime, endTime]: Tramo, cambios: Partial<Parameters<typeof agregarDescanso>[0]> = {}) =>
    agregarDescanso({
      venueId: m.venueId,
      timeEntryId: e.id,
      llave: llave(),
      despues: { startTime, endTime: endTime! },
      motivo: 'No lo marcó',
      actorStaffId: m.owner,
      ahora: AHORA,
      ...cambios,
    })
  const agregados = () => prisma.activityLog.findMany({ where: { action: 'TIME_ENTRY_BREAK_ADDED', venueId: m.venueId } })
  const sinDescansos = (cambios: Record<string, unknown> = {}) => jornada([], { totalHours: 9, breakMinutes: 0, ...cambios })
  const enTurno = { clockOutTime: null, status: 'CLOCKED_IN', totalHours: null }

  it('turno cerrado: las horas bajan en la checada y en Nómina, y queda quién, cuándo y por qué', async () => {
    const e = await sinDescansos({ notes: 'Llegó en bici' })
    const r = await agregar(e, [cdmx('14:00'), cdmx('14:30')])
    expect(r).toEqual({ timeEntryId: e.id, totalHours: 8.5, breakMinutes: 30, rechazada: false, repetida: false })
    const quedo = await leer(e.id)
    expect(quedo).toMatchObject({ status: 'CLOCKED_OUT', breakMinutes: 30, clockOutTime: cdmx('18:00') })
    expect(Number(quedo.totalHours)).toBe(8.5)
    expect(quedo.breaks).toMatchObject([{ startTime: cdmx('14:00'), endTime: cdmx('14:30'), corregidoAt: AHORA, horaDelAparato: false }])
    expect(quedo.notes).toBe('Llegó en bici\nDescanso agregado por owner QA el 15/12/2026: 14:00 a 14:30. No lo marcó')
    const nomina = await getPayrollSummary(m.venueId, '2026-12-15', '2026-12-15')
    expect(nomina.rows.find(f => f.staffId === m.ana)).toMatchObject({ hoursWorked: 8.5, breakMinutes: 30 })
    expect(await agregados()).toMatchObject([
      {
        staffId: m.owner,
        entity: 'TimeEntry',
        entityId: e.id,
        data: {
          staffId: m.ana,
          breakId: quedo.breaks[0].id,
          antes: { totalHours: 9 },
          despues: { startTime: cdmx('14:00').toISOString(), endTime: cdmx('14:30').toISOString(), totalHours: 8.5 },
          motivo: 'No lo marcó',
        },
      },
    ])
    expect(await bitacora()).toEqual([])
  })

  it('se suma a los que ya tenía, y luego se corrige o se quita como cualquiera', async () => {
    const e = await jornada([[cdmx('11:00'), cdmx('11:20')]], { totalHours: 8.67, breakMinutes: 20 })
    expect(await agregar(e, [cdmx('14:00'), cdmx('14:40')])).toMatchObject({ breakMinutes: 60, totalHours: 8 })
    const nuevo = (await leer(e.id)).breaks[1]
    const suyo = { breakId: nuevo.id, visto: nuevo.updatedAt }
    expect(await corregir(e, [cdmx('14:00'), cdmx('14:10')], suyo)).toMatchObject({ breakMinutes: 30, totalHours: 8.5 })
  })

  it('con la persona en turno: sus horas salen al marcar la salida; si está en otro descanso, sigue «En descanso»', async () => {
    const e = await sinDescansos(enTurno)
    expect(await agregar(e, [cdmx('14:00'), cdmx('14:30')])).toMatchObject({ totalHours: null, breakMinutes: null })
    const abierta = await leer(e.id)
    expect(abierta).toMatchObject({ status: 'CLOCKED_IN', clockOutTime: null })
    await prisma.$transaction(tx => cerrarEntrada(tx, abierta, { clockOutTime: cdmx('18:00') }))
    expect(Number((await leer(e.id)).totalHours)).toBe(8.5)

    const otra = await jornada([], {
      ...{ ...enTurno, status: 'ON_BREAK', breakMinutes: 0, clockInTime: cdmx('19:00') },
      breaks: { create: [{ startTime: cdmx('19:50') }] },
    })
    await agregar(otra, [cdmx('19:10'), cdmx('19:20')])
    expect(await leer(otra.id)).toMatchObject({ status: 'ON_BREAK', breaks: [{ endTime: cdmx('19:20') }, { endTime: null }] })
    await expect(agregar(otra, [cdmx('19:55'), cdmx('20:00')])).rejects.toMatchObject({ code: 'DESCANSO_SE_ENCIMA' })
  })

  it.each<[string, Tramo, string]>([
    ['el fin antes del inicio', [cdmx('14:30'), cdmx('14:00')], 'FIN_ANTES_DEL_INICIO'],
    ['de cero minutos', [cdmx('14:00'), cdmx('14:00')], 'FIN_ANTES_DEL_INICIO'],
    ['antes de la entrada', [cdmx('08:30'), cdmx('09:30')], 'DESCANSO_FUERA_DEL_TURNO'],
    ['después de la salida', [cdmx('17:30'), cdmx('18:30')], 'DESCANSO_FUERA_DEL_TURNO'],
    ['encima de otro', [cdmx('11:10'), cdmx('11:40')], 'DESCANSO_SE_ENCIMA'],
  ])('no deja: %s', async (_caso, tramo, code) => {
    const e = await jornada([[cdmx('11:00'), cdmx('11:20')]], { totalHours: 8.67, breakMinutes: 20 })
    await expect(agregar(e, tramo)).rejects.toMatchObject({ code })
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 20, notes: null, breaks: [{ endTime: cdmx('11:20') }] })
    expect(await agregados()).toEqual([])
  })

  it('en el futuro, el suyo, en otro negocio o con la salida olvidada: no', async () => {
    const e = await sinDescansos(enTurno)
    await expect(agregar(e, [cdmx('19:30'), cdmx('20:30')])).rejects.toMatchObject({ code: 'DESCANSO_FUERA_DEL_TURNO' })
    const bien: Tramo = [cdmx('14:00'), cdmx('14:30')]
    await expect(agregar(e, bien, { actorStaffId: m.ana })).rejects.toMatchObject({ statusCode: 403, code: 'SELF_VALIDATION_FORBIDDEN' })
    await expect(agregar(e, bien, { venueId: 'cmotronegocio000000000000' })).rejects.toMatchObject({ statusCode: 404 })
    const olvidada = await sinDescansos({ salidaOlvidada: true, autoClockOut: true })
    await expect(agregar(olvidada, bien)).rejects.toMatchObject({ statusCode: 409, code: 'PRIMERO_LA_SALIDA' })
  })

  it('el que ya marcó la persona, aunque traiga segundos, no se agrega otra vez', async () => {
    const mas = (d: Date, s: number) => new Date(+d + s * 1000)
    const e = await jornada([[mas(cdmx('14:00'), 20), mas(cdmx('14:30'), 10)]], { totalHours: 8.5, breakMinutes: 30 })
    expect(await agregar(e, [cdmx('14:00'), cdmx('14:30')])).toEqual({
      timeEntryId: e.id,
      totalHours: 8.5,
      breakMinutes: 30,
      rechazada: false,
      repetida: true,
    })
    expect((await leer(e.id)).breaks).toHaveLength(1)
  })

  it('🔴 el mismo guardado dos veces a la vez (respuesta perdida) lo agrega una', async () => {
    const e = await sinDescansos()
    const misma = { llave: llave() }
    const rs = await Promise.all([1, 2].map(() => agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)))
    expect(rs.map(r => r.repetida).sort()).toEqual([false, true])
    expect(rs.map(r => r.totalHours)).toEqual([8.5, 8.5])
    expect((await leer(e.id)).breaks).toHaveLength(1)
    expect(await agregados()).toHaveLength(1)
  })

  it('🔴 y también si se ajustó a la orilla de otro descanso (los segundos que no se ven): repetirlo no choca consigo mismo', async () => {
    const e = await jornada([[new Date('2026-12-15T14:29:10-06:00'), cdmx('14:45')]], { totalHours: 8.74, breakMinutes: 16 })
    const misma = { llave: llave() }
    const primera = await agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)
    expect(primera.repetida).toBe(false)
    // Con la misma ventana, con otra (la cerró y la volvió a abrir) y sin llave (la IA conectada).
    for (const quien of [misma, { llave: llave() }, {}]) {
      expect(await agregar(e, [cdmx('14:00'), cdmx('14:30')], quien)).toEqual({ ...primera, repetida: true })
    }
    // Pero uno que de verdad es otro sigue sin caber.
    await expect(agregar(e, [cdmx('14:10'), cdmx('14:30')])).rejects.toMatchObject({ code: 'DESCANSO_SE_ENCIMA' })
    expect((await leer(e.id)).breaks).toHaveLength(2)
  })

  it('🔴 y si por esos segundos quedó de menos de un minuto, repetirlo también contesta «ya estaba»', async () => {
    const e = await jornada([[new Date('2026-12-15T14:29:45-06:00'), cdmx('14:45')]], { totalHours: 8.75, breakMinutes: 15 })
    const misma = { llave: llave() }
    const primera = await agregar(e, [cdmx('14:29'), cdmx('14:30')], misma)
    expect(primera.repetida).toBe(false)
    for (const quien of [misma, { llave: llave() }, {}]) {
      expect(await agregar(e, [cdmx('14:29'), cdmx('14:30')], quien)).toEqual({ ...primera, repetida: true })
    }
    expect((await leer(e.id)).breaks).toHaveLength(2)
  })

  it('🔴 a la misma hora del mismo día pero de OTRO mes no es el mismo: queda fuera del turno, no «ya estaba»', async () => {
    const e = await jornada([[cdmx('14:00'), cdmx('14:30')]], { totalHours: 8.5, breakMinutes: 30 })
    const noviembre = (hora: string) => new Date(`2026-11-15T${hora}:00-06:00`)
    await expect(agregar(e, [noviembre('14:00'), noviembre('14:30')], { llave: llave() })).rejects.toMatchObject({
      code: 'DESCANSO_FUERA_DEL_TURNO',
    })
  })

  it('🔴 Tijuana, la noche en que la 1:00 pasa dos veces: el que se lee igual en la lista ya está, no se descuenta otra vez', async () => {
    await prisma.venue.update({ where: { id: m.venueId }, data: { timezone: 'America/Tijuana' } })
    // 22:00 a 3:00 (seis horas de verdad). La persona marcó 1:10 a 1:30 de la SEGUNDA vuelta (UTC-8); el gerente escribe la primera (UTC-7).
    const segunda: Tramo = [new Date('2026-11-01T09:10:20Z'), new Date('2026-11-01T09:30:05Z')]
    const e = await jornada([segunda], {
      clockInTime: new Date('2026-11-01T05:00:00Z'),
      clockOutTime: new Date('2026-11-01T11:00:00Z'),
      totalHours: 5.67,
      breakMinutes: 20,
    })
    const r = await agregar(e, [new Date('2026-11-01T08:10:00Z'), new Date('2026-11-01T08:30:00Z')], { llave: llave() })
    expect(r).toMatchObject({ repetida: true, totalHours: 5.67, breakMinutes: 20 })
    expect((await leer(e.id)).breaks).toHaveLength(1)
  })

  it('🔴 contesta con lo que quedó, también si la checada está rechazada: sus horas no cuentan en Nómina', async () => {
    const e = await sinDescansos()
    await prisma.timeEntry.update({ where: { id: e.id }, data: { validationStatus: 'REJECTED' } })
    const como = { totalHours: 8.5, rechazada: true }
    expect(await agregar(e, [cdmx('14:00'), cdmx('14:30')])).toMatchObject({ ...como, repetida: false })
    expect(await agregar(e, [cdmx('14:00'), cdmx('14:30')])).toMatchObject({ ...como, repetida: true })
    expect(await corregir(await leer(e.id), null)).toMatchObject({ totalHours: 9, rechazada: true })
  })

  it('🔴 A lo agrega y pierde la respuesta, B lo corrige o lo quita, y llega el reintento de A: no lo agrega otra vez', async () => {
    for (const deB of [[cdmx('14:00'), cdmx('14:10')] as Tramo, null]) {
      const e = await sinDescansos()
      const misma = { llave: llave() }
      await agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)
      await corregir(await leer(e.id), deB)
      await expect(agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)).rejects.toMatchObject({
        statusCode: 409,
        code: 'DESCANSO_YA_GUARDADO',
        message: expect.stringContaining(deB ? 'ahora va de 14:00 a 14:10' : 'otra persona lo quitó'),
      })
      expect((await leer(e.id)).breaks).toHaveLength(1)
      await prisma.timeEntry.delete({ where: { id: e.id } })
    }
  })

  it('🔴 se pierde la respuesta y, antes de repetir, cambia las horas: dice cómo quedó, ni otro descanso ni un «listo» falso', async () => {
    const e = await sinDescansos()
    const misma = { llave: llave() }
    await agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)
    for (const otras of [[cdmx('14:00'), cdmx('15:00')] as Tramo, [cdmx('16:00'), cdmx('16:30')] as Tramo]) {
      await expect(agregar(e, otras, misma)).rejects.toMatchObject({
        code: 'DESCANSO_YA_GUARDADO',
        message: 'Ese descanso ya se había guardado: ahora va de 14:00 a 14:30. Revísalo en la lista.',
      })
    }
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 30, breaks: [{ endTime: cdmx('14:30') }] })
  })

  it('🔴 y si las horas que escribe después son las de OTRO descanso que ya estaba: dice que el suyo sí entró, no «listo»', async () => {
    const e = await sinDescansos()
    await agregar(e, [cdmx('11:00'), cdmx('11:15')])
    const misma = { llave: llave() }
    await agregar(e, [cdmx('14:00'), cdmx('14:30')], misma)
    await expect(agregar(e, [cdmx('11:00'), cdmx('11:15')], misma)).rejects.toMatchObject({
      code: 'DESCANSO_YA_GUARDADO',
      message: 'Ese descanso ya se había guardado: ahora va de 14:00 a 14:30. Revísalo en la lista.',
    })
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 45 })
  })

  it('🔴 dos gerentes agregan a la vez dos que se enciman: entra uno', async () => {
    const e = await sinDescansos()
    const rs = await Promise.allSettled([agregar(e, [cdmx('14:00'), cdmx('14:30')]), agregar(e, [cdmx('14:15'), cdmx('14:45')])])
    expect(rs.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(rs.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'DESCANSO_SE_ENCIMA' } })
    expect(await leer(e.id)).toMatchObject({ breakMinutes: 30, breaks: [{}] })
  })

  it('🔴 la salida y el descanso agregado en el mismo instante: gane quien gane, las horas cuadran con los descansos', async () => {
    for (let vuelta = 1; vuelta <= 6; vuelta++) {
      const dia = `2026-12-0${vuelta}`
      const e = await sinDescansos({ ...enTurno, clockInTime: cdmx('09:00', dia) })
      const abierta = await leer(e.id)
      const [cierre, alta] = await Promise.allSettled([
        prisma.$transaction(tx => cerrarEntrada(tx, abierta, { clockOutTime: cdmx('18:00', dia) })),
        agregar(e, [cdmx('14:00', dia), cdmx('14:30', dia)]),
      ])
      expect(cierre.status).toBe('fulfilled')
      const quedo = await leer(e.id)
      const minutos = quedo.breaks.reduce((t, b) => t + (+b.endTime! - +b.startTime) / 60_000, 0)
      expect([Number(quedo.totalHours), quedo.breakMinutes, quedo.status]).toEqual([9 - minutos / 60, minutos, 'CLOCKED_OUT'])
      if (alta.status === 'fulfilled') expect(minutos).toBe(30)
      else expect(alta.reason).toMatchObject({ statusCode: 409 })
    }
  })
})
