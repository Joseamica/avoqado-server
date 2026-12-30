/** hz:47a60776:D7 · «Agregar descanso» desde la IA: antes del «sí» dice de quién, de qué hora a qué hora y cómo quedan sus horas. */
import { registerStaffTools } from '@/mcp/tools/staff'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('descansos', registerStaffTools)
const cdmx = (hora: string) => new Date(`2026-12-15T${hora}:00-06:00`)
const enLaBase = (hora: string) => cdmx(hora).toISOString().slice(0, 19)
const limpiar = () => prisma.timeEntry.deleteMany({ where: { venueId: mundo.m.venueId } })
beforeEach(limpiar)
afterAll(async () => {
  if (mundo.m) await limpiar()
})

const nombreDeAna = async () => {
  const { firstName, lastName } = await prisma.staff.findUniqueOrThrow({ where: { id: mundo.m.ana } })
  return `${firstName} ${lastName}`.trim()
}
const checada = (datos: { clockOutTime: Date | null; totalHours: number | null; status: 'CLOCKED_IN' | 'CLOCKED_OUT' }) =>
  prisma.timeEntry.create({ data: { venueId: mundo.m.venueId, staffId: mundo.m.ana, clockInTime: cdmx('09:00'), ...datos } })
const cerrada = () => checada({ clockOutTime: cdmx('18:00'), totalHours: 9, status: 'CLOCKED_OUT' })
const pedir = (timeEntryId: string) => ({
  ...{ venueId: mundo.m.venueId, timeEntryId, reason: 'No lo marcó' },
  ...{ start: '2026-12-15T14:00', end: '2026-12-15T14:30' },
})

async function agrega(
  timeEntryId: string,
  horas: { de: number; a: number; dice: [string, string] } | null,
): Promise<{ c: typeof mundo.c } & Caso> {
  const persona = await nombreDeAna()
  const { firstName, lastName } = await prisma.staff.findUniqueOrThrow({ where: { id: mundo.m.owner } })
  const [inicio, fin] = ['15/12/2026 14:00', '15/12/2026 14:30']
  return {
    c: mundo.c,
    pedir: pedir(timeEntryId),
    mensaje: [
      {
        dice: `Vas a agregar un descanso de ${persona}: ${inicio} a ${fin}.`,
        guarda: { tabla: 'time_entry_breaks', es: { timeEntryId }, a: { startTime: enLaBase('14:00'), endTime: enLaBase('14:30') } },
      },
      horas
        ? {
            dice: `Sus horas trabajadas pasan de ${horas.dice[0]} a ${horas.dice[1]}, y así cuentan en la nómina.`,
            guarda: {
              tabla: 'time_entries',
              es: { id: timeEntryId },
              de: { totalHours: horas.de },
              a: { totalHours: horas.a, breakMinutes: 30 },
            },
          }
        : {
            dice: 'Sigue en turno: sus horas se calculan cuando marque su salida.',
            sigueIgual: { tabla: 'time_entries', es: { id: timeEntryId, clockOutTime: null, totalHours: null, status: 'CLOCKED_IN' } },
          },
      {
        dice: 'Queda anotado por qué: No lo marcó.',
        guarda: {
          tabla: 'time_entries',
          es: { id: timeEntryId },
          de: { notes: null },
          a: {
            notes: expect.stringMatching(
              new RegExp(`^Descanso agregado por ${`${firstName} ${lastName}`.trim()} el .*: 14:00 a 14:30\\. No lo marcó$`),
            ),
          },
        },
      },
    ],
    datos: {
      preview: { persona, inicio, fin, horasTrabajadas: horas && { antes: horas.dice[0], ahora: horas.dice[1] }, motivo: 'No lo marcó' },
    },
    conocidos: [mundo.m.venueId, mundo.m.ana, mundo.m.owner],
    interno: { 'time_entry_breaks.corregidoAt': 'cuándo lo puso el gerente: desde ahí ningún aparato lo mueve' },
    contesta: { ok: true, alreadyExisted: false, timeEntryId, totalHours: horas?.a ?? null, breakMinutes: horas ? 30 : null },
  }
}

ensena('add_break', 'ya salió: cambian sus horas', ['venueId', 'timeEntryId', 'start', 'end', 'reason'], async () =>
  agrega((await cerrada()).id, { de: 9, a: 8.5, dice: ['9 h', '8 h 30 min'] }),
)
ensena('add_break', 'sigue en turno: sus horas salen al marcar su salida', ['venueId', 'timeEntryId', 'start', 'end', 'reason'], async () =>
  agrega((await checada({ clockOutTime: null, totalHours: null, status: 'CLOCKED_IN' })).id, null),
)

it('add_break · si sus horas cambian antes del «sí», no lo agrega y pide otra vista previa', async () => {
  const { id } = await cerrada()
  await comprobarQueSeDetiene(mundo.c, 'add_break', {
    pedir: pedir(id),
    entretanto: () => prisma.timeEntry.update({ where: { id }, data: { clockOutTime: cdmx('19:00'), totalHours: 10 } }),
  })
})

it('🔴 add_break y correct_break · si rechazan la checada antes del «sí», no se guarda; con otra vista previa, el siguiente «sí» sí', async () => {
  const { id } = await cerrada()
  const b = await prisma.timeEntryBreak.create({ data: { timeEntryId: id, startTime: cdmx('11:00'), endTime: cdmx('12:00') } })
  const corrige = { venueId: mundo.m.venueId, timeEntryId: id, breakId: b.id, end: '2026-12-15T11:30', reason: 'Olvidó terminarlo' }
  for (const [herramienta, pide] of [
    ['correct_break', corrige],
    ['add_break', pedir(id)],
  ] as const) {
    await prisma.timeEntry.update({ where: { id }, data: { validationStatus: 'PENDING' } })
    await comprobarQueSeDetiene(mundo.c, herramienta, {
      pedir: pide,
      entretanto: () => prisma.timeEntry.update({ where: { id }, data: { validationStatus: 'REJECTED' } }),
    })
    const otra = await mundo.c.call(herramienta, pide)
    expect(otra.message).toContain('Está rechazada: sus horas no cuentan en la nómina.')
    expect(
      await mundo.c.call(herramienta, { ...otra.confirmationArguments, confirm: true, confirmationToken: otra.confirmationToken }),
    ).toMatchObject({ ok: true, message: 'Está rechazada: sus horas no cuentan en la nómina.' })
  }
  expect(await prisma.timeEntryBreak.count({ where: { timeEntryId: id } })).toBe(2)
})

it('🔴 correct_break · sólo se dijo el fin y otra persona movió el inicio antes del «sí»: no se guarda; con otra vista previa, el siguiente «sí» sí', async () => {
  const { id } = await cerrada()
  const b = await prisma.timeEntryBreak.create({ data: { timeEntryId: id, startTime: cdmx('14:00'), endTime: cdmx('15:00') } })
  const pide = { venueId: mundo.m.venueId, timeEntryId: id, breakId: b.id, end: '2026-12-15T14:30', reason: 'Volvió antes' }
  await comprobarQueSeDetiene(mundo.c, 'correct_break', {
    pedir: pide,
    entretanto: () => prisma.timeEntryBreak.update({ where: { id: b.id }, data: { startTime: cdmx('13:50') } }),
  })
  const otra = await mundo.c.call('correct_break', pide)
  expect(otra.preview).toMatchObject({ despues: '15/12/2026 13:50 a 15/12/2026 14:30' })
  const si = { ...otra.confirmationArguments, confirm: true, confirmationToken: otra.confirmationToken }
  expect(await mundo.c.call('correct_break', si)).toMatchObject({ ok: true, breakMinutes: 40 })
})

it('🔴 add_break y correct_break · si el siguiente descanso empieza a segundos, enseña las horas que de verdad quedan; pedirlo otra vez ya está', async () => {
  const { id } = await cerrada()
  const marcado = (de: string, a: string) =>
    prisma.timeEntryBreak.create({
      data: { timeEntryId: id, startTime: new Date(`2026-12-15T${de}-06:00`), endTime: new Date(`2026-12-15T${a}-06:00`) },
    })
  await marcado('14:29:10', '14:40:00')
  const b = await marcado('11:00:00', '11:20:00')
  await marcado('11:29:10', '11:40:00')
  const corrige = { venueId: mundo.m.venueId, timeEntryId: id, breakId: b.id, end: '2026-12-15T11:30', reason: 'Volvió después' }
  for (const [herramienta, pide, ve, yaEstaba] of [
    ['add_break', pedir(id), { fin: '15/12/2026 14:29' }, 'alreadyExisted'],
    ['correct_break', corrige, { despues: '15/12/2026 11:00 a 15/12/2026 11:29' }, 'alreadyDone'],
  ] as const) {
    const vista = await mundo.c.call(herramienta, pide)
    expect(vista.preview).toMatchObject(ve)
    expect(vista.message).toMatch(/a 15\/12\/2026 1[14]:29\./)
    const si = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    expect(await mundo.c.call(herramienta, si)).toMatchObject({ ok: true, [yaEstaba]: false })
    expect(await mundo.c.call(herramienta, pide)).toMatchObject({ ok: true, [yaEstaba]: true })
  }
})

it('add_break · si la persona sí lo había marcado, lo dice y no pide un «sí»', async () => {
  const { id } = await cerrada()
  await prisma.timeEntryBreak.create({ data: { timeEntryId: id, startTime: cdmx('14:00'), endTime: cdmx('14:30') } })
  expect(await mundo.c.call('add_break', pedir(id))).toMatchObject({ ok: true, alreadyExisted: true })
  expect(await prisma.timeEntryBreak.count({ where: { timeEntryId: id } })).toBe(1)
})
