/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): los plazos de lo apuntado, con la clase de HOY y en UNA
 * lectura por página. Los cambios de clase y de hora los hacen los servicios reales.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))

import type { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { plazosDeSalida, type PlazosDeSalida } from '@/services/online-ordering/salida/proyeccion'
import { esperasDeSalida } from '@/services/online-ordering/salida/tocaPreparar'
import { ADMITE_SALIDAS, TZ, a, abierta, mundoDeSalida } from './salida.mundo'

const TIJUANA = 'America/Tijuana'

describe('Shake al salir: plazosDeSalida (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'proyeccion' })
  const { clase, reserva, cambiar, mover, apuntar, llegar } = m
  const fila = (id: string, salidaDeReservaId: string | null, venueId = m.venueId) => ({ id, venueId, salidaDeReservaId })
  let DE_9: PlazosDeSalida

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    const hastaElCierre = { cierre: a('21:00'), pagarAntesDe: a('21:00') }
    DE_9 = { empieza: a('08:00'), salida: a('09:00'), clase: 'Yoga', customerId: m.clientaId, ...hastaElCierre }
  })

  it('un guardado se paga hasta el cierre; un folio, 30 min después de llegar o de salir, lo que sea más tarde', async () => {
    const r = await reserva(await clase(a('08:00')))
    const plazos = await plazosDeSalida(prisma, [
      { ...fila('guardado', r.id), llegoAt: null },
      { ...fila('llego antes', r.id), llegoAt: a('07:55') },
      { ...fila('llego después', r.id), llegoAt: a('09:20') },
    ])
    expect(Object.fromEntries(plazos)).toEqual({
      guardado: DE_9,
      'llego antes': { ...DE_9, pagarAntesDe: a('09:30') },
      'llego después': { ...DE_9, pagarAntesDe: a('09:50') },
    })
  })

  it('🔴 una página: cada una con su clase de hoy y su negocio; la que no está en pie no sale, y la que se quedó sin barra lo dice; UNA sola lectura', async () => {
    const [vieja, otraDeEsaClase] = [await clase(a('08:00')), await clase(a('08:00'))]
    const cambiada = await reserva(vieja)
    const deHoy = await cambiar((await cambiar(cambiada.id, (await clase(a('10:00'))).id)).id, (await clase(a('12:00'))).id)
    const otra = await m.clienta()
    await prisma.reservation.update({ where: { id: deHoy.id }, data: { customerId: otra } })
    const movida = await reserva(otraDeEsaClase)
    await mover(otraDeEsaClase, a('14:00'))
    const noLlego = await reserva(await clase(a('08:00')), { status: 'NO_SHOW' })
    const cancelada = await reserva(await clase(a('08:00')), { status: 'CANCELLED' })
    const claseCancelada = await clase(a('08:00'))
    const deEsaClase = await reserva(claseCancelada, { status: 'CHECKED_IN' })
    await cancelClassSession(m.venueId, claseCancelada.id)
    const sinBarra = await reserva(await clase(a('20:15')))
    const cita = await reserva({ id: null, startsAt: a('08:00'), endsAt: a('09:00') })

    // Otro negocio, en otra zona y con otro horario: allá cierra a sus 12:00.
    await prisma.venue.update({ where: { id: m.otroVenueId }, data: { timezone: TIJUANA } })
    await prisma.onlineOrderingSettings.create({ data: { venueId: m.otroVenueId, hours: abierta('00:00', '12:00') } })
    const productId = await m.producto(m.otroVenueId)
    const alla = await reserva(await clase(a('08:00'), { venueId: m.otroVenueId, productId }), {
      venueId: m.otroVenueId,
      productId,
      customerId: null,
    })

    const $queryRaw = jest.fn((sql: Prisma.Sql) => prisma.$queryRaw(sql))
    const plazos = await plazosDeSalida({ $queryRaw } as unknown as Prisma.TransactionClient, [
      fila('cambiada', cambiada.id),
      fila('movida', movida.id),
      fila('no llegó', noLlego.id),
      fila('cancelada', cancelada.id),
      fila('clase cancelada', deEsaClase.id),
      fila('sin barra', sinBarra.id),
      fila('cita', cita.id),
      fila('normal', null),
      fila('allá', alla.id, m.otroVenueId),
      fila('de otro negocio', alla.id),
    ])
    expect($queryRaw).toHaveBeenCalledTimes(1)
    const cierreAlla = fromZonedTime(`${formatInTimeZone(a('09:00'), TIJUANA, 'yyyy-MM-dd')}T12:00:00`, TIJUANA)
    expect(Object.fromEntries(plazos)).toEqual({
      cambiada: { ...DE_9, empieza: a('12:00'), salida: a('13:00'), customerId: otra },
      movida: { ...DE_9, empieza: a('14:00'), salida: a('15:00') },
      'sin barra': {
        clase: 'Yoga',
        customerId: m.clientaId,
        empieza: a('20:15'),
        salida: a('21:15'),
        cierre: a('21:15'),
        pagarAntesDe: a('21:15'),
        sinBarra: true,
      },
      'no llegó': DE_9,
      allá: { ...DE_9, customerId: null, cierre: cierreAlla, pagarAntesDe: cierreAlla },
    })
  })

  it('sin barra a esa hora: apuntado, hasta su salida; ya folio, 30 min desde que llegó', async () => {
    const r = await reserva(await clase(a('20:15')))
    const plazos = await plazosDeSalida(prisma, [fila('guardado', r.id), { ...fila('folio', r.id), llegoAt: a('19:00') }])
    expect(plazos.get('guardado')).toMatchObject({ pagarAntesDe: a('21:15'), sinBarra: true })
    expect(plazos.get('folio')).toMatchObject({ pagarAntesDe: a('19:30'), sinBarra: true })
  })

  it('sin pedidos de salida no pregunta nada', async () => {
    const $queryRaw = jest.fn()
    const db = { $queryRaw } as unknown as Prisma.TransactionClient
    expect([await plazosDeSalida(db, []), await plazosDeSalida(db, [fila('normal', null)])]).toEqual([new Map(), new Map()])
    expect($queryRaw).not.toHaveBeenCalled()
  })

  describe('esperasDeSalida: a qué hora sale lo ya pagado', () => {
    const folio = (id: string, salidaDeReservaId: string, orderId = `sin-cuenta-${id}`, venueId = m.venueId) => ({
      ...fila(id, salidaDeReservaId, venueId),
      orderId,
    })

    it('🔴 una página: cada una con la hora de su clase; la cancelada, con la que tenía; DOS lecturas para todas', async () => {
      const cambiada = await reserva(await clase(a('08:00')))
      await cambiar((await cambiar(cambiada.id, (await clase(a('10:00'))).id)).id, (await clase(a('12:00'))).id)
      const noLlego = await reserva(await clase(a('08:00')), { status: 'NO_SHOW' })
      const claseCancelada = await clase(a('08:00'))
      const [deEsaClase, yaHabiaLlegado] = [await reserva(claseCancelada), await reserva(claseCancelada, { status: 'CHECKED_IN' })]
      await cancelClassSession(m.venueId, claseCancelada.id)
      // Ella canceló y DESPUÉS el estudio movió esa clase a las 10:00: su pedido conserva las 9:00.
      const queSeMovio = await clase(a('08:00'))
      const ellaCancelo = await reserva(queSeMovio, { status: 'CANCELLED' })
      const seMovioConElla = await reserva(queSeMovio)
      await mover(queSeMovio, a('10:00'))
      const conLaBarraCerrada = await reserva(await clase(a('20:15')))

      // Otro negocio: en Tijuana, con otro horario y 5 min de preparación.
      const enOtro = { where: { venueId: m.otroVenueId } }
      await prisma.venue.update({ where: { id: m.otroVenueId }, data: { timezone: TIJUANA } })
      const ajustes = { hours: abierta('00:00', '12:00'), defaultPrepMinutes: 5 }
      await prisma.onlineOrderingSettings.upsert({ ...enOtro, create: { venueId: m.otroVenueId, ...ajustes }, update: ajustes })
      const productId = (await prisma.product.findFirst({ ...enOtro, select: { id: true } }))?.id ?? (await m.producto(m.otroVenueId))
      const deAlla = { venueId: m.otroVenueId, productId }
      const alla = await reserva(await clase(a('08:00'), deAlla), { ...deAlla, customerId: null })

      const $queryRaw = jest.fn((sql: Prisma.Sql) => prisma.$queryRaw(sql))
      const esperas = await esperasDeSalida({ $queryRaw } as unknown as Prisma.TransactionClient, [
        folio('cambiada', cambiada.id),
        folio('no llegó', noLlego.id),
        folio('clase cancelada', deEsaClase.id),
        folio('clase cancelada, ya había llegado', yaHabiaLlegado.id),
        folio('ella canceló', ellaCancelo.id),
        folio('movida', seMovioConElla.id),
        folio('termina con la barra cerrada', conLaBarraCerrada.id),
        folio('allá', alla.id, undefined, m.otroVenueId),
        folio('ya no existe', 'no-existe'),
        folio('de otro negocio', alla.id),
        { ...fila('normal', null), orderId: 'normal' },
      ])
      expect($queryRaw).toHaveBeenCalledTimes(2)
      const nada = { zona: TZ, avisos: [], devuelta: false, conCambio: false, cancelada: false, pagoAntes: false, ultimaDevolucion: null }
      const seCancelo = { avisos: ['CLASE_CANCELADA'], cancelada: true }
      const yaNoExiste = { ...nada, sale: null, hoy: undefined, zona: undefined }
      expect(Object.fromEntries(esperas)).toEqual({
        cambiada: { ...nada, sale: a('12:45'), hoy: { ...DE_9, empieza: a('12:00'), salida: a('13:00') }, hora: '13:00' },
        'no llegó': { ...nada, sale: a('08:45'), hoy: DE_9, hora: '09:00' },
        'clase cancelada': { ...nada, sale: a('08:45'), hoy: DE_9, hora: '09:00', ...seCancelo },
        'clase cancelada, ya había llegado': { ...nada, sale: a('08:45'), hoy: DE_9, hora: '09:00', ...seCancelo },
        'ella canceló': { ...nada, sale: a('08:45'), hoy: DE_9, hora: '09:00', ...seCancelo },
        movida: { ...nada, sale: a('10:45'), hoy: { ...DE_9, empieza: a('10:00'), salida: a('11:00') }, hora: '11:00' },
        'termina con la barra cerrada': {
          ...nada,
          sale: a('07:00', 1),
          hoy: expect.objectContaining({ salida: a('21:15'), sinBarra: true }),
          hora: '21:15',
          avisos: ['BARRA_CERRADA'],
        },
        allá: {
          ...nada,
          sale: a('08:55'),
          hoy: expect.objectContaining({ salida: a('09:00'), customerId: null }),
          hora: formatInTimeZone(a('09:00'), TIJUANA, 'HH:mm'),
          zona: TIJUANA,
        },
        'ya no existe': yaNoExiste,
        'de otro negocio': yaNoExiste,
      })
    })

    it('🔴 el dinero de la venta: en parte avisa, completo (aunque se quede la propina) es «devuelta», y sólo la propina no es nada', async () => {
      const r = await reserva(await clase(a('08:00')))
      const cancelada = await reserva(await clase(a('08:00')), { status: 'CANCELLED' })
      const pagado = async (id: string, reservaId: string, pagos: Array<number | [number, number]>) =>
        folio(id, reservaId, await llegar(await apuntar(reservaId), { cobro: 'PAID', pagos }))
      const esperas = await esperasDeSalida(prisma, [
        await pagado('entero', r.id, [100]),
        await pagado('$40 de $100', r.id, [100, -40]),
        await pagado('todo menos la propina', r.id, [[100, 15], -100]),
        await pagado('sólo la propina', r.id, [
          [100, 15],
          [0, -15],
        ]),
        await pagado('cancelada y $40', cancelada.id, [100, -40]),
      ])
      const nada = { zona: TZ, devuelta: false, conCambio: false, cancelada: false, pagoAntes: false, ultimaDevolucion: null }
      const deSuClase = { sale: a('08:45'), hoy: DE_9, hora: '09:00', avisos: [], ...nada }
      const ultimaDevolucion = expect.any(Date)
      expect(Object.fromEntries(esperas)).toEqual({
        entero: deSuClase,
        '$40 de $100': { ...deSuClase, avisos: ['CON_DEVOLUCION'], ultimaDevolucion },
        'todo menos la propina': { ...deSuClase, devuelta: true, ultimaDevolucion },
        'sólo la propina': deSuClase,
        'cancelada y $40': { ...deSuClase, avisos: ['CLASE_CANCELADA', 'CON_DEVOLUCION'], cancelada: true, ultimaDevolucion },
      })
    })

    it('🔴 cuándo se le devolvió: la última que devolvió algo de la venta; la de sólo la propina, aunque vaya después, no cuenta', async () => {
      const r = await reserva(await clase(a('08:00')))
      const orderId = await llegar(await apuntar(r.id), { cobro: 'PAID', pagos: [[100, 15], -60, -40, [0, -15]] })
      for (const [amount, hora] of [
        [-60, '08:20'],
        [-40, '08:10'],
        [0, '08:30'],
      ] as const)
        await prisma.payment.updateMany({ where: { orderId, amount }, data: { createdAt: a(hora) } })
      const esperas = await esperasDeSalida(prisma, [folio('f', r.id, orderId)])
      expect(esperas.get('f')).toMatchObject({ devuelta: true, ultimaDevolucion: a('08:20') })
    })
  })
})
