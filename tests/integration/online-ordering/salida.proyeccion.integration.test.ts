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
import { ADMITE_SALIDAS, a, abierta, mundoDeSalida } from './salida.mundo'

const TIJUANA = 'America/Tijuana'

describe('Shake al salir: plazosDeSalida (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'proyeccion' })
  const { clase, reserva, cambiar, mover } = m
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
})
