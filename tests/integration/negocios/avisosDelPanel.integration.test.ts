/**
 * «Necesita tu atención» (REAL PostgreSQL): cuándo sale cada aviso y, sobre todo, cuándo no.
 *
 * Reloj fijo: el viernes 13-jun-2025 a las 16:00 de la CDMX. «La semana pasada» es el viernes 6 y «hace dos semanas», el 30 de
 * mayo, los dos de las 4:00 a las 16:00. Cada caso va en sus propias sucursales y dice la lista completa de avisos que debe salir.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern avisosDelPanel --ci
 */
import type { Prisma, VenueStatus } from '@prisma/client'
import { randomUUID } from 'crypto'
import { DateTime } from 'luxon'

import { avisosDelPanel, type PanelAlert } from '@/services/negocios/avisosDelPanel'
import { periodoDelPanel, type RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'
import { MINDFORM } from '@tests/__helpers__/puenteQrLegacy'
import { clienteQueCuenta } from '../exchanges/contarConsultas'

jest.setTimeout(120000)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana' // una hora menos que la CDMX en junio
const CANCUN = 'America/Cancun' // una hora más
const HOY = '2025-06-13'
const SEMANA_PASADA = '2025-06-06'
const HACE_DOS = '2025-05-30'
const reloj = (hora: string, dia = HOY, zona = MX) => DateTime.fromISO(`${dia}T${hora}`, { zone: zona }).toJSDate()
const T = reloj('16:00')
const suffix = `avisos-${Date.now()}`

let org: { id: string; name: string }
let seq = 0

async function sucursal(datos: { id?: string; timezone?: string; status?: VenueStatus } = {}): Promise<SucursalDelPanel> {
  const { id, timezone = MX, status = 'ACTIVE' } = datos
  const nombre = `v${++seq}-${suffix}`
  const venue = await prisma.venue.create({
    data: { id, organizationId: org.id, name: nombre, slug: nombre, timezone, status, active: status === 'ACTIVE' },
    select: { id: true, name: true, slug: true },
  })
  return { ...venue, organizationId: org.id, organizationName: org.name, timezone, currency: 'MXN', status }
}

type Cuenta = Partial<Omit<Prisma.OrderUncheckedCreateInput, 'payments'>>
/** Una cuenta de $10. Sin decir más: abierta a las `hora` de hoy y sin moverse desde entonces. */
const cuenta = (s: SucursalDelPanel, hora: string, datos: Cuenta & { payments?: object } = {}) =>
  prisma.order.create({
    data: {
      venueId: s.id,
      orderNumber: `A-${++seq}-${suffix}`,
      createdAt: reloj(hora, HOY, s.timezone),
      updatedAt: reloj(hora, HOY, s.timezone),
      subtotal: 10,
      taxAmount: 0,
      total: 10,
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      ...datos,
    },
    select: { id: true },
  })

type Cobro = Partial<Omit<Prisma.PaymentCreateManyInput, 'venueId' | 'orderId'>>
/** Cobros de $10 a esas horas de la sucursal, de una cuenta que se abrió con el primero y se cerró con el último. */
function cobros(s: SucursalDelPanel, dia: string, horas: string[], datos: Cobro = {}) {
  const cuando = horas.map(h => reloj(h, dia, s.timezone))
  const ultimo = Math.max(...cuando.map(Number))
  return cuenta(s, '00:00', {
    createdAt: new Date(Math.min(...cuando.map(Number))),
    // Al cobrar, la cuenta se escribe un instante después que su cobro.
    updatedAt: new Date(ultimo + 300),
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    payments: {
      createMany: {
        data: cuando.map(createdAt => ({
          venueId: s.id,
          amount: 10,
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REGULAR',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 10,
          createdAt,
          ...datos,
        })),
      },
    },
  })
}

/** Los mismos cobros en las dos semanas anteriores. */
async function enLasDos(s: SucursalDelPanel, horas: string[]) {
  for (const dia of [SEMANA_PASADA, HACE_DOS]) await cobros(s, dia, horas)
}

type Terminal = Partial<Omit<Prisma.TerminalUncheckedCreateInput, 'venueId'>>
/** Una terminal de cobro cuya última conexión fue a las 12:10. */
const terminal = (s: SucursalDelPanel, name: string, datos: Terminal = {}) =>
  prisma.terminal.create({
    data: { venueId: s.id, name, type: 'TPV_ANDROID', status: 'ACTIVE', lastHeartbeat: reloj('12:10', HOY, s.timezone), ...datos },
    select: { id: true, name: true },
  })

function rangosDe(sucursales: SucursalDelPanel[], ahora = T): Map<string, RangoDeZona> {
  const zonas = new Set(sucursales.map(s => s.timezone))
  return new Map([...zonas].map(zona => [zona, periodoDelPanel({ period: 'today' }, zona, ahora)!]))
}
const avisosALas = (ahora: Date, ...sucursales: SucursalDelPanel[]) => avisosDelPanel(sucursales, rangosDe(sucursales, ahora), ahora)
const avisos = (...sucursales: SucursalDelPanel[]) => avisosALas(T, ...sucursales)
const son = (...items: PanelAlert[]) => ({ items, total: items.length })

const sinVentas = (s: SucursalDelPanel, hora: string, expected: number): PanelAlert => ({
  type: 'NO_SALES',
  venueId: s.id,
  since: reloj(hora, HOY, s.timezone).toISOString(),
  expected,
})
const sinConexion = (s: SucursalDelPanel, terminalName: string, hora: string): PanelAlert => ({
  type: 'TERMINAL_OFFLINE',
  venueId: s.id,
  terminalName,
  since: reloj(hora, HOY, s.timezone).toISOString(),
})

const ONCE = ['11:40', '12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00', '15:15', '15:30', '16:00']
/** Hoy cobró por última vez a las 11:40; los dos viernes anteriores llevaba 11 cobros entre esa hora y las 16:00. */
async function callada(datos: Parameters<typeof sucursal>[0] = {}, hoy = ['10:15', '11:40']) {
  const s = await sucursal(datos)
  await enLasDos(s, ['10:00', '11:39', ...ONCE, '16:01'])
  await cobros(s, HOY, hoy)
  return s
}
/** Los dos viernes anteriores ya llevaba 5 a esta hora, y hoy sigue cobrando. */
async function vendiendo() {
  const s = await sucursal()
  await enLasDos(s, ONCE.slice(0, 5))
  await cobros(s, HOY, ['10:15', '15:30'])
  return s
}

beforeAll(async () => {
  org = await prisma.organization.create({
    data: { name: suffix, email: `${suffix}@example.test`, phone: '0000000000' },
    select: { id: true, name: true },
  })
})

afterAll(async () => {
  if (!org) return
  const deEsta = { venue: { organizationId: org.id } }
  await prisma.payment.deleteMany({ where: deEsta })
  await prisma.order.deleteMany({ where: deEsta })
  await prisma.workOrder.deleteMany({ where: deEsta })
  await prisma.customer.deleteMany({ where: deEsta })
  await prisma.terminal.deleteMany({ where: deEsta })
  await prisma.venue.deleteMany({ where: { organizationId: org.id } })
  await prisma.organization.delete({ where: { id: org.id } })
})

describe('NO_SALES', () => {
  it('último cobro 11:40 y las dos semanas anteriores 11 cobros entre 11:40 y 16:00: sale, since 11:40, expected 11', async () => {
    const s = await callada()
    expect(await avisos(s)).toEqual(son(sinVentas(s, '11:40', 11)))
  })

  it('sin cobros hoy: since es la hora del primero de la semana pasada, y expected, lo de la semana pasada', async () => {
    const s = await sucursal()
    await cobros(s, SEMANA_PASADA, ['09:10', '09:40', '10:00', '12:00', '14:00', '15:00'])
    await cobros(s, HACE_DOS, ['08:00', '09:30', '10:00', '12:00', '13:00', '15:00'])
    expect(await avisos(s)).toEqual(son(sinVentas(s, '09:10', 6)))
  })

  it('hoy no ha vendido: con 5 cobros en cada semana sale; con 4 en cualquiera de las dos, no', async () => {
    const CINCO = ['09:10', '10:00', '11:00', '12:00', '15:00']
    const [cinco, cuatroAntes, cuatroHaceDos] = [await sucursal(), await sucursal(), await sucursal()]
    await enLasDos(cinco, CINCO)
    await cobros(cuatroAntes, SEMANA_PASADA, CINCO.slice(1))
    await cobros(cuatroAntes, HACE_DOS, [...CINCO, '15:30'])
    await cobros(cuatroHaceDos, SEMANA_PASADA, [...CINCO, '15:30'])
    await cobros(cuatroHaceDos, HACE_DOS, ['09:09', ...CINCO.slice(1)]) // cinco, pero uno antes de ese rato
    expect(await avisos(cinco, cuatroAntes, cuatroHaceDos)).toEqual(son(sinVentas(cinco, '09:10', 5)))
  })

  it('hoy ya vendió: con 10 cobros en cada semana sale; con 9 en cualquiera de las dos, no', async () => {
    const [DIEZ, NUEVE] = [ONCE.slice(1), ONCE.slice(2)].map(horas => ['10:00', '11:39', ...horas])
    const [diez, nueveAntes, nueveHaceDos] = [await sucursal(), await sucursal(), await sucursal()]
    await enLasDos(diez, DIEZ)
    await cobros(nueveAntes, SEMANA_PASADA, NUEVE)
    await cobros(nueveAntes, HACE_DOS, DIEZ)
    await cobros(nueveHaceDos, SEMANA_PASADA, DIEZ)
    await cobros(nueveHaceDos, HACE_DOS, NUEVE)
    for (const s of [diez, nueveAntes, nueveHaceDos]) await cobros(s, HOY, ['11:40'])
    expect(await avisos(diez, nueveAntes, nueveHaceDos)).toEqual(son(sinVentas(diez, '11:40', 10)))
  })

  it('la semana pasada vendió y hace dos no, o al revés: no sale', async () => {
    const [cerroTemprano, soloHaceDos] = [await sucursal(), await sucursal()]
    await cobros(cerroTemprano, SEMANA_PASADA, ONCE)
    await cobros(cerroTemprano, HACE_DOS, ['09:00', '09:20', '09:40', '10:00', '10:20', '10:40', '11:00', '11:10', '11:20', '11:30'])
    await cobros(soloHaceDos, HACE_DOS, ONCE)
    for (const s of [cerroTemprano, soloHaceDos]) await cobros(s, HOY, ['11:40'])
    expect(await avisos(cerroTemprano, soloHaceDos)).toEqual(son())
  })

  it('una sucursal que abrió hace 10 días no avisa, haya vendido hoy o no', async () => {
    const [vendio, sinCobros] = [await sucursal(), await sucursal()]
    for (const s of [vendio, sinCobros]) {
      for (const dia of ['2025-06-03', SEMANA_PASADA, '2025-06-12']) await cobros(s, dia, ONCE)
    }
    await cobros(vendio, HOY, ['11:40'])
    expect(await avisos(vendio, sinCobros)).toEqual(son())
  })

  it('hace 1 h 59 min: no sale; a las 2 horas, sí', async () => {
    const [falta, justo] = [await sucursal(), await sucursal()]
    const horas = ['14:05', '14:10', '14:20', '14:30', '14:40', '14:50', '15:00', '15:20', '15:40', '16:00']
    for (const s of [falta, justo]) await enLasDos(s, horas)
    await cobros(falta, HOY, ['14:01'])
    await cobros(justo, HOY, ['14:00'])
    expect(await avisos(falta, justo)).toEqual(son(sinVentas(justo, '14:00', 10)))
  })

  describe('las dos semanas anteriores seguía vendiendo 2 horas después', () => {
    /** Cierra a las 18:00: los dos viernes anteriores cobró 10 veces entre 17:20 y 18:00; hoy, por última vez a las 17:20. */
    async function cerroASuHora() {
      const s = await sucursal()
      await enLasDos(s, ['17:20', '17:25', '17:30', '17:35', '17:40', '17:45', '17:50', '17:55', '17:58', '18:00'])
      await cobros(s, HOY, ['12:00', '17:20'])
      return s
    }

    it('cerró a su hora, como siempre: no sale en toda la noche', async () => {
      const s = await cerroASuHora()
      for (const ahora of [reloj('19:20'), reloj('23:00'), reloj('03:59', '2025-06-14')]) expect(await avisosALas(ahora, s)).toEqual(son())
    })

    it('el bar que las otras semanas cobró sus últimas cuentas entre 4:05 y 4:40, y hoy cerró a las 3:50: no sale', async () => {
      const s = await sucursal()
      await enLasDos(s, ['04:05', '04:12', '04:20', '04:28', '04:35', '04:40'])
      await cobros(s, HOY, ['03:50'])
      expect(await avisosALas(reloj('06:05'), s)).toEqual(son())
    })

    it('todas cerraron a su hora: tampoco sale el renglón que las junta', async () => {
      const cerradas = await Promise.all(Array.from({ length: 4 }, () => cerroASuHora()))
      expect(await avisosALas(reloj('20:00'), ...cerradas)).toEqual(son())
    })

    it('su último cobro de cualquiera de las dos semanas, 1 h 59 min después: no sale; en las dos a las 2 horas, sí', async () => {
      const hasta = (ultimo: string) => ['11:45', '11:50', '12:00', '12:10', '12:20', '12:30', '12:40', '13:00', '13:20', ultimo]
      const [cortaAntes, cortaHaceDos, justo] = [await sucursal(), await sucursal(), await sucursal()]
      await cobros(cortaAntes, SEMANA_PASADA, hasta('13:39'))
      await cobros(cortaAntes, HACE_DOS, hasta('15:00'))
      await cobros(cortaHaceDos, SEMANA_PASADA, hasta('15:00'))
      await cobros(cortaHaceDos, HACE_DOS, hasta('13:39'))
      await enLasDos(justo, hasta('13:40'))
      for (const s of [cortaAntes, cortaHaceDos, justo]) await cobros(s, HOY, ['11:40'])
      expect(await avisos(cortaAntes, cortaHaceDos, justo)).toEqual(son(sinVentas(justo, '11:40', 10)))
    })
  })

  it('llegó una cuenta nueva, o cambió una abierta, en ese rato: no sale', async () => {
    const [nueva, cambiada, nuevaYPagada] = [await callada(), await callada(), await callada()]
    await cuenta(nueva, '13:00')
    await cuenta(cambiada, '10:30', { updatedAt: reloj('14:00') })
    // La pagó en línea y el cobro todavía no se confirma: la están atendiendo.
    await cuenta(nuevaYPagada, '13:00', { status: 'COMPLETED', paymentStatus: 'PAID' })
    for (const s of [nueva, cambiada, nuevaYPagada]) expect(await avisos(s)).toEqual(son())
  })

  it('mesa abierta desde antes y sin moverse: sí sale', async () => {
    const [quieta, conAbono, cerrada] = [await callada(), await callada(), await callada()]
    await cuenta(quieta, '10:30', { updatedAt: reloj('11:30') })
    // El último cobro fue un abono suyo: la cuenta se escribe un instante después, y eso no es que la hayan movido.
    await cuenta(conAbono, '10:30', { paymentStatus: 'PARTIAL', updatedAt: reloj('11:40:02') })
    // Una cuenta ya pagada que alguien retoca (una factura, una nota) no es una mesa atendida.
    await cuenta(cerrada, '10:30', { status: 'COMPLETED', paymentStatus: 'PAID', updatedAt: reloj('14:00') })
    for (const s of [quieta, conAbono, cerrada]) expect(await avisos(s)).toEqual(son(sinVentas(s, '11:40', 11)))
  })

  it('en ese rato sólo hubo una devolución: sí sale', async () => {
    const s = await callada()
    await cuenta(s, '10:20', {
      status: 'COMPLETED',
      paymentStatus: 'REFUNDED',
      updatedAt: reloj('13:00'),
      payments: {
        create: {
          venueId: s.id,
          amount: -10,
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REFUND',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: -10,
          createdAt: reloj('13:00'),
        },
      },
    })
    expect(await avisos(s)).toEqual(son(sinVentas(s, '11:40', 11)))
  })

  it('un cobro viejo sin tipo cuenta; uno que no se completó, no', async () => {
    const [sinTipo, fallido] = [await callada(), await callada()]
    await cobros(sinTipo, HOY, ['11:50'], { type: null })
    await cobros(fallido, HOY, ['11:35'], { status: 'FAILED', createdAt: reloj('13:00') })
    expect(await avisos(sinTipo)).toEqual(son(sinVentas(sinTipo, '11:50', 10)))
    expect(await avisos(fallido)).toEqual(son(sinVentas(fallido, '11:40', 11)))
  })

  it('una venta hecha sin internet cuenta a la hora en que se hizo, no a la que llegó', async () => {
    const s = await sucursal()
    await enLasDos(s, ONCE)
    const hecha = { clientCreatedAt: reloj('11:40') }
    const { id } = await cobros(s, HOY, ['15:30'], hecha)
    await prisma.order.update({ where: { id }, data: { ...hecha, updatedAt: reloj('15:30') } })
    expect(await avisos(s)).toEqual(son(sinVentas(s, '11:40', 11)))
  })

  describe('la cuenta de un encargo', () => {
    /** Abierta hace dos semanas y sin moverse desde entonces, con un abono de $1 en cada una de esas horas. */
    async function deEncargo(s: SucursalDelPanel, abonos: Date[], datos: Cuenta = {}) {
      const { id: customerId } = await prisma.customer.create({ data: { venueId: s.id, firstName: 'Cliente' }, select: { id: true } })
      const { id: workOrderId } = await prisma.workOrder.create({
        data: {
          venueId: s.id,
          number: ++seq,
          customerId,
          customerName: 'Cliente',
          ivaTratamiento: 'IVA_16',
          publicToken: randomUUID(),
          altaKey: randomUUID(),
        },
        select: { id: true },
      })
      const cobro = { venueId: s.id, amount: 1, method: 'CASH', status: 'COMPLETED', feePercentage: 0, feeAmount: 0, netAmount: 1 } as const
      return cuenta(s, '00:00', {
        workOrderId,
        payLater: false,
        createdAt: reloj('07:00', HACE_DOS),
        updatedAt: reloj('07:00', HACE_DOS),
        payments: { create: abonos.map(createdAt => ({ ...cobro, createdAt })) },
        ...datos,
      })
    }

    it.each<[que: string, abonos: Date[], datos: Cuenta]>([
      ['un abono', [reloj('13:00')], {}],
      ['una cuenta nueva', [], { createdAt: reloj('13:00'), updatedAt: reloj('13:00') }],
      ['un cambio en su cuenta', [], { updatedAt: reloj('14:00') }],
    ])('en curso, %s no es vender: sí sale', async (_que, abonos, datos) => {
      const s = await callada()
      await deEncargo(s, abonos, datos)
      expect(await avisos(s)).toEqual(son(sinVentas(s, '11:40', 11)))
    })

    it('entregada debiendo, es una cuenta como cualquier otra: si se movió o le cobraron, no sale', async () => {
      const [movida, cobrada] = [await callada(), await callada()]
      await deEncargo(movida, [], { payLater: true, updatedAt: reloj('14:00') })
      await deEncargo(cobrada, [reloj('15:00')], { payLater: true })
      for (const s of [movida, cobrada]) expect(await avisos(s)).toEqual(son())
    })

    it('en curso, sus abonos de las otras semanas no son lo que se vendía', async () => {
      const [cinco, cuatro] = [await sucursal(), await sucursal()]
      const CINCO = ['09:10', '10:00', '11:00', '12:00', '15:00']
      await enLasDos(cinco, CINCO)
      await enLasDos(cuatro, CINCO.slice(1))
      // Uno antes de la primera venta y otro en el rato que se compara.
      const abonos = [SEMANA_PASADA, HACE_DOS].flatMap(dia => [reloj('08:00', dia), reloj('13:00', dia)])
      for (const s of [cinco, cuatro]) await deEncargo(s, abonos)
      expect(await avisos(cinco, cuatro)).toEqual(son(sinVentas(cinco, '09:10', 5)))
    })
  })

  it('suspendida, cerrada o que nunca ha vendido: no sale', async () => {
    const sucursales = [
      await callada({ status: 'SUSPENDED' }),
      await callada({ status: 'ADMIN_SUSPENDED' }),
      await callada({ status: 'CLOSED' }),
      await sucursal(),
    ]
    expect(await avisos(...sucursales)).toEqual(son())
  })

  it('9 de 12 cumplen: un solo MANY_NO_SALES { count: 9, of: 12 }; 2 de 3: dos avisos sueltos', async () => {
    const calladas = await Promise.all(Array.from({ length: 9 }, () => callada()))
    const vendiendoHoy = await Promise.all(Array.from({ length: 4 }, () => vendiendo()))
    // No cuentan entre las 12: una de las dos semanas llevaba 4 cobros a esta hora, está suspendida o nunca ha vendido.
    const [cuatroAntes, cuatroHaceDos] = [await sucursal(), await sucursal()]
    const CUATRO = ['10:00', '11:00', '12:00', '13:00', '16:01']
    await cobros(cuatroAntes, SEMANA_PASADA, CUATRO)
    await cobros(cuatroAntes, HACE_DOS, ONCE)
    await cobros(cuatroHaceDos, SEMANA_PASADA, ONCE)
    await cobros(cuatroHaceDos, HACE_DOS, CUATRO)
    const ajenas = [cuatroAntes, cuatroHaceDos, await callada({ status: 'SUSPENDED' }), await sucursal()]

    const juntas = (count: number, of: number) => {
      // Todas callan desde la misma hora: el orden lo decide su id.
      const suyas = calladas
        .slice(0, count)
        .map(s => s.id)
        .sort()
      const since = reloj('11:40').toISOString()
      return son({ type: 'MANY_NO_SALES', count, of, venues: suyas.map(venueId => ({ venueId, since })) })
    }
    const de = (callan: number, venden: number) => avisos(...calladas.slice(0, callan), ...vendiendoHoy.slice(0, venden), ...ajenas)
    expect(await de(9, 3)).toEqual(juntas(9, 12))
    expect((await de(2, 1)).items.map(a => a.type)).toEqual(['NO_SALES', 'NO_SALES'])
    // La orilla: 3 son la mitad de 6 y menos de la mitad de 7.
    expect(await de(3, 3)).toEqual(juntas(3, 6))
    expect((await de(3, 4)).items.map(a => a.type)).toEqual(['NO_SALES', 'NO_SALES', 'NO_SALES'])
  })

  it('juntas dice cuáles son, de la que lleva más sin vender a la que menos; la que sigue trabajando no está, aunque cobró antes que todas', async () => {
    const [a, enCancun, c, d] = [
      await callada({}, ['10:15']),
      await callada({ timezone: CANCUN }), // las 11:40 de allá son las 10:40 de aquí
      await callada({}, ['10:15', '11:00']),
      await callada(),
    ]
    const trabajando = await callada({}, ['09:00'])
    await cuenta(trabajando, '12:30')

    const venues = [
      { venueId: a.id, since: reloj('10:15').toISOString() },
      { venueId: enCancun.id, since: reloj('10:40').toISOString() },
      { venueId: c.id, since: reloj('11:00').toISOString() },
      { venueId: d.id, since: reloj('11:40').toISOString() },
    ]
    expect(await avisos(d, trabajando, c, enCancun, a)).toEqual(son({ type: 'MANY_NO_SALES', count: 4, of: 5, venues }))
  })

  it('cada sucursal con el día y la hora de su zona', async () => {
    const [enTijuana, enCancun] = [await sucursal({ timezone: TIJUANA }), await sucursal({ timezone: CANCUN })]
    const horas = ['09:10', '09:20', '09:40', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00']
    for (const s of [enTijuana, enCancun]) await enLasDos(s, horas)
    await cobros(enTijuana, HOY, ['03:30']) // 4:30 en la CDMX, pero allá todavía es el jueves
    await cobros(enCancun, HOY, ['04:30']) // 3:30 en la CDMX, y allá ya es viernes
    // De más antiguo a más reciente: las 4:30 de Cancún y las 9:10 de Tijuana.
    expect(await avisos(enTijuana, enCancun)).toEqual(son(sinVentas(enCancun, '04:30', 10), sinVentas(enTijuana, '09:10', 10)))
  })

  // En la frontera el reloj se adelantó el domingo 9 de marzo de 2025: entre hoy y la semana pasada, o entre la semana pasada y hace dos. Y se
  // atrasó el domingo 2 de noviembre.
  it.each([
    ['la semana pasada', '2025-03-10', '2025-03-03', '2025-02-24'],
    ['hace dos semanas', '2025-03-17', '2025-03-10', '2025-03-03'],
    ['la semana pasada, en otoño', '2025-11-03', '2025-10-27', '2025-10-20'],
  ])('si el horario cambió después de %s, compara por la hora del reloj', async (_cual, hoy, antes, haceDos) => {
    const [vendio, sinCobros] = [await sucursal({ timezone: TIJUANA }), await sucursal({ timezone: TIJUANA })]
    for (const s of [vendio, sinCobros]) for (const dia of [antes, haceDos]) await cobros(s, dia, ['11:00', ...ONCE.slice(1)])
    await cobros(vendio, hoy, ['11:40'])
    const { items } = await avisosALas(reloj('16:00', hoy, TIJUANA), vendio, sinCobros)
    const aviso = { type: 'NO_SALES', venueId: sinCobros.id, since: reloj('11:00', hoy, TIJUANA).toISOString(), expected: 11 }
    expect(items).toEqual([aviso, { ...aviso, venueId: vendio.id, since: reloj('11:40', hoy, TIJUANA).toISOString(), expected: 10 }])
  })

  it('la madrugada en que se adelanta el reloj, las 2 horas son de verdad', async () => {
    // El domingo 9 a las 2:00 pasó a ser las 3:00: de las 0:45 a las 3:44 van 1 h 59 min.
    const madrugada = '2025-03-09'
    const s = await sucursal({ timezone: TIJUANA })
    const horas = ['00:50', '01:00', '01:10', '01:20', '01:30', '01:40', '01:50', '02:10', '02:30', '02:50']
    for (const dia of ['2025-03-02', '2025-02-23']) await cobros(s, dia, horas)
    await cobros(s, madrugada, ['00:45'])
    expect(await avisosALas(reloj('03:44', madrugada, TIJUANA), s)).toEqual(son())
    const since = reloj('00:45', madrugada, TIJUANA).toISOString()
    expect(await avisosALas(reloj('03:45', madrugada, TIJUANA), s)).toEqual(son({ type: 'NO_SALES', venueId: s.id, since, expected: 10 }))
  })
})

describe('TERMINAL_OFFLINE', () => {
  /** «Caja 2» cobró hoy a las 10:00 y se fue a las 12:10; la semana pasada cobró a las 13:30. Falta decir qué pasó después. */
  async function seFue(datos: Terminal = {}, laSemanaPasada = '13:30') {
    const s = await sucursal()
    const caja2 = await terminal(s, 'Caja 2', datos)
    await cobros(s, SEMANA_PASADA, [laSemanaPasada], { terminalId: caja2.id })
    await cobros(s, HOY, ['10:00'], { terminalId: caja2.id })
    return { s, caja2 }
  }
  /** Otra terminal de la sucursal, conectada, que cobró a esas horas de hoy. */
  async function otraCobra(s: SucursalDelPanel, ...horas: string[]) {
    const caja1 = await terminal(s, 'Caja 1', { lastHeartbeat: T })
    await cobros(s, HOY, horas, { terminalId: caja1.id })
    return caja1
  }

  it('cobró hoy, se fue 12:10, otra terminal cobró 13:00 y la semana pasada ésta cobró 13:30: sale', async () => {
    const { s } = await seFue()
    await otraCobra(s, '13:00')
    expect(await avisos(s)).toEqual(son(sinConexion(s, 'Caja 2', '12:10')))
  })

  it('la única terminal se fue 12:10 y la tablet cobró en efectivo 13:00: sale', async () => {
    const { s } = await seFue()
    await cobros(s, HOY, ['13:00'], { createdByDeviceUid: 'tableta-1' })
    expect(await avisos(s)).toEqual(son(sinConexion(s, 'Caja 2', '12:10')))
  })

  it('nadie cobró en caja después de 12:40: no sale (cierre); a las 12:40, sí', async () => {
    const [cerro, justo] = [(await seFue()).s, (await seFue()).s]
    await otraCobra(cerro, '12:39')
    await otraCobra(justo, '12:40')
    expect(await avisos(cerro, justo)).toEqual(son(sinConexion(justo, 'Caja 2', '12:10')))
  })

  it('la semana pasada esa terminal no cobró después de 12:10: no sale (una caja cierra antes)', async () => {
    const s = await sucursal()
    const caja2 = await terminal(s, 'Caja 2')
    await cobros(s, HOY, ['10:00'], { terminalId: caja2.id })
    const caja1 = await otraCobra(s, '13:00')
    // Ella, a las 12:00 y a las 17:00, que hoy todavía no son; la otra sí cobró en ese rato.
    await cobros(s, SEMANA_PASADA, ['12:00', '17:00'], { terminalId: caja2.id })
    await cobros(s, SEMANA_PASADA, ['13:30'], { terminalId: caja1.id })
    expect(await avisos(s)).toEqual(son())
  })

  it('la apagaron 5 minutos antes que la semana pasada y la otra caja siguió: no sale', async () => {
    const { s } = await seFue({ lastHeartbeat: reloj('14:05') }, '14:10')
    await otraCobra(s, '14:40', '15:30')
    expect(await avisos(s)).toEqual(son())
  })

  it('la semana pasada cobró 29 minutos después de esa hora: no sale; a los 30, sí', async () => {
    const [antes, justo] = [(await seFue({}, '12:39')).s, (await seFue({}, '12:40')).s]
    for (const s of [antes, justo]) await otraCobra(s, '13:00')
    expect(await avisos(antes, justo)).toEqual(son(sinConexion(justo, 'Caja 2', '12:10')))
  })

  it('sólo entró una venta en línea después: no sale', async () => {
    const { s } = await seFue()
    await cobros(s, HOY, ['13:00', '15:00'])
    expect(await avisos(s)).toEqual(son())
  })

  it('lo que cobró la caja de otra sucursal no cuenta', async () => {
    const [{ s }, otra] = [await seFue(), await sucursal()]
    await otraCobra(otra, '13:00')
    expect(await avisos(s, otra)).toEqual(son())
  })

  it('una devolución en caja no es que siga cobrando', async () => {
    const { s } = await seFue()
    await cobros(s, HOY, ['13:00'], { createdByDeviceUid: 'tableta-1', type: 'REFUND', amount: -10, netAmount: -10 })
    expect(await avisos(s)).toEqual(son())
  })

  it('un cobro suyo posterior al último latido cuenta como conexión', async () => {
    const [sigue, seFueALas14, sinLatido] = [await seFue(), await seFue(), await seFue({ lastHeartbeat: null })]
    for (const { s, caja2 } of [sigue, seFueALas14]) {
      await cobros(s, HOY, ['14:00'], { terminalId: caja2.id })
      await cobros(s, SEMANA_PASADA, ['14:30'], { terminalId: caja2.id })
    }
    await otraCobra(sigue.s, '14:20')
    await otraCobra(seFueALas14.s, '14:30')
    await otraCobra(sinLatido.s, '13:00')
    expect(await avisos(sigue.s, seFueALas14.s, sinLatido.s)).toEqual(
      son(sinConexion(sinLatido.s, 'Caja 2', '10:00'), sinConexion(seFueALas14.s, 'Caja 2', '14:00')),
    )
  })

  it('PENDING_ACTIVATION, INACTIVE, MAINTENANCE, RETIRED, bloqueada, impresora o KDS: no sale', async () => {
    const s = await sucursal()
    const calladas: Terminal[] = [
      { status: 'PENDING_ACTIVATION' },
      { status: 'INACTIVE' },
      { status: 'MAINTENANCE' },
      { status: 'RETIRED' },
      { isLocked: true },
      { type: 'PRINTER_RECEIPT' },
      { type: 'PRINTER_KITCHEN' },
      { type: 'KDS' },
      { type: 'POS_ANDROID' },
      { type: 'TPV_IOS' }, // ésta sí cobra con tarjeta: prueba que a las demás no las calla otra cosa
    ]
    for (const datos of calladas) {
      const { id } = await terminal(s, Object.values(datos).join(), datos)
      await cobros(s, SEMANA_PASADA, ['13:30'], { terminalId: id })
      await cobros(s, HOY, ['10:00'], { terminalId: id })
    }
    const deRepuesto = await terminal(s, 'De repuesto: hoy no ha cobrado')
    await cobros(s, SEMANA_PASADA, ['13:30'], { terminalId: deRepuesto.id })
    // Lejos de las horas de «No ha vendido»: sigue cobrando.
    await otraCobra(s, '13:00', '15:30')
    expect(await avisos(s)).toEqual(son(sinConexion(s, 'TPV_IOS', '12:10')))
  })
})

describe('la lista', () => {
  it('primero las sucursales sin ventas, luego las terminales, cada una de la más antigua a la más reciente', async () => {
    const [a, b] = [await callada(), await callada()]
    await cobros(b, HOY, ['12:00'])
    const conTerminal = async (hora: string) => {
      const s = await sucursal()
      const { id } = await terminal(s, 'Caja 2', { lastHeartbeat: reloj(hora) })
      await cobros(s, SEMANA_PASADA, ['15:50'], { terminalId: id })
      await cobros(s, HOY, ['09:00'], { terminalId: id })
      await cobros(s, HOY, ['15:00'], { createdByDeviceUid: 'tableta-1' })
      return s
    }
    const [c, d] = [await conTerminal('13:00'), await conTerminal('10:00')]
    expect(await avisos(c, b, d, a)).toEqual(
      son(sinVentas(a, '11:40', 11), sinVentas(b, '12:00', 10), sinConexion(d, 'Caja 2', '10:00'), sinConexion(c, 'Caja 2', '13:00')),
    )
  })

  it('de la que también cobra por el QR anterior no se afirma nada', async () => {
    const s = await callada({ id: MINDFORM })
    const { id } = await terminal(s, 'Caja 2', { lastHeartbeat: reloj('10:30') })
    await cobros(s, SEMANA_PASADA, ['13:30'], { terminalId: id })
    await cobros(s, HOY, ['10:00', '11:00'], { terminalId: id })
    expect(await avisos(s)).toEqual(son())
  })

  it('con 101, viajan 100 y el total dice 101', async () => {
    const s = await sucursal()
    const cajas = await prisma.terminal.createManyAndReturn({
      data: Array.from({ length: 101 }, (_, i) => ({
        venueId: s.id,
        name: `Caja ${i}`,
        type: 'TPV_ANDROID' as const,
        status: 'ACTIVE' as const,
        lastHeartbeat: reloj('12:10'),
      })),
      select: { id: true, name: true },
    })
    await Promise.all(
      cajas.map(async ({ id }) => {
        await cobros(s, SEMANA_PASADA, ['13:30'], { terminalId: id })
        await cobros(s, HOY, ['10:00'], { terminalId: id })
      }),
    )
    await cobros(s, HOY, ['15:30'], { createdByDeviceUid: 'tableta-1' })
    const { items, total } = await avisos(s)
    expect(total).toBe(101)
    // Todas se fueron a la misma hora: el orden no cambia de una lectura a otra.
    const enOrden = cajas.sort((a, b) => (a.id < b.id ? -1 : 1)).map(c => c.name)
    expect(items.map(a => a.type === 'TERMINAL_OFFLINE' && a.terminalName)).toEqual(enOrden.slice(0, 100))
  })

  it('si una lectura falla, truena: nunca «todo en orden»', async () => {
    const s = await callada()
    const original = prisma.$queryRawUnsafe.bind(prisma) as (...args: unknown[]) => unknown
    for (const falla of [1, 2]) {
      let lectura = 0
      const espia = jest
        .spyOn(prisma, '$queryRawUnsafe')
        .mockImplementation(((...args: unknown[]) =>
          ++lectura === falla ? Promise.reject(new Error('conexión perdida')) : original(...args)) as never)
      try {
        await expect(avisos(s)).rejects.toThrow('conexión perdida')
      } finally {
        espia.mockRestore()
      }
    }
  })

  it('dos consultas por zona, con 2 y con 30 sucursales', async () => {
    const treinta = await Promise.all(Array.from({ length: 30 }, () => sucursal()))
    for (const s of treinta) await terminal(s, 'Caja 1')
    // Un cliente propio: el de siempre no emite el evento de cada consulta.
    const cliente = clienteQueCuenta()
    try {
      let leer!: typeof avisosDelPanel
      jest.isolateModules(() => {
        jest.doMock('@/utils/prismaClient', () => ({ __esModule: true, default: cliente.db }))
        leer = require('@/services/negocios/avisosDelPanel').avisosDelPanel
      })
      for (const cuantas of [2, 30]) {
        await cliente.reiniciar()
        await leer(treinta.slice(0, cuantas), rangosDe(treinta), T)
        expect(await cliente.consultas()).toBe(2)
      }
    } finally {
      jest.dontMock('@/utils/prismaClient')
      await cliente.cerrar()
    }
  })
})
