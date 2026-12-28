/** hz:39ee10e9:D9 · `set_aggregator_capacity_rule`: cuántos lugares se ofrecen a los socios, a cuántas clases les cambia y quién lo recibe después. */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { registerPassIntegrationTools } from '@/mcp/tools/passIntegrations'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { categoria } from '../../commission/_mundoComisiones'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const HERRAMIENTA = 'set_aggregator_capacity_rule'
const limpiar = async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.aggregatorCapacityRule.deleteMany({ where })
  await prisma.aggregatorConnection.deleteMany({ where })
  await prisma.classSession.deleteMany({ where })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('cupo-de-pases', registerPassIntegrationTools)
beforeEach(limpiar)

let n = 0
/** Una clase dentro de `dias` días a esa hora del negocio, de una actividad ligada (o no) a los proveedores. */
async function clase(dias: number, hora: string, { capacity = 10, productId }: { capacity?: number; productId?: string } = {}) {
  const { venueId } = mundo.m
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
  const dia = formatInTimeZone(new Date(Date.now() + dias * 86_400_000), timezone, 'yyyy-MM-dd')
  const startsAt = fromZonedTime(`${dia}T${hora}:00.000`, timezone)
  const yoga =
    productId ??
    (
      await prisma.product.create({
        data: {
          venueId,
          categoryId: await categoria(mundo.m),
          name: 'Yoga',
          sku: `yoga-${++n}-${Date.now()}`,
          price: 200,
          type: 'CLASS',
        },
      })
    ).id
  const { id } = await prisma.classSession.create({
    data: { venueId, productId: yoga, startsAt, endsAt: new Date(+startsAt + 3_600_000), duration: 60, capacity },
  })
  return {
    ...{ id, productId: yoga, weekday: Number(formatInTimeZone(startsAt, timezone, 'i')) % 7 },
    dia: formatInTimeZone(startsAt, timezone, 'EEEE', { locale: es }),
    cuando: formatInTimeZone(startsAt, timezone, "EEEE d 'de' MMMM 'de' yyyy 'a las' HH:mm", { locale: es }),
    corta: formatInTimeZone(startsAt, timezone, 'yyyy-MM-dd HH:mm'),
  }
}
/** El negocio conectado a ese proveedor, con esa actividad ligada. */
const conectado = (provider: 'TOTALPASS' | 'WELLHUB', productId?: string) =>
  prisma.aggregatorConnection.create({
    data: {
      ...{ venueId: mundo.m.venueId, provider, status: 'ACTIVE', webhookToken: `d9-${provider}-${++n}-${Date.now()}` },
      ...(productId && { productLinks: { create: { venueId: mundo.m.venueId, productId, externalPlanId: '1' } } }),
    },
  })
const regla = (scope: 'DEFAULT' | 'WEEKLY' | 'SESSION', maxSpots: number, mas: object = {}) =>
  prisma.aggregatorCapacityRule.create({ data: { venueId: mundo.m.venueId, scope, maxSpots, ...mas } })
const plural = (dia: string) => (dia.endsWith('o') ? `${dia}s` : dia)

const interno: Caso['interno'] = {
  'AggregatorOutbox.coalesceKey': 'el encargo de avisarle al proveedor',
  'AggregatorOutbox.scheduledAt': 'el encargo de avisarle al proveedor',
}
/** El encargo de avisarle a esos proveedores de esas clases: sale después de guardar. */
const seEncarga = (conexiones: { id: string }[], clases: { id: string }[]): Efecto[] =>
  conexiones.flatMap(({ id: connectionId }) =>
    clases.map(({ id: classSessionId }) => ({
      ...{ tabla: 'AggregatorOutbox', es: { venueId: mundo.m.venueId, connectionId, classSessionId, operation: 'SYNC_SESSION' } },
      a: { status: 'PENDING' },
    })),
  )
const laRegla = (scope: string, de: number | null, a: number | null, mas: object = {}): Efecto => ({
  ...{ tabla: 'AggregatorCapacityRule', es: { venueId: mundo.m.venueId, scope, ...mas } },
  ...(de !== null && { de: { maxSpots: de } }),
  a: a === null ? null : { maxSpots: a },
})
const contesta = (regla: string, resultado: string, message: string) => ({ ok: true, regla, resultado, message: `Listo: ${message}` })
const PARA_EL_ASISTENTE = { instruccion: 'Llama de nuevo con confirm:true para guardar.' }
const SOCIOS = 'los socios de TotalPass y Wellhub'

ensena('set_aggregator_capacity_rule', 'baja el tope general', ['venueId', 'scope=DEFAULT', 'maxSpots'], async () => {
  const [una, otra] = [await clase(3, '09:00'), await clase(4, '09:00')]
  const totalpass = await conectado('TOTALPASS', una.productId)
  // La de mañana tiene su propia regla, y la de «otra» no está ligada: a ninguna le cambia.
  const propia = await clase(1, '18:00', { productId: una.productId })
  const igual = await clase(5, '09:00', { productId: una.productId })
  await regla('DEFAULT', 4)
  await regla('WEEKLY', 6, { weekday: propia.weekday, startMinute: 18 * 60 })
  expect(otra.productId).not.toBe(una.productId)
  return {
    ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
    pedir: { venueId: mundo.m.venueId, scope: 'DEFAULT', maxSpots: 2 },
    mensaje: [
      { dice: `En general, ${SOCIOS} pasan de tener hasta 4 lugares por clase a tener hasta 2.`, guarda: laRegla('DEFAULT', 4, 2) },
      {
        dice: 'Los días y las horas con su propia regla se quedan igual.',
        sigueIgual: { tabla: 'AggregatorCapacityRule', es: { scope: 'WEEKLY', maxSpots: 6 } },
      },
      { dice: 'Hoy le cambia a 2 clases de los próximos 14 días.', regla: 'las ligadas sin regla propia; se siguen creando clases' },
      { dice: 'Quien ya reservó conserva su lugar.', regla: 'el tope sólo limita reservas nuevas' },
      {
        dice: 'Si con eso cambian los lugares que se les ofrecen, se le manda a TotalPass en los próximos minutos: aquí no se confirma que ya lo tenga.',
        guarda: seEncarga([totalpass], [una, propia, igual]),
      },
    ],
    datos: { ...PARA_EL_ASISTENTE, preview: { regla: 'Tope general', actual: '4 lugar(es)', nuevo: '2 lugar(es)' } },
    contesta: contesta(
      'Tope general',
      '2 lugar(es)',
      `en general, ${SOCIOS} tienen hasta 2 lugares. Si con eso cambian los lugares que se les ofrecen, se le manda a TotalPass en los próximos minutos: aquí no se confirma que ya lo tenga.`,
    ),
  }
})

ensena(
  'set_aggregator_capacity_rule',
  'límite nuevo a una hora, con los dos proveedores',
  ['venueId', 'scope=WEEKLY', 'weekday', 'startTime', 'maxSpots'],
  async () => {
    const s = await clase(3, '09:00')
    const dos = [await conectado('TOTALPASS', s.productId), await conectado('WELLHUB', s.productId)]
    await regla('DEFAULT', 1)
    const donde = `os ${plural(s.dia)} a las 09:00`
    return {
      ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
      pedir: { venueId: mundo.m.venueId, scope: 'WEEKLY', weekday: s.weekday, startTime: '09:00', maxSpots: 3 },
      mensaje: [
        {
          dice: `L${donde}, ${SOCIOS} tendrán hasta 3 lugares por clase.`,
          guarda: laRegla('WEEKLY', null, 3, { weekday: s.weekday, startMinute: 540 }),
        },
        {
          dice: 'Hoy se usa el tope general: 1 lugar por clase.',
          sigueIgual: { tabla: 'AggregatorCapacityRule', es: { scope: 'DEFAULT', maxSpots: 1 } },
        },
        { dice: 'Hoy le cambia a 1 clase de los próximos 14 días.', regla: 'las ligadas a esa hora; se siguen creando clases' },
        {
          dice: 'Si con eso cambian los lugares que se les ofrecen, se les manda a TotalPass y Wellhub en los próximos minutos: aquí no se confirma que ya lo tengan.',
          guarda: seEncarga(dos, [s]),
        },
      ],
      datos: {
        ...PARA_EL_ASISTENTE,
        preview: { regla: `${s.dia} 09:00`, actual: 'sin excepción (se usa el tope general (1 lugar(es)))', nuevo: '3 lugar(es)' },
      },
      contesta: contesta(
        ...([
          `${s.dia} 09:00`,
          '3 lugar(es)',
          `l${donde}, ${SOCIOS} tienen hasta 3 lugares. Si con eso cambian los lugares que se les ofrecen, se les manda a TotalPass y Wellhub en los próximos minutos: aquí no se confirma que ya lo tengan.`,
        ] as const),
      ),
    }
  },
)

ensena(
  'set_aggregator_capacity_rule',
  'se quita el límite de todo un día y nadie está ligado',
  ['venueId', 'scope=WEEKLY', 'weekday', 'maxSpots'],
  async () => {
    const s = await clase(3, '09:00')
    await regla('WEEKLY', 2, { weekday: s.weekday, startMinute: null })
    const donde = `os ${plural(s.dia)}, todo el día`
    return {
      ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
      pedir: { venueId: mundo.m.venueId, scope: 'WEEKLY', weekday: s.weekday, maxSpots: null },
      mensaje: [
        {
          dice: `L${donde}, se quita el límite de 2 lugares por clase para ${SOCIOS}.`,
          guarda: laRegla('WEEKLY', 2, null, { weekday: s.weekday }),
        },
        { dice: 'Sin él, se les ofrecen todos los lugares libres.', regla: 'no queda otra regla' },
        { dice: 'Hoy no le cambia a ninguna clase de los próximos 14 días.', regla: 'no hay ninguna clase ligada' },
      ],
      datos: {
        ...PARA_EL_ASISTENTE,
        preview: {
          ...{ regla: `${s.dia} todo el día`, actual: '2 lugar(es)' },
          nuevo: 'se quita la excepción (se usa el tope general (sin tope (todos los lugares libres)))',
        },
      },
      contesta: contesta(
        `${s.dia} todo el día`,
        'se quita la excepción (se usa el tope general (sin tope (todos los lugares libres)))',
        `l${donde}, se quitó el límite de 2 lugares por clase para ${SOCIOS}. Se les ofrecen todos los lugares libres.`,
      ),
    }
  },
)

ensena(
  'set_aggregator_capacity_rule',
  'una sola clase, con más de los que caben',
  ['venueId', 'scope=SESSION', 'classSessionId', 'maxSpots'],
  async () => {
    const s = await clase(30, '09:00', { capacity: 6 })
    const totalpass = await conectado('TOTALPASS', s.productId)
    await regla('SESSION', 2, { classSessionId: s.id })
    const donde = `n «Yoga» del ${s.cuando}`
    return {
      ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId, s.id] },
      pedir: { venueId: mundo.m.venueId, scope: 'SESSION', classSessionId: s.id, maxSpots: 8 },
      mensaje: [
        {
          dice: `E${donde}, ${SOCIOS} pasan de tener hasta 2 lugares a tener hasta 8.`,
          guarda: laRegla('SESSION', 2, 8, { classSessionId: s.id }),
        },
        { dice: 'La clase es de 6 lugares: no se les ofrecen más.', sigueIgual: { tabla: 'ClassSession', es: { id: s.id, capacity: 6 } } },
        {
          dice: 'Si con eso cambian los lugares que se les ofrecen, se le manda a TotalPass en los próximos minutos: aquí no se confirma que ya lo tenga.',
          guarda: seEncarga([totalpass], [s]),
        },
      ],
      datos: { ...PARA_EL_ASISTENTE, preview: { regla: `Yoga · ${s.dia} ${s.corta}`, actual: '2 lugar(es)', nuevo: '8 lugar(es)' } },
      contesta: contesta(
        ...([
          `Yoga · ${s.dia} ${s.corta}`,
          '8 lugar(es)',
          `e${donde}, ${SOCIOS} tienen hasta 8 lugares. Si con eso cambian los lugares que se les ofrecen, se le manda a TotalPass en los próximos minutos: aquí no se confirma que ya lo tenga.`,
        ] as const),
      ),
    }
  },
)

describe('lo que ya no es', () => {
  it('ya está así: lo dice sin pedir un «sí»', async () => {
    await regla('DEFAULT', 4)
    expect(await mundo.c.call(HERRAMIENTA, { venueId: mundo.m.venueId, scope: 'DEFAULT', maxSpots: 4 })).toEqual({
      ...{ ok: true, unchanged: true, regla: 'Tope general', resultado: '4 lugar(es)' },
      message: 'En general, ya es así (4 lugares): no hay nada que cambiar.',
    })
  })

  it('🔴 a una clase le queda la regla de su hora, no la del día ni la general', async () => {
    const s = await clase(3, '09:00')
    await regla('DEFAULT', 1)
    await regla('WEEKLY', 5, { weekday: s.weekday, startMinute: null })
    await regla('WEEKLY', 3, { weekday: s.weekday, startMinute: 540 })
    await regla('SESSION', 2, { classSessionId: s.id })
    const { message } = await mundo.c.call(HERRAMIENTA, {
      venueId: mundo.m.venueId,
      scope: 'SESSION',
      classSessionId: s.id,
      maxSpots: null,
    })
    expect(message).toContain(`Hoy quedaría la regla de los ${plural(s.dia)} a las 09:00: 3 lugares por clase.`)
  })

  it('mover el tope general no detiene el cambio de una hora con su propia regla', async () => {
    const s = await clase(3, '09:00')
    const general = await regla('DEFAULT', 4)
    await regla('WEEKLY', 5, { weekday: s.weekday, startMinute: 540 })
    const pedir = { venueId: mundo.m.venueId, scope: 'WEEKLY', weekday: s.weekday, startTime: '09:00', maxSpots: 2 }
    const vista = await mundo.c.call(HERRAMIENTA, pedir)
    await prisma.aggregatorCapacityRule.update({ where: { id: general.id }, data: { maxSpots: 9 } })
    const si = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    expect(await mundo.c.call(HERRAMIENTA, si)).toMatchObject({ ok: true, resultado: '2 lugar(es)' })
  })

  it('🔴 si alguien movió la regla que quedaría, se detiene', async () => {
    const s = await clase(3, '09:00')
    const general = await regla('DEFAULT', 1)
    await regla('SESSION', 2, { classSessionId: s.id })
    await comprobarQueSeDetiene(mundo.c, HERRAMIENTA, {
      pedir: { venueId: mundo.m.venueId, scope: 'SESSION', classSessionId: s.id, maxSpots: null },
      entretanto: () => prisma.aggregatorCapacityRule.update({ where: { id: general.id }, data: { maxSpots: 9 } }),
    })
  })

  it.each([
    ['cambiarla', 2],
    ['quitarla', null],
  ])('🔴 el panel la mueve justo mientras se guarda (%s): no se pisa', async (_caso, maxSpots) => {
    const s = await clase(3, '09:00')
    for (const [pedir, fila] of [
      [{ scope: 'DEFAULT' }, await regla('DEFAULT', 4)],
      [{ scope: 'WEEKLY', weekday: s.weekday, startTime: '09:00' }, await regla('WEEKLY', 4, { weekday: s.weekday, startMinute: 540 })],
      [{ scope: 'SESSION', classSessionId: s.id }, await regla('SESSION', 4, { classSessionId: s.id })],
    ] as const) {
      const vista = await mundo.c.call(HERRAMIENTA, { venueId: mundo.m.venueId, ...pedir, maxSpots })
      const contesto = await confirmarMientras(mundo.c, HERRAMIENTA, vista, tx =>
        tx.aggregatorCapacityRule.update({ where: { id: fila.id }, data: { maxSpots: 7 } }),
      )
      expect(contesto).toMatchObject({ ok: false, stale: true })
      expect(await prisma.aggregatorCapacityRule.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({ maxSpots: 7 })
    }
  })
})
