/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · R9: el anticipo pagado que nadie ha contestado se avisa 15 min después de empezar, a quien puede
 * contestar y una sola vez por cita y horario; a los 3 días de terminada abre su caso de dinero, y se cierra solo cuando deja de ser cierto.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { getPaymentStatus: jest.fn(), expireAuthorizationCheckout: jest.fn(), refund: jest.fn(), listRefunds: jest.fn() }
const mockCorreo = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
// Nada sale de verdad: el módulo entero va simulado.
jest.mock('@/services/resend.service', () => ({
  ...(jest.createMockFromModule('@/services/resend.service') as object),
  sendNotificationEmail: (...a: unknown[]) => mockCorreo(...a),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

import '../../__helpers__/integration-setup'
import { listaExacta } from '../../__helpers__/listaExacta'
import { Prisma, StaffRole, type Reservation } from '@prisma/client'
import { es } from 'date-fns/locale'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { FRONTEND_URL } from '@/config/env'
import { reservationAutoNoShowJob } from '@/jobs/reservation-auto-no-show.job'
import { markNoShow } from '@/services/dashboard/reservation.dashboard.service'
import { abrirCasosDeAnticiposSinAplicar, CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import {
  abrirCasosDeAnticiposSinRespuesta,
  CATEGORIA_ANTICIPO_SIN_RESPUESTA,
  CATEGORIA_SOBRANTE_DEL_ANTICIPO,
  llaveDeAnticipoSinRespuesta,
  llaveDeSobranteDelAnticipo,
} from '@/services/moneyCases/anticiposSinRespuesta'
import { cobradoSoloLoQueFaltaba, devolverAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { sendClassNoShowSummaries, sendDepositQuestionNotices } from '@/services/reservation/noShowNotices.service'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const MIN = 60_000
const HORA = 60 * MIN
const DIA = 24 * HORA
const TZ = 'America/Mexico_City'
const pesos = (n: number) => new Prisma.Decimal(n)
const hace = (ms: number) => new Date(Date.now() - ms)
const alAzar = () => Math.random().toString(36).slice(2, 9)
const hora = (d: Date) => formatInTimeZone(d, TZ, 'HH:mm')
const fecha = (d: Date) => formatInTimeZone(d, TZ, 'yyyy-MM-dd')
/** «de las 16:00», o «del jueves 25 a las 16:00» si no es de hoy (la prueba puede correr pasada la medianoche). */
const cuando = (d: Date, ahora = new Date()) =>
  fecha(d) === fecha(ahora) ? `de las ${hora(d)}` : `del ${formatInTimeZone(d, TZ, 'EEEE d', { locale: es })} a las ${hora(d)}`

describe('D1 · el anticipo que nadie ha contestado (integration, real DB)', () => {
  let orgId: string
  let venueId: string
  let slug: string
  let corteId: string
  let yogaId: string
  let merchantId: string
  let duenaId: string
  const personal: string[] = []

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  const persona = async (nombre: string) => {
    const [firstName, lastName] = nombre.split(' ')
    return (await prisma.customer.create({ data: { venueId, firstName, lastName } })).id
  }
  /** Una cita que empezó hace 20 min y termina en 40, con $300 de anticipo pedido por RECEPCIÓN y pagado hace 2 h. */
  const cita = async (extra: Extra = {}, nombre = 'Ana Gómez'): Promise<Reservation> => {
    const startsAt = (extra.startsAt as Date) ?? hace(20 * MIN)
    const endsAt = (extra.endsAt as Date) ?? new Date(startsAt.getTime() + HORA)
    return prisma.reservation.create({
      data: {
        venueId,
        customerId: await persona(nombre),
        productId: corteId,
        confirmationCode: `ITEST-D1S-${RUN}-${alAzar().toUpperCase()}`,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        statusLog: [],
        depositAmount: pesos(300),
        depositStatus: 'PAID',
        depositRequestedAt: hace(10 * DIA),
        depositPaidAt: hace(2 * HORA),
        depositProcessorRef: `pi_d1s_${RUN}_${alAzar()}`,
        ecommerceMerchantId: merchantId,
        ...extra,
        startsAt,
        endsAt,
      },
    })
  }
  const clase = (startsAt = hace(20 * MIN)) =>
    prisma.classSession.create({
      data: { venueId, productId: yogaId, startsAt, endsAt: new Date(startsAt.getTime() + HORA), duration: 60, capacity: 10 },
    })
  type Clase = Awaited<ReturnType<typeof clase>>
  const enClase = (cs: Clase, nombre: string, monto: number, extra: Extra = {}) =>
    cita(
      { classSessionId: cs.id, productId: yogaId, startsAt: cs.startsAt, endsAt: cs.endsAt, depositAmount: pesos(monto), ...extra },
      nombre,
    )
  const SIN_ANTICIPO = {
    depositAmount: null,
    depositStatus: null,
    depositRequestedAt: null,
    depositPaidAt: null,
    depositProcessorRef: null,
    ecommerceMerchantId: null,
  }
  const NO_VINO = { status: 'NO_SHOW' as const, noShowAt: hace(5 * MIN) }
  const PAGO_TODO = { v: 1, total: '350.00', hoy: '350.00', enLaCita: '0.00', precioVariable: false }

  const alguien = async (role: StaffRole, permissionSetId?: string) => {
    const { id } = await prisma.staff.create({
      data: {
        // Nunca se le manda nada: el envío va simulado. Con un dominio reservado el filtro de correos falsos lo saltaría.
        email: `itest-d1s-${role.toLowerCase()}-${RUN}-${alAzar()}@gmail.com`,
        firstName: role,
        lastName: 'D1',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role, active: true, permissionSetId } },
      },
    })
    personal.push(id)
    return id
  }
  const puesto = (role: StaffRole, dar: string[], quitar: string[] = []) =>
    prisma.venueRolePermission.create({ data: { venueId, role, modifiedBy: duenaId, ...listaExacta(role, dar, quitar) } })

  const avisar = async (cuando = new Date()) => {
    process.env.RESEND_API_KEY = 're_simulada'
    try {
      return await sendDepositQuestionNotices(cuando)
    } finally {
      delete process.env.RESEND_API_KEY
    }
  }
  const campanitas = () =>
    prisma.notification.findMany({
      where: { venueId, entityType: 'ReservationDepositQuestion' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
  const titulos = async () => (await campanitas()).map(n => n.title)
  const avisados = async () => (await campanitas()).map(n => n.recipientId).sort()
  const marcas = () => prisma.activityLog.findMany({ where: { venueId, action: 'RESERVATION_DEPOSIT_QUESTION_SENT' } })
  const vaciarBuzones = () => prisma.notification.deleteMany({ where: { venueId } })

  const HUMANO = () => ({ type: 'HUMAN' as const, staffId: duenaId })
  const RESPUESTAS = {
    NOT_CHARGED: (id: string) =>
      checkInReservationAndOpenOrder({
        reservationId: id,
        venueId,
        actor: HUMANO(),
        source: 'DASHBOARD',
        now: new Date(),
        answersDepositQuestion: true,
      }),
    CHARGED_REMAINDER: (id: string) => cobradoSoloLoQueFaltaba({ venueId, reservationId: id, staffId: duenaId, source: 'DASHBOARD' }),
    CHARGED_ALL: (id: string) => devolverAnticipo({ venueId, reservationId: id, staffId: duenaId, answersDepositQuestion: true }),
    NO_SHOW: (id: string) => markNoShow(venueId, id, duenaId, { answersDepositQuestion: true }),
  }
  const LAS_DE_LA_CAJA = ['NOT_CHARGED', 'CHARGED_REMAINDER', 'CHARGED_ALL'] as const

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST D1S Org', email: `itest-d1s-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    slug = `itest-d1s-${RUN}`
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1S Venue',
          slug,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: TZ,
          seatCapExempt: true, // el plan no es lo que se prueba
        },
      })
    ).id
    // Sin tolerancia: el aviso no depende de ella.
    await prisma.reservationSettings.create({ data: { venueId, noShowGraceMin: 0 } })
    duenaId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1s-duena-${RUN}@gmail.com`,
          firstName: 'Dueña',
          lastName: 'D1',
          organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    personal.push(duenaId)
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1s-${RUN}` } })
    const producto = (sku: string, name: string, type: 'APPOINTMENTS_SERVICE' | 'CLASS') =>
      prisma.product.create({
        data: { venueId, sku: `${sku}-${RUN}`, name, type, duration: 60, categoryId: categoria.id, price: pesos(350) },
      })
    corteId = (await producto('D1S-C', 'Corte', 'APPOINTMENTS_SERVICE')).id
    yogaId = (await producto('D1S-Y', 'Yoga', 'CLASS')).id
    const providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d1s-${RUN}@example.test`,
          publicKey: `pk_test_d1s_${RUN}`,
          secretKeyHash: `hash-d1s-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
  })

  beforeEach(() => {
    mockCorreo.mockReset().mockResolvedValue(true)
    for (const f of Object.values(provider)) f.mockReset().mockRejectedValue(new Error('no contestó'))
    provider.listRefunds.mockResolvedValue([])
    provider.refund.mockImplementation(async (_c, a: { metadata: unknown }) => ({
      refundId: `re_${alAzar()}`,
      status: 'SUCCEEDED',
      metadata: a.metadata,
    }))
  })

  const limpiar = async () => {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
    await prisma.notification.deleteMany({ where: { venueId } })
    await prisma.notificationPreference.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { venueId } })
    await prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } })
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.classSession.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.venueRolePermission.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId, staffId: { not: duenaId } } })
    await prisma.permissionSet.deleteMany({ where: { venueId } })
  }
  afterEach(() => (venueId ? limpiar() : undefined))

  afterAll(async () => {
    if (!venueId) return
    await prisma.ecommerceMerchant.deleteMany({ where: { venueId } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.reservationSettings.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.staffOrganization.deleteMany({ where: { staffId: { in: personal } } })
    await prisma.staff.deleteMany({ where: { id: { in: personal } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  describe('el aviso', () => {
    it('una cita: pregunta por campanita y correo, y lleva a la reserva', async () => {
      const c = await cita({ depositAmount: new Prisma.Decimal('300.50') })

      expect(await avisar()).toBe(1)

      const title = `Ana G. trae $300.50 de anticipo y su cita ${cuando(c.startsAt)} ya empezó`
      expect(await campanitas()).toEqual([
        expect.objectContaining({
          recipientId: duenaId,
          type: 'RESERVATION_NEEDS_REVIEW',
          title,
          message: 'Abre su cita y di qué pasó en la caja.',
          actionUrl: `reservations/${c.id}`,
          channels: ['IN_APP'],
        }),
      ])
      expect(mockCorreo.mock.calls).toEqual([
        [
          `itest-d1s-duena-${RUN}@gmail.com`,
          `ITEST D1S Venue: ${title}`,
          title,
          'Abre su cita y di qué pasó en la caja.',
          `${FRONTEND_URL}/venues/${slug}/reservations/${c.id}`,
          'Ver reserva',
          expect.anything(),
        ],
      ])
    })

    it('le llega a quien puede contestar: de fábrica HOST y CASHIER (hz:0e9fdf20:D25); mesero, cocina y visor no', async () => {
      const quienes = Object.fromEntries(
        await Promise.all(
          (['ADMIN', 'MANAGER', 'HOST', 'CASHIER', 'WAITER', 'KITCHEN', 'VIEWER'] as const).map(async r => [r, await alguien(r)]),
        ),
      )
      await cita()

      await avisar()

      expect(await avisados()).toEqual([duenaId, quienes.ADMIN, quienes.MANAGER, quienes.HOST, quienes.CASHIER].sort())
      expect(mockCorreo).toHaveBeenCalledTimes(5)
    })

    it('con el permiso cambiado manda el efectivo: CASHIER con él sí; MANAGER y HOST sin él, no; y el de su Conjunto', async () => {
      const cajera = await alguien('CASHIER')
      await alguien('MANAGER')
      await alguien('HOST')
      await puesto('CASHIER', ['reservations:read', 'reservations:update'])
      await puesto('MANAGER', [], ['reservations:update'])
      await puesto('HOST', [], ['reservations:update'])
      const conjunto = async (permissions: string[]) =>
        (await prisma.permissionSet.create({ data: { venueId, name: `Set ${alAzar()}`, permissions, createdBy: duenaId } })).id
      const hostConConjunto = await alguien('HOST', await conjunto(['reservations:read', 'reservations:update']))
      await alguien('CASHIER', await conjunto(['reservations:read']))
      await cita()

      await avisar()

      expect(await avisados()).toEqual([duenaId, cajera, hostConConjunto].sort())
    })

    it('quien puede contestar pero no ver la reserva no lo recibe: la liga no le abriría', async () => {
      await alguien('MANAGER')
      await prisma.venueRolePermission.create({
        data: { venueId, role: 'MANAGER', modifiedBy: duenaId, exactPermissions: ['reservations:update'] },
      })
      const { id } = await prisma.permissionSet.create({
        data: { venueId, name: 'Sólo contesta', permissions: ['reservations:update'], createdBy: duenaId },
      })
      await alguien('HOST', id)
      await cita()

      await avisar()

      expect(await avisados()).toEqual([duenaId])
    })

    it('sin tolerancia (0) también sale, y el trabajo de cada 5 min es quien lo manda', async () => {
      const c = await cita()

      await reservationAutoNoShowJob.runNow()

      expect(await avisados()).toEqual([duenaId])
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('CONFIRMED')
    })

    it('todavía no: empezó hace 10 min, pagó hace 5, o es para dentro de una hora', async () => {
      await cita({ startsAt: hace(10 * MIN) })
      await cita({ depositPaidAt: hace(5 * MIN) })
      await cita({ startsAt: hace(-HORA) })

      expect(await avisar()).toBe(0)
      expect(await campanitas()).toEqual([])
    })

    it('ya no: empezó y pagó hace más de un día; pagando hoy la de hace 3 días, sí', async () => {
      await cita({ startsAt: hace(3 * DIA), depositPaidAt: hace(2 * DIA) }, 'Vieja Pérez')
      await cita({ startsAt: hace(3 * DIA), depositPaidAt: hace(20 * MIN) }, 'Tarde Ruiz')

      await avisar()

      expect(await titulos()).toEqual([expect.stringMatching(/^Tarde R\. trae \$300 de anticipo/)])
    })

    it('también para el depósito que se pagó al reservar en línea, con su palabra (hz:0e9fdf20:D4)', async () => {
      await cita({ depositRequestedAt: null })

      expect(await avisar()).toBe(1)
      expect(await titulos()).toEqual([expect.stringMatching(/^Ana G\. trae \$300 de depósito y su cita /)])
    })

    it('la que llegó por QR sin cuenta y cuyo pago entró después, sí', async () => {
      await cita({ status: 'CHECKED_IN', checkedInAt: hace(20 * MIN), depositPaidAt: hace(16 * MIN) })

      expect(await avisar()).toBe(1)
      expect(await avisados()).toEqual([duenaId])
    })

    it('pagó todo su depósito después de «Llegó», con su cuenta por el total o sin cuenta: también; Confirmado, no (hz:0e9fdf20:D4)', async () => {
      const pagoTodo = { depositRequestedAt: null, depositAmount: pesos(350), cobroAceptado: PAGO_TODO }
      const llego = { ...pagoTodo, status: 'CHECKED_IN' as const, checkedInAt: hace(20 * MIN), depositPaidAt: hace(16 * MIN) }
      await cita(pagoTodo, 'Clara Paz')
      await cita(llego)
      const { id: reservationId } = await cita(llego, 'Beto Ruiz')
      await prisma.order.create({
        data: { venueId, reservationId, orderNumber: `D1S-${alAzar()}`, subtotal: 350, taxAmount: 0, total: 350, remainingBalance: 350 },
      })

      expect(await avisar()).toBe(2)
      expect((await titulos()).sort()).toEqual([
        expect.stringMatching(/^Ana G\. trae \$350 de depósito/),
        expect.stringMatching(/^Beto R\. trae \$350 de depósito/),
      ])
    })

    // hz:0e9fdf20:D4: no cierra la pregunta, porque nadie ha dicho qué se hace con su dinero.
    it('ya contestada (NO_SHOW) sí se avisa: falta decidir', async () => {
      const c = await cita()
      await RESPUESTAS.NO_SHOW(c.id)
      await vaciarBuzones()

      expect(await avisar()).toBe(1)
      expect(await campanitas()).toEqual([expect.objectContaining({ message: 'Abre su cita y decide qué se hace con sus $300.' })])
    })

    it.each(LAS_DE_LA_CAJA)('ya contestada (%s) no se avisa', async respuesta => {
      const c = await cita()
      await RESPUESTAS[respuesta](c.id)
      await vaciarBuzones()
      mockCorreo.mockClear()

      expect(await avisar()).toBe(0)
      expect(await campanitas()).toEqual([])
      expect(mockCorreo).not.toHaveBeenCalled()
    })

    it('una sola vez aunque borren la campanita; si se cambia de horario, otra vez', async () => {
      const c = await cita()
      await avisar()
      expect(await marcas()).toEqual([
        expect.objectContaining({
          entity: 'Reservation',
          entityId: c.id,
          actorType: 'SERVICE',
          organizationId: orgId,
          data: { startsAt: c.startsAt.toISOString() },
        }),
      ])
      await vaciarBuzones()

      expect(await avisar()).toBe(0)
      expect(await campanitas()).toEqual([])

      const startsAt = hace(16 * MIN)
      await prisma.reservation.update({ where: { id: c.id }, data: { startsAt } })
      expect(await avisar()).toBe(1)
      expect(await titulos()).toEqual([expect.stringContaining(`${cuando(startsAt)} ya empezó`)])
    })

    it('si un correo falla se reintenta sólo a quien le faltó', async () => {
      const gerente = await alguien('MANAGER')
      const { email } = await prisma.staff.findUniqueOrThrow({ where: { id: gerente } })
      mockCorreo.mockImplementation(async (to: string) => to !== email)
      await cita()

      expect(await avisar()).toBe(0)
      expect(await avisados()).toEqual([duenaId])
      expect(await marcas()).toEqual([])

      mockCorreo.mockReset().mockResolvedValue(true)
      expect(await avisar()).toBe(1)
      expect(mockCorreo.mock.calls.map(c => c[0])).toEqual([email])
      expect(await avisados()).toEqual([duenaId, gerente].sort())
      expect(await marcas()).toHaveLength(1)
    })
  })

  it('quien contesta mientras salen los demás avisos ya no se pregunta', async () => {
    const despues = await cita({ startsAt: hace(30 * MIN) }, 'Beto Ruiz')
    await cita({}, 'Ana Gómez')
    mockCorreo.mockImplementationOnce(async () => {
      await RESPUESTAS.CHARGED_REMAINDER(despues.id)
      return true
    })

    expect(await avisar()).toBe(1)
    expect(await titulos()).toEqual([expect.stringMatching(/^Ana G\./)])
  })

  it('sin nadie a quien avisar no queda como avisada', async () => {
    const apagado = { venueId, staffId: duenaId, type: 'RESERVATION_NEEDS_REVIEW' as const }
    await prisma.notificationPreference.create({ data: { ...apagado, enabled: false, channels: ['IN_APP', 'EMAIL'] } })
    await cita()
    expect(await avisar()).toBe(0)
    expect(await marcas()).toEqual([])

    await prisma.notificationPreference.deleteMany({ where: apagado })
    expect(await avisar()).toBe(1)
  })

  /** Más cajeras que el tope de 50; sólo campanita, para no esperar la pausa entre correos. */
  const muchasCajeras = async () => {
    const ids = await Promise.all(Array.from({ length: 51 }, () => alguien('CASHIER')))
    await prisma.notificationPreference.createMany({
      data: ids.map(staffId => ({
        venueId,
        staffId,
        type: 'RESERVATION_NEEDS_REVIEW' as const,
        enabled: true,
        channels: ['IN_APP' as const],
      })),
    })
  }

  it('muchas cajeras no dejan fuera a la gerente', async () => {
    await muchasCajeras()
    const gerente = await alguien('MANAGER')
    await cita()

    await avisar()

    const quienes = await avisados()
    expect(quienes).toEqual(expect.arrayContaining([duenaId, gerente]))
    expect(quienes).toHaveLength(50) // el tope de la sucursal, con la dueña adentro
  })

  it('muchas cajeras tampoco dejan fuera a RECEPCIÓN, que de fábrica sí puede contestar', async () => {
    await muchasCajeras()
    const recepcion = await alguien('HOST')
    await cita()

    await avisar()

    const quienes = await avisados()
    expect(quienes).toEqual(expect.arrayContaining([duenaId, recepcion]))
    expect(quienes).toHaveLength(50) // el tope de la sucursal, con la dueña adentro
  })

  it('más de 20 a la vez: salen en dos vueltas, sin repetir', async () => {
    const base = await cita()
    await prisma.reservation.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        ...(base as unknown as Prisma.ReservationCreateManyInput),
        id: undefined,
        cancelSecret: undefined,
        depositProcessorRef: null,
        confirmationCode: `ITEST-D1S-${RUN}-V${i}`,
      })),
    })

    expect(await avisar()).toBe(20)
    expect(await avisar()).toBe(1)
    expect(await avisar()).toBe(0)
    expect(await campanitas()).toHaveLength(21)
  })

  describe('si no es de hoy en la zona del negocio, dice el día', () => {
    /** Ayer a las 23:50 y hoy a las 00:10 en la zona del negocio: el mismo día en UTC. */
    const PASADA_LA_MEDIANOCHE = fromZonedTime(`${fecha(new Date())}T00:10:00`, TZ)
    const ANOCHE = new Date(PASADA_LA_MEDIANOCHE.getTime() - 20 * MIN)
    const DIA_DE_ANOCHE = formatInTimeZone(ANOCHE, TZ, 'EEEE d', { locale: es })
    const pagadaAntes = { depositPaidAt: new Date(ANOCHE.getTime() - HORA) }

    it('una cita', async () => {
      await cita({ startsAt: ANOCHE, ...pagadaAntes })
      await avisar(PASADA_LA_MEDIANOCHE)
      expect(await titulos()).toEqual([`Ana G. trae $300 de anticipo y su cita del ${DIA_DE_ANOCHE} a las 23:50 ya empezó`])
    })

    it('una clase, con una persona o con varias', async () => {
      const [una, varias] = [await clase(ANOCHE), await clase(ANOCHE)]
      await enClase(una, 'Ana Gómez', 300, pagadaAntes)
      await enClase(varias, 'Beto Ruiz', 200, pagadaAntes)
      await enClase(varias, 'Caro Díaz', 150, pagadaAntes)
      await avisar(PASADA_LA_MEDIANOCHE)
      expect((await titulos()).sort()).toEqual([
        `2 personas traen anticipo sin usar en Yoga del ${DIA_DE_ANOCHE} a las 23:50`,
        `Ana G. trae $300 de anticipo y Yoga del ${DIA_DE_ANOCHE} a las 23:50 ya empezó`,
      ])
    })

    it('la de hoy sigue con la hora sola', async () => {
      await cita({ startsAt: PASADA_LA_MEDIANOCHE, ...pagadaAntes })
      await avisar(new Date(PASADA_LA_MEDIANOCHE.getTime() + 20 * MIN))
      expect(await titulos()).toEqual(['Ana G. trae $300 de anticipo y su cita de las 00:10 ya empezó'])
    })
  })

  describe('en una clase', () => {
    it('dos con anticipo: un solo aviso con las dos, que lleva a la clase', async () => {
      const cs = await clase()
      const ana = await enClase(cs, 'Ana Gómez', 300)
      const beto = await enClase(cs, 'Beto Ruiz', 200)

      expect(await avisar()).toBe(1)

      const [n, ...mas] = await campanitas()
      expect(mas).toEqual([])
      expect(n.title).toBe(`2 personas traen anticipo sin usar en Yoga ${cuando(cs.startsAt)}`)
      expect(n.message).toMatch(
        /^(Ana G\. \(\$300\), Beto R\. \(\$200\)|Beto R\. \(\$200\), Ana G\. \(\$300\))\. Abre cada reserva y di qué pasó en la caja\.$/,
      )
      expect(n.actionUrl).toBe(`reservations/calendar?clase=${cs.id}`)
      expect(mockCorreo).toHaveBeenCalledTimes(1)
      for (const r of [ana, beto]) expect(mockCorreo.mock.calls[0][3]).toContain(`/venues/${slug}/reservations/${r.id}`)
      expect((await marcas()).map(m => m.entityId).sort()).toEqual([ana.id, beto.id].sort())
    })

    it('una sola: la nombra con su clase y lleva a su reserva', async () => {
      const cs = await clase()
      const ana = await enClase(cs, 'Ana Gómez', 300)

      await avisar()

      expect(await campanitas()).toEqual([
        expect.objectContaining({
          title: `Ana G. trae $300 de anticipo y Yoga ${cuando(cs.startsAt)} ya empezó`,
          message: 'Abre su reserva y di qué pasó en la caja.',
          actionUrl: `reservations/${ana.id}`,
        }),
      ])
    })

    it('manda la hora de la clase, no la que se quedó en la reserva', async () => {
      const cs = await clase()
      await enClase(cs, 'Ana Gómez', 300, { startsAt: hace(-DIA), endsAt: hace(-DIA - HORA) })

      expect(await avisar()).toBe(1)
      expect(await titulos()).toEqual([expect.stringContaining(`Yoga ${cuando(cs.startsAt)}`)])
    })

    it('quien paga después de avisada su clase recibe el suyo, y nadie repite', async () => {
      const gerente = await alguien('MANAGER')
      const cs = await clase(hace(40 * MIN))
      await enClase(cs, 'Ana Gómez', 300)
      await enClase(cs, 'Beto Ruiz', 200)
      await avisar()
      await enClase(cs, 'Caro Díaz', 150, { depositPaidAt: hace(16 * MIN) })
      mockCorreo.mockClear()

      expect(await avisar()).toBe(1)

      const suyas = (await campanitas()).filter(n => n.title.startsWith('Caro D. trae $150'))
      expect(suyas.map(n => n.recipientId).sort()).toEqual([duenaId, gerente].sort())
      expect(await campanitas()).toHaveLength(4)
      expect(mockCorreo).toHaveBeenCalledTimes(2)
    })

    it('entrega a medias, alguien contesta y otra paga: a cada quien sólo lo que no se le ha dicho', async () => {
      const gerente = await alguien('MANAGER')
      const { email } = await prisma.staff.findUniqueOrThrow({ where: { id: gerente } })
      mockCorreo.mockImplementation(async (to: string) => to !== email)
      const cs = await clase(hace(40 * MIN))
      const primeras = [await enClase(cs, 'Ana Gómez', 300), await enClase(cs, 'Beto Ruiz', 200)]
      await avisar()
      expect(await avisados()).toEqual([duenaId])

      // Contesta la que encabezaba el aviso: la otra sigue dicha a la dueña.
      const [{ metadata }] = await campanitas()
      const encabeza = (metadata as { reservationIds: string[] }).reservationIds[0]
      await RESPUESTAS.CHARGED_REMAINDER(encabeza)
      const queda = primeras.find(r => r.id !== encabeza)!.id === primeras[0].id ? 'Ana G.' : 'Beto R.'
      await enClase(cs, 'Caro Díaz', 150, { depositPaidAt: hace(16 * MIN) })
      mockCorreo.mockReset().mockResolvedValue(true)

      expect(await avisar()).toBe(1)

      const nuevas = (await campanitas()).slice(1)
      expect(nuevas.map(n => n.recipientId).sort()).toEqual([duenaId, gerente].sort())
      expect(nuevas.find(n => n.recipientId === duenaId)!.title).toMatch(/^Caro D\. trae \$150/)
      const suyo = nuevas.find(n => n.recipientId === gerente)!
      expect(suyo.title).toMatch(/^2 personas traen/)
      expect(suyo.message).toContain('Caro D. ($150)')
      expect(suyo.message).toContain(queda)
    })

    it('más de 100: las cuenta todas y dice cuántas no caben', async () => {
      const cs = await clase()
      const base = await enClase(cs, 'Ana Gómez', 300)
      await prisma.reservation.createMany({
        data: Array.from({ length: 101 }, (_, i) => ({
          ...(base as unknown as Prisma.ReservationCreateManyInput),
          id: undefined,
          cancelSecret: undefined,
          depositProcessorRef: null,
          confirmationCode: `ITEST-D1S-${RUN}-M${i}`,
        })),
      })

      expect(await avisar()).toBe(1)

      const [n] = await campanitas()
      expect(n.title).toMatch(/^102 personas traen anticipo sin usar/)
      expect(n.message).toMatch(/ y 2 más\. Abre cada reserva y di qué pasó en la caja\.$/)
      expect(await marcas()).toHaveLength(102)
    })
  })

  describe('el resumen de «No asistió» no espera a quien trae su anticipo sin usar', () => {
    const resumenes = () => prisma.notification.findMany({ where: { venueId, type: 'RESERVATION_NO_SHOW_SUMMARY' } })

    it('una con anticipo y otra que no vino: sale el resumen de siempre, y el aviso aparte', async () => {
      const cs = await clase()
      await enClase(cs, 'Ana Gómez', 300)
      const beto = await enClase(cs, 'Beto Ruiz', 0, { ...SIN_ANTICIPO, ...NO_VINO })

      expect(await sendClassNoShowSummaries(new Date())).toBe(1)
      await avisar()

      expect(await resumenes()).toEqual([
        expect.objectContaining({
          title: `Beto R. no asistió a Yoga de las ${hora(cs.startsAt)}`,
          message: 'Beto R. Si alguien sí llegó, abre su reserva y toca «Sí llegó».',
          actionUrl: `reservations/${beto.id}`,
        }),
      ])
      expect(await titulos()).toEqual([expect.stringMatching(/^Ana G\. trae \$300/)])
    })

    it.each([
      ['sin anticipo', SIN_ANTICIPO],
      ['con todo pagado al reservar en línea', { depositRequestedAt: null, cobroAceptado: PAGO_TODO }],
      ['con el anticipo pedido y sin pagar', { depositStatus: 'PENDING' as const, depositPaidAt: null }],
    ])('alguien Confirmada %s sí lo detiene, como siempre', async (_que, extra) => {
      const cs = await clase()
      await enClase(cs, 'Ana Gómez', 300, extra)
      await enClase(cs, 'Beto Ruiz', 0, { ...SIN_ANTICIPO, ...NO_VINO })

      expect(await sendClassNoShowSummaries(new Date())).toBe(0)
      expect(await resumenes()).toEqual([])
    })

    it('alguien Confirmada con el depósito que se pagó en línea ya no lo detiene: se queda así hasta que decidan (hz:0e9fdf20:D4)', async () => {
      const cs = await clase()
      await enClase(cs, 'Ana Gómez', 300, { depositRequestedAt: null })
      await enClase(cs, 'Beto Ruiz', 0, { ...SIN_ANTICIPO, ...NO_VINO })

      expect(await sendClassNoShowSummaries(new Date())).toBe(1)
      expect(await resumenes()).toEqual([expect.objectContaining({ title: expect.stringMatching(/^Beto R\. no asistió a Yoga/) })])
    })
  })

  describe('a los 3 días, su caso de dinero', () => {
    const casos = (category = CATEGORIA_ANTICIPO_SIN_RESPUESTA) =>
      prisma.moneyAnomaly.findMany({ where: { venueId, category }, orderBy: { detectedAt: 'asc' } })
    /** Terminó hace 3 días y una hora; se pagó antes. */
    const olvidada = (extra: Extra = {}) =>
      cita({ startsAt: hace(3 * DIA + 2 * HORA), endsAt: hace(3 * DIA + HORA), depositPaidAt: hace(5 * DIA), ...extra })
    const abierto = { resolvedAt: null, resolvedBy: null, resolutionKind: null }
    const cerradoSolo = (resolution: unknown) => ({
      resolvedAt: expect.any(Date),
      resolvedBy: 'SYSTEM',
      resolutionKind: 'EXPLICADO',
      resolution,
    })

    it('nace una sola vez, con su monto, su reserva y la hora de la cita en la llave', async () => {
      const c = await olvidada()

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(1)
      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)

      expect(await casos()).toEqual([
        expect.objectContaining({
          category: 'RESERVATION_PREPAYMENT_UNANSWERED',
          stripeEventId: `anticipo-sin-respuesta:${c.id}:${c.startsAt.toISOString()}`,
          reservationId: c.id,
          amount: pesos(300),
          owner: 'Avoqado',
          expectedState: expect.objectContaining({ venueId, confirmationCode: c.confirmationCode, motivo: expect.any(String) }),
          ...abierto,
        }),
      ])
      expect(llaveDeAnticipoSinRespuesta(c.id, c.startsAt)).toBe(`anticipo-sin-respuesta:${c.id}:${c.startsAt.toISOString()}`)
    })

    it('todavía no: terminó hace 2 días, o se pagó hace 2; ni de hace más de un mes', async () => {
      await olvidada({ startsAt: hace(2 * DIA + HORA), endsAt: hace(2 * DIA) })
      await olvidada({ depositPaidAt: hace(2 * DIA) })
      await olvidada({ startsAt: hace(40 * DIA), endsAt: hace(40 * DIA - HORA), depositPaidAt: hace(41 * DIA) })

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)
      expect(await casos()).toEqual([])
    })

    it('el depósito que se pagó al reservar en línea también (hz:0e9fdf20:D4)', async () => {
      const { id } = await olvidada({ depositRequestedAt: null })
      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(1)
      expect(await casos()).toEqual([expect.objectContaining({ reservationId: id, ...abierto })])
    })

    it('la clase, por la hora en que termina la clase', async () => {
      const cs = await clase(hace(3 * DIA + 2 * HORA))
      await enClase(cs, 'Ana Gómez', 300, { startsAt: hace(HORA), endsAt: hace(0), depositPaidAt: hace(5 * DIA) })
      const reciente = await clase(hace(2 * DIA))
      await enClase(reciente, 'Beto Ruiz', 200, { startsAt: hace(9 * DIA), endsAt: hace(9 * DIA - HORA), depositPaidAt: hace(9 * DIA) })

      await abrirCasosDeAnticiposSinRespuesta()

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)

      expect(await casos()).toEqual([
        expect.objectContaining({ stripeEventId: expect.stringContaining(cs.startsAt.toISOString()), ...abierto }),
      ])
    })

    it('contestada NO_SHOW nace igual y sigue abierto: falta decidir qué se hace con su dinero (hz:0e9fdf20:D4)', async () => {
      const [antes, despues] = [await olvidada(), await olvidada()]
      await RESPUESTAS.NO_SHOW(antes.id)
      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(2)
      await RESPUESTAS.NO_SHOW(despues.id)
      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)
      expect((await casos()).map(c => c.resolvedAt)).toEqual([null, null])
    })

    it.each(LAS_DE_LA_CAJA)('ya contestada (%s) no lo abre; contestada después, lo cierra solo', async respuesta => {
      const antes = await olvidada()
      await RESPUESTAS[respuesta](antes.id)
      const despues = await olvidada()
      await abrirCasosDeAnticiposSinRespuesta()
      expect((await casos()).map(c => c.reservationId)).toEqual([despues.id])

      await RESPUESTAS[respuesta](despues.id)
      await abrirCasosDeAnticiposSinRespuesta()

      expect(await casos()).toEqual([
        expect.objectContaining({ reservationId: despues.id, ...cerradoSolo(expect.stringContaining('Ya contestaron')) }),
      ])
    })

    it('se cierra al reagendar, y el horario nuevo abre el suyo a sus 3 días', async () => {
      const c = await olvidada()
      await abrirCasosDeAnticiposSinRespuesta()
      const nueva = { startsAt: hace(3 * DIA + HORA), endsAt: hace(3 * DIA + HORA / 2) }
      await prisma.reservation.update({ where: { id: c.id }, data: { startsAt: hace(-DIA), endsAt: hace(-DIA - HORA) } })
      await abrirCasosDeAnticiposSinRespuesta()
      expect(await casos()).toEqual([expect.objectContaining(cerradoSolo('La cita cambió de horario.'))])

      await prisma.reservation.update({ where: { id: c.id }, data: nueva })
      await abrirCasosDeAnticiposSinRespuesta()
      expect(await casos()).toEqual([
        expect.objectContaining(cerradoSolo('La cita cambió de horario.')),
        expect.objectContaining({ stripeEventId: llaveDeAnticipoSinRespuesta(c.id, nueva.startsAt), ...abierto }),
      ])
    })

    it('se cierra al cancelar y al devolver sin contestar', async () => {
      const cancelada = await olvidada()
      const devuelta = await olvidada()
      await abrirCasosDeAnticiposSinRespuesta()
      await prisma.reservation.update({ where: { id: cancelada.id }, data: { status: 'CANCELLED', depositStatus: 'FORFEITED' } })
      await devolverAnticipo({ venueId, reservationId: devuelta.id, staffId: duenaId })

      await abrirCasosDeAnticiposSinRespuesta()

      const porReserva = new Map((await casos()).map(c => [c.reservationId, c]))
      expect(porReserva.get(cancelada.id)).toMatchObject(cerradoSolo('El negocio se lo quedó.'))
      expect(porReserva.get(devuelta.id)).toMatchObject(cerradoSolo('Ya se pidió devolver su anticipo.'))
    })

    it('el que cerró una persona no cambia ni se vuelve a abrir', async () => {
      const [sigue, contestada] = [await olvidada(), await olvidada()]
      await abrirCasosDeAnticiposSinRespuesta()
      await prisma.moneyAnomaly.updateMany({
        where: { venueId },
        data: { resolvedAt: hace(HORA), resolvedBy: duenaId, resolutionKind: 'DEVUELTO', resolution: 'Transferencia 123' },
      })
      const antes = await casos()
      await RESPUESTAS.CHARGED_REMAINDER(contestada.id)

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)

      expect(await casos()).toEqual(antes)
      expect(antes.map(c => c.reservationId).sort()).toEqual([sigue.id, contestada.id].sort())
    })

    it('no se abre si ese dinero ya tiene el caso de su cuenta sin anticipo', async () => {
      const c = await olvidada({ status: 'CHECKED_IN', checkedInAt: hace(3 * DIA + 2 * HORA), depositPaidAt: hace(3 * DIA + HORA) })
      await prisma.order.create({
        data: {
          venueId,
          orderNumber: `D1S-${alAzar()}`,
          type: 'TAKEOUT',
          source: 'TPV',
          status: 'PENDING',
          paymentStatus: 'PENDING',
          subtotal: pesos(350),
          taxAmount: pesos(0),
          total: pesos(350),
          reservationId: c.id,
          createdAt: hace(3 * DIA + 2 * HORA),
        },
      })
      await abrirCasosDeAnticiposSinAplicar()
      expect(await casos(CATEGORIA_ANTICIPO_SIN_APLICAR)).toHaveLength(1)

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)
      expect(await casos()).toEqual([])
    })

    it('más de una página: ninguna se queda sin su caso por las que ya lo tienen, y todas se cierran', async () => {
      const base = await olvidada()
      await abrirCasosDeAnticiposSinRespuesta()
      await prisma.reservation.createMany({
        data: Array.from({ length: 501 }, (_, i) => ({
          ...(base as unknown as Prisma.ReservationCreateManyInput),
          id: undefined,
          cancelSecret: undefined,
          depositProcessorRef: null,
          confirmationCode: `ITEST-D1S-${RUN}-P${i}`,
        })),
      })

      expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(501)

      // hz:0e9fdf20:D4: cancelada y sin decidir seguiría abierto; aquí, cancelada con su devolución pedida.
      await prisma.reservation.updateMany({ where: { venueId }, data: { status: 'CANCELLED', refundStatus: 'PENDING' } })
      await abrirCasosDeAnticiposSinRespuesta()
      const resolution = 'La reserva se canceló. Ya se pidió devolver su anticipo.'
      expect(await prisma.moneyAnomaly.count({ where: { venueId, resolution } })).toBe(502)
    })

    describe('lo que sobró al llegar', () => {
      const sobrantes = () => casos(CATEGORIA_SOBRANTE_DEL_ANTICIPO)
      /** Su servicio cuesta $350: la llegada aplica lo que cabe. */
      const llega = async (anticipo: number, extra: Extra = {}) => {
        const c = await cita({ depositAmount: pesos(anticipo), ...extra })
        await checkInReservationAndOpenOrder({ reservationId: c.id, venueId, actor: HUMANO(), source: 'DASHBOARD', now: new Date() })
        const o = await prisma.order.findFirstOrThrow({ where: { reservationId: c.id }, include: { payments: true } })
        return { c, o }
      }

      it('nace una vez por la diferencia exacta', async () => {
        const { c, o } = await llega(500.5)
        expect(o.payments.map(p => Number(p.amount))).toEqual([350])

        expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(1)
        expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)

        expect(await sobrantes()).toEqual([
          expect.objectContaining({
            category: 'RESERVATION_PREPAYMENT_LEFTOVER',
            stripeEventId: `anticipo-sobrante:${o.id}`,
            reservationId: c.id,
            amount: new Prisma.Decimal('150.5'),
            expectedState: expect.objectContaining({
              orderId: o.id,
              orderNumber: o.orderNumber,
              motivo: 'Pagó $500.50 de anticipo y su cuenta fue de $350: devuélvele $150.50 o explica por qué no',
            }),
            ...abierto,
          }),
        ])
        expect(llaveDeSobranteDelAnticipo(o.id)).toBe(`anticipo-sobrante:${o.id}`)
        expect(await casos()).toEqual([])
      })

      it('no nace si se usó completo ni si todavía debe', async () => {
        await llega(350)
        await llega(350, { depositRequestedAt: null, cobroAceptado: PAGO_TODO })
        await llega(300)

        expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(0)
        expect(await sobrantes()).toEqual([])
      })

      it.each<[string, Extra]>([
        ['dejó un depósito', {}],
        ['pagó todo', { cobroAceptado: PAGO_TODO }],
      ])('lo que sobró de lo que pagó en línea abre el suyo, con su palabra: %s (hz:0e9fdf20:D4)', async (_caso, extra) => {
        const { c } = await llega(500, { depositRequestedAt: null, ...extra })

        expect(await abrirCasosDeAnticiposSinRespuesta()).toBe(1)

        const motivo = 'Pagó $500 de depósito y su cuenta fue de $350: devuélvele $150 o explica por qué no'
        expect(await sobrantes()).toMatchObject([{ reservationId: c.id, amount: pesos(150), expectedState: { motivo } }])
      })

      it('se cierra al deshacer la llegada; si vuelve a llegar, su cuenta nueva abre el suyo', async () => {
        const { c, o } = await llega(500)
        await abrirCasosDeAnticiposSinRespuesta()
        await deshacerLlegada({ reservationId: c.id, venueId, actor: HUMANO(), source: 'DASHBOARD', now: new Date() })

        await abrirCasosDeAnticiposSinRespuesta()
        expect(await sobrantes()).toEqual([
          expect.objectContaining(cerradoSolo('Se deshizo la llegada o se canceló: esa cuenta ya no trae el anticipo.')),
        ])

        await checkInReservationAndOpenOrder({ reservationId: c.id, venueId, actor: HUMANO(), source: 'DASHBOARD', now: new Date() })
        await abrirCasosDeAnticiposSinRespuesta()
        const [, nuevo] = await sobrantes()
        expect(nuevo).toMatchObject({ amount: pesos(150), ...abierto })
        expect(nuevo.stripeEventId).not.toBe(llaveDeSobranteDelAnticipo(o.id))
      })

      it('se cierra si la caja cancela esa cuenta', async () => {
        const { o } = await llega(500)
        await abrirCasosDeAnticiposSinRespuesta()
        await prisma.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } })

        await abrirCasosDeAnticiposSinRespuesta()

        expect(await sobrantes()).toEqual([expect.objectContaining({ resolvedBy: 'SYSTEM' })])
      })

      it('se cierra si se pide devolver el anticipo, y el que cerró una persona se queda igual', async () => {
        const { c } = await llega(500)
        const { c: otra } = await llega(500)
        await abrirCasosDeAnticiposSinRespuesta()
        await prisma.moneyAnomaly.updateMany({
          where: { reservationId: otra.id },
          data: { resolvedAt: hace(HORA), resolvedBy: duenaId, resolutionKind: 'DEVUELTO', resolution: 'Efectivo' },
        })
        await prisma.reservation.updateMany({
          where: { id: { in: [c.id, otra.id] } },
          data: { refundStatus: 'PENDING', refundRequestedAt: new Date() },
        })

        await abrirCasosDeAnticiposSinRespuesta()

        const porReserva = new Map((await sobrantes()).map(x => [x.reservationId, x]))
        expect(porReserva.get(c.id)).toMatchObject(cerradoSolo('Ya se pidió devolver su anticipo.'))
        expect(porReserva.get(otra.id)).toMatchObject({ resolvedBy: duenaId, resolution: 'Efectivo' })
      })
    })
  })
})
