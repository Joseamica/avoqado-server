/**
 * «Para revisar», la caja (REAL PostgreSQL): sin conteo, con diferencia y corta seguido (hz:fefe1a4f:D11).
 *
 * Lo que puede pasar hoy mismo lo hacen los escritores de verdad: abrir, cerrar contando, corregir el conteo, el relevo, el cierre
 * automático y lo que llega tarde. Los cortes de otros días se siembran como los deja `closeSession`. Cada caso va en su propia sucursal.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern porRevisarCaja --ci
 */

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { correctCashCount } from '@/services/dashboard/cashCountCorrection.service'
import { closeSession, openSession, payIn, payOut } from '@/services/mobile/cash-drawer.mobile.service'
import { avisosDeCaja, type AvisoDeCaja } from '@/services/negocios/porRevisar/caja'
import { autoCloseStaleDrawerSessions } from '@/services/shared/cashDrawerAutoClose'
import { NOTA_DEL_CIERRE_SIN_CONTEO } from '@/services/shared/turnoDeCaja'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.setTimeout(120000)

const ZONA = 'America/Mexico_City'
/** Martes. */
const DIA = '2025-06-10'
const HORA = 60 * 60 * 1000
const suffix = `porrevisarcaja-${Date.now()}`

const diaDe = (dia: string) => ({ desde: inicioDelDiaDeNegocio(dia, ZONA), hasta: finDelDiaDeNegocio(dia, ZONA) })
const AYER = diaDe(DIA)
/** `h` horas después de las 4:00 de ayer; con `dias`, de ese día antes. */
const a = (h: number, dias = 0) => new Date(AYER.desde.getTime() + (h - 24 * dias) * HORA)
/** A media tarde de hoy. */
const T = a(36)
const revisar = (...venueIds: string[]) => avisosDeCaja(venueIds, AYER, T)

let orgId: string
let staffId: string
let seq = 0
const siguiente = () => `${(seq += 1)}-${suffix}`
const venues: string[] = []
const QUIEN = 'Uno Alfa'

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  staffId = (
    await prisma.staff.create({ data: { email: `s-${suffix}@example.test`, firstName: 'Uno', lastName: 'Alfa' }, select: { id: true } })
  ).id
})

afterAll(async () => {
  if (!orgId || !staffId) return
  const deEstas = { venueId: { in: venues } }
  await prisma.cashDrawerSession.deleteMany({ where: deEstas })
  await prisma.shift.deleteMany({ where: deEstas })
  await prisma.cashRegister.deleteMany({ where: deEstas })
  await prisma.cashRegisterStateVersion.deleteMany({ where: deEstas })
  await prisma.activityLog.deleteMany({ where: deEstas })
  await prisma.staffVenue.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})
afterAll(() => prisma.$disconnect())

async function sucursal(): Promise<string> {
  const nombre = `suc-${siguiente()}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, timezone: ZONA },
    select: { id: true },
  })
  venues.push(id)
  await prisma.staffVenue.create({ data: { venueId: id, staffId, role: 'OWNER' } })
  return id
}

const cajaExtra = async (venueId: string, name: string) =>
  (await prisma.cashRegister.create({ data: { venueId, name }, select: { id: true } })).id

const evento = (venueId: string, type: 'OPEN' | 'CASH_SALE' | 'CLOSE', amount: number, createdAt: Date) => ({
  venueId,
  type,
  amount,
  staffId,
  staffName: QUIEN,
  createdAt,
})

type Sesion = Partial<Omit<Prisma.CashDrawerSessionUncheckedCreateInput, 'events'>>

const abierta = (venueId: string, openedAt: Date, ventas: number[], extra: Sesion = {}) =>
  prisma.cashDrawerSession.create({
    data: {
      venueId,
      openedByStaffId: staffId,
      openedByName: QUIEN,
      openedAt,
      startingAmount: 1000,
      status: 'OPEN',
      ...extra,
      events: {
        create: [
          evento(venueId, 'OPEN', 1000, openedAt),
          ...ventas.map(v => evento(venueId, 'CASH_SALE', v, new Date(openedAt.getTime() + HORA))),
        ],
      },
    },
    select: { id: true },
  })

interface Corte {
  dias?: number
  /** Horas después de las 4:00 en que se cerró. */
  h?: number
  fondo?: number
  cashRegisterId?: string
  /** Contó $0. */
  enCero?: boolean
}

/** Un corte con $3,000 de ventas, como lo deja `closeSession`; `diferencia` negativa es faltante. Su id. */
async function corte(venueId: string, diferencia: number, { dias = 0, h = 14, fondo = 1000, cashRegisterId, enCero }: Corte = {}) {
  const ventas = 3000
  const overShort = enCero ? -(fondo + ventas) : diferencia
  const actualAmount = fondo + ventas + overShort
  const [openedAt, closedAt] = [a(h - 8, dias), a(h, dias)]
  const { id } = await prisma.cashDrawerSession.create({
    data: {
      venueId,
      cashRegisterId,
      openedByStaffId: staffId,
      openedByName: QUIEN,
      openedAt,
      startingAmount: fondo,
      status: 'CLOSED',
      closedByStaffId: staffId,
      closedByName: QUIEN,
      closedAt,
      actualAmount,
      overShort,
      events: {
        create: [
          evento(venueId, 'OPEN', fondo, openedAt),
          evento(venueId, 'CASH_SALE', ventas, new Date(openedAt.getTime() + HORA)),
          evento(venueId, 'CLOSE', actualAmount, closedAt),
        ],
      },
    },
    select: { id: true },
  })
  return id
}

/** Llega tarde a una caja ya cerrada, por el camino de la cola del POS. */
const tarde = (como: typeof payIn, venueId: string, sessionId: string, amount: number) =>
  como({ venueId, sessionId, staffId, staffName: QUIEN, amount, localId: `tarde-${siguiente()}` })

const resumen = (avisos: AvisoDeCaja[]) => avisos.map(({ type, sessionId, amount, times }) => ({ type, sessionId, amount, times }))
const tipos = (avisos: AvisoDeCaja[]) => avisos.map(x => x.type).sort()

describe('la caja que se cerró sola (CASH_NOT_COUNTED)', () => {
  const barrer = (...venueIds: string[]) => autoCloseStaleDrawerSessions({ now: a(25), venueIds })

  it('el cierre automático avisa; el de una caja sin movimientos, hasta que algo le llega tarde', async () => {
    const [conVentas, sinMovimientos] = [await sucursal(), await sucursal()]
    const { id } = await abierta(conVentas, a(5), [120])
    const quieta = await abierta(sinMovimientos, a(5), [])
    expect(await barrer(conVentas, sinMovimientos)).toMatchObject({ closed: 2, errors: 0 })

    expect(await revisar(conVentas, sinMovimientos)).toEqual([
      { type: 'CASH_NOT_COUNTED', venueId: conVentas, day: DIA, sessionId: id, registerName: null },
    ])

    await tarde(payOut, sinMovimientos, quieta.id, 80)
    expect(resumen(await revisar(sinMovimientos))).toEqual([{ type: 'CASH_NOT_COUNTED', sessionId: quieta.id }])
  })

  it('el relevo también: quien abre hoy cierra la de ayer sin contarla', async () => {
    const venueId = await sucursal()
    const ayer = diaDe(addCivilDays(hoyDeNegocio(ZONA), -1))
    const { id } = await abierta(venueId, new Date(ayer.desde.getTime() + 5 * HORA), [120])
    await openSession({ venueId, staffId, staffName: QUIEN, startingAmount: 1000 })

    expect(resumen(await avisosDeCaja([venueId], ayer, new Date()))).toEqual([{ type: 'CASH_NOT_COUNTED', sessionId: id }])
  })

  it('la que una persona cerró sin contar no avisa', async () => {
    const venueId = await sucursal()
    const { id } = await abierta(venueId, a(5), [120], {
      status: 'CLOSED',
      closedAt: a(14),
      closedByStaffId: staffId,
      closedByName: QUIEN,
      closingNote: NOTA_DEL_CIERRE_SIN_CONTEO,
    })
    expect(await revisar(venueId)).toEqual([])

    await prisma.cashDrawerSession.update({ where: { id }, data: { closedByStaffId: null } })
    expect(tipos(await revisar(venueId))).toEqual(['CASH_NOT_COUNTED'])
  })

  it('cuenta el día en que se abrió, no el día en que se cerró', async () => {
    const venueId = await sucursal()
    await abierta(venueId, a(5, 1), [120])
    await barrer(venueId)

    expect(await revisar(venueId)).toEqual([])
    expect(await avisosDeCaja([venueId], diaDe(addCivilDays(DIA, -1)), T)).toMatchObject([
      { type: 'CASH_NOT_COUNTED', day: addCivilDays(DIA, -1) },
    ])
  })
})

describe('un corte no cuadra (CASH_DIFFERENCE)', () => {
  /** Ahora mismo, con los escritores de verdad: abre con $500, entran $1,000 y cierra contando `contado`. */
  async function corteDeHoy(venueId: string, contado: number) {
    await openSession({ venueId, staffId, staffName: QUIEN, startingAmount: 500 })
    await payIn({ venueId, staffId, staffName: QUIEN, amount: 1000, localId: `entrada-${siguiente()}` })
    await closeSession({ venueId, staffId, staffName: QUIEN, actualAmount: contado })
    return prisma.cashDrawerSession.findFirstOrThrow({ where: { venueId, status: 'CLOSED' }, select: { id: true, shiftId: true } })
  }
  const revisarHoy = (venueId: string) => avisosDeCaja([venueId], diaDe(hoyDeNegocio(ZONA)), new Date())

  it('lo que llegó tarde cuenta: un faltante de $230 con $180 tardíos es de $50, y con $200 ya no avisa', async () => {
    const venueId = await sucursal()
    const { id } = await corteDeHoy(venueId, 1270)
    expect(await revisarHoy(venueId)).toEqual([
      { type: 'CASH_DIFFERENCE', venueId, day: hoyDeNegocio(ZONA), sessionId: id, registerName: null, amount: -230 },
    ])

    await tarde(payOut, venueId, id, 180)
    expect(resumen(await revisarHoy(venueId))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: id, amount: -50 }])

    await tarde(payOut, venueId, id, 20)
    expect(await revisarHoy(venueId)).toEqual([])
  })

  it('un conteo corregido usa el corregido', async () => {
    const venueId = await sucursal()
    const { id, shiftId } = await corteDeHoy(venueId, 1270)
    const corregir = (countedCash: number, antes: number, correcciones: number) =>
      correctCashCount({
        venueId,
        shiftId: shiftId!,
        countedCash,
        reason: 'Conté mal los billetes',
        expectedCurrentCount: antes,
        expectedResultingDifference: countedCash - 1500,
        expectedCorrectionCount: correcciones,
        staffId,
        source: 'DASHBOARD',
      })

    await corregir(1600, 1270, 0)
    expect(resumen(await revisarHoy(venueId))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: id, amount: 100 }])

    await corregir(1500, 1600, 1)
    expect(await revisarHoy(venueId)).toEqual([])
  })

  it('avisa desde $50, falte o sobre', async () => {
    const [sobran50, sobranCasi, faltanCasi] = [await sucursal(), await sucursal(), await sucursal()]
    const id = await corte(sobran50, 50)
    await corte(sobranCasi, 49.99)
    await corte(faltanCasi, -49.99)
    expect(resumen(await revisar(sobran50, sobranCasi, faltanCasi))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: id, amount: 50 }])
  })

  it('avisa por cada corte contado desde ayer, aunque otro de la misma caja haya cuadrado después', async () => {
    const [cuadroDespues, dosVeces, contoCeroDespues, deAntes] = [await sucursal(), await sucursal(), await sucursal(), await sucursal()]
    const deLaManana = await corte(cuadroDespues, -300, { h: 10 })
    await corte(cuadroDespues, 0, { h: 20 })
    const [primero, segundo] = [await corte(dosVeces, -300, { h: 10 }), await corte(dosVeces, -70, { h: 20 })]
    // Se firmó después de T: esta lectura no lo ve.
    await corte(dosVeces, -90, { dias: -1, h: 14 })
    const antesDelCero = await corte(contoCeroDespues, 200, { h: 10 })
    await corte(contoCeroDespues, 0, { h: 20, enCero: true })
    await corte(deAntes, -300, { dias: 1 })

    expect(resumen(await revisar(cuadroDespues))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: deLaManana, amount: -300 }])
    expect(resumen(await revisar(dosVeces))).toEqual([
      { type: 'CASH_DIFFERENCE', sessionId: primero, amount: -300 },
      { type: 'CASH_DIFFERENCE', sessionId: segundo, amount: -70 },
    ])
    expect(resumen(await revisar(contoCeroDespues))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: antesDelCero, amount: 200 }])
    expect(await revisar(deAntes)).toEqual([])
  })

  it('falta o sobra el fondo, con $10 de margen, o contó $0: no avisa, aunque algo llegue tarde', async () => {
    const [elFondo, enElMargen, enCero, fuera] = [await sucursal(), await sucursal(), await sucursal(), await sucursal()]
    const delFondo = await corte(elFondo, -1000)
    // Sólo dos faltantes por caja: con tres ya sería «corta por el fondo».
    for (const casi of [-1010, -990, 990, 1010]) await corte(enElMargen, casi)
    const deCero = await corte(enCero, 0, { enCero: true })
    await tarde(payIn, elFondo, delFondo, 300)
    await tarde(payIn, enCero, deCero, 300)
    expect(await revisar(elFondo, enElMargen, enCero)).toEqual([])

    for (const diferencia of [-1011, -989, 989, 1011]) await corte(fuera, diferencia)
    expect((await revisar(fuera)).map(x => x.amount).sort((x, y) => x! - y!)).toEqual([-1011, -989, 989, 1011])
  })

  it('sin fondo, o con uno de $10, no hay fondo que falte: si cuadró y le llega tarde una entrada, sí avisa', async () => {
    for (const fondo of [0, 10]) {
      const venueId = await sucursal()
      const id = await corte(venueId, 0, { fondo })
      expect(await revisar(venueId)).toEqual([])
      await tarde(payIn, venueId, id, 80)
      expect(resumen(await revisar(venueId))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: id, amount: -80 }])
    }
  })
})

describe('la caja que sale corta seguido', () => {
  const cortes = async (venueId: string, diferencia: number, cuales: number[], c: Corte = {}) => {
    for (const dias of cuales) await corte(venueId, diferencia, { ...c, dias })
  }

  it('el tercero en 14 días avisa en lugar de la diferencia de ese corte; el cuarto de la semana ya no', async () => {
    const [tercero, cuarto] = [await sucursal(), await sucursal()]
    await cortes(tercero, -60, [13, 6])
    // Lunes y martes: el del lunes ya fue el tercero.
    await cortes(cuarto, -60, [13, 6, 1])
    const [idTercero, idCuarto] = [await corte(tercero, -180), await corte(cuarto, -180)]

    expect(await revisar(tercero)).toEqual([
      { type: 'CASH_SHORT_AGAIN', venueId: tercero, day: DIA, sessionId: idTercero, registerName: null, amount: -180, times: 3 },
    ])
    expect(resumen(await revisar(cuarto))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: idCuarto, amount: -180 }])
  })

  it('no cuenta los de hace más de 14 días, ni los que sobran, ni los de menos de $50, ni los contados en $0', async () => {
    const [viejos, sobran, chicos, enCero] = [await sucursal(), await sucursal(), await sucursal(), await sucursal()]
    await cortes(viejos, -60, [14, 6, 0])
    await cortes(sobran, 60, [6, 3, 0])
    await cortes(chicos, -49, [6, 3])
    await corte(chicos, -60)
    await cortes(enCero, 0, [6, 3, 0], { enCero: true })
    expect(tipos(await revisar(viejos, sobran, chicos, enCero))).toEqual(['CASH_DIFFERENCE', 'CASH_DIFFERENCE', 'CASH_DIFFERENCE'])
  })

  it('un corte que se completa con lo que llegó tarde no cuenta', async () => {
    const venueId = await sucursal()
    await cortes(venueId, -60, [6])
    const completo = await corte(venueId, -200, { dias: 3 })
    await corte(venueId, -60)
    expect(tipos(await revisar(venueId))).toEqual(['CASH_SHORT_AGAIN'])

    await tarde(payOut, venueId, completo, 200)
    expect(tipos(await revisar(venueId))).toEqual(['CASH_DIFFERENCE'])
  })

  it('corta todos los días durante 4 semanas: un aviso por semana, de lunes a domingo', async () => {
    const venueId = await sucursal()
    const lunes = '2025-05-12'
    const dias = Array.from({ length: 28 }, (_, i) => addCivilDays(lunes, i))
    // Cierra a la 1 de la mañana: el corte del domingo ya es lunes en el calendario, y sigue siendo de la semana que acaba.
    for (let i = 0; i < 28; i += 1) await corte(venueId, -60, { dias: 29 - i, h: 21 })

    const avisaron: number[] = []
    for (const [i, dia] of dias.entries()) {
      const ayer = diaDe(dia)
      const avisos = await avisosDeCaja([venueId], ayer, new Date(ayer.hasta.getTime() + 5 * HORA))
      if (avisos.some(x => x.type === 'CASH_SHORT_AGAIN')) avisaron.push(i + 1)
    }
    expect(avisaron).toEqual([3, 8, 15, 22])
  })

  it('el domingo sabe que el lunes ya avisó, aunque eso dependa de un corte de hace 19 días', async () => {
    const [yaAviso, control] = [await sucursal(), await sucursal()]
    const domingo = diaDe('2025-06-08')
    for (const dias of [21, 14, 8, 2]) await corte(yaAviso, -60, { dias })
    for (const dias of [14, 8, 2]) await corte(control, -60, { dias })
    const delDomingo = (venueId: string) => avisosDeCaja([venueId], domingo, new Date(domingo.hasta.getTime() + 5 * HORA))
    expect(tipos(await delDomingo(yaAviso))).toEqual(['CASH_DIFFERENCE'])
    expect(tipos(await delDomingo(control))).toEqual(['CASH_SHORT_AGAIN'])
  })

  it('un faltante de hoy no queda tapado por el repetido de ayer', async () => {
    const venueId = await sucursal()
    await cortes(venueId, -60, [6, 3])
    const [deAyer, deHoy] = [await corte(venueId, -80), await corte(venueId, -500, { dias: -1, h: 8 })]
    expect(resumen(await revisar(venueId))).toEqual(
      expect.arrayContaining([
        { type: 'CASH_SHORT_AGAIN', sessionId: deAyer, amount: -80, times: 3 },
        { type: 'CASH_DIFFERENCE', sessionId: deHoy, amount: -500 },
      ]),
    )
    expect(await revisar(venueId)).toHaveLength(2)
  })

  it('corta siempre por el fondo: el tercero lo dice, con el fondo, y no se mezcla con los otros faltantes', async () => {
    const [fondo, mezcla] = [await sucursal(), await sucursal()]
    await corte(fondo, -995, { dias: 6 })
    await corte(fondo, -1000, { dias: 3 })
    await cortes(mezcla, -1000, [6, 3])
    const [id, otro] = [await corte(fondo, -1005), await corte(mezcla, -60)]
    expect(await revisar(fondo)).toEqual([
      { type: 'CASH_SHORT_BY_FLOAT', venueId: fondo, day: DIA, sessionId: id, registerName: null, amount: 1000, times: 3 },
    ])
    expect(resumen(await revisar(mezcla))).toEqual([{ type: 'CASH_DIFFERENCE', sessionId: otro, amount: -60 }])
  })

  it('si sobró el fondo, no sale corta por el fondo, aunque lo que llegue tarde la deje corta', async () => {
    const [sobro, falto] = [await sucursal(), await sucursal()]
    for (const venueId of [sobro, falto]) await cortes(venueId, -1000, [6, 3])
    await tarde(payIn, sobro, await corte(sobro, 1000), 1100)
    await tarde(payIn, falto, await corte(falto, -1000), 1100)
    expect(tipos(await revisar(sobro, falto))).toEqual(['CASH_SHORT_BY_FLOAT'])
  })

  it('el último milisegundo de ayer es de ayer', async () => {
    const [contado, sinContar] = [await sucursal(), await sucursal()]
    await cortes(contado, -60, [6, 3])
    const id = await corte(contado, -60)
    await prisma.cashDrawerSession.update({ where: { id }, data: { closedAt: AYER.hasta } })
    await abierta(sinContar, AYER.hasta, [120], { status: 'CLOSED', closedAt: a(30) })
    expect(tipos(await revisar(contado, sinContar))).toEqual(['CASH_NOT_COUNTED', 'CASH_SHORT_AGAIN'])
  })
})

describe('varias cajas', () => {
  it('cada una por su cuenta y con su nombre', async () => {
    const venueId = await sucursal()
    const barra = await cajaExtra(venueId, 'Barra')
    for (const dias of [6, 3]) await corte(venueId, -60, { dias })
    await corte(venueId, -60, { dias: 3, cashRegisterId: barra })
    const [principal, deBarra] = [await corte(venueId, -60), await corte(venueId, -90, { cashRegisterId: barra })]

    const avisos = await revisar(venueId)
    expect(avisos).toHaveLength(2)
    expect(avisos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'CASH_SHORT_AGAIN', sessionId: principal, registerName: 'Caja principal', times: 3 }),
        expect.objectContaining({ type: 'CASH_DIFFERENCE', sessionId: deBarra, registerName: 'Barra', amount: -90 }),
      ]),
    )

    await prisma.cashRegister.update({ where: { id: barra }, data: { archivedAt: a(30) } })
    expect((await revisar(venueId)).map(x => x.registerName).sort()).toEqual(['Barra', null])
  })

  it('sin sucursales no hay nada que revisar', async () => {
    expect(await revisar()).toEqual([])
  })
})
