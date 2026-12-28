/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: «¿Es otro?» cuando la clienta tiene dos paquetes que pagan la misma clase. El canje, el
 * ajuste, el pago de su reserva de hoy y su devolución son los de verdad. Lo de paquetes de una sola clase vive en
 * `llaveDeCanjeYAjuste.http`; aquí sólo se cuida que sus datos salgan igual.
 */
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { venueStartOfDay } from '@/utils/datetime'
import { adjustItemBalance, redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { asentar, enFila } from './enFila'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const H = 3_600_000
const ZONA = 'America/Mexico_City'
/** Esa hora de HOY en la zona del negocio, y cómo la dice la pregunta. */
const hoyA = (hora: number) => new Date(venueStartOfDay(ZONA).getTime() + hora * H)
const hora = (cuando: Date) => cuando.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: ZONA })
const LAS_9 = hora(hoyA(9))

describe('D5 · «¿Es otro?» con dos paquetes que pagan la misma clase (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  /** «8 CLASES», de Hatha y Yin. */
  let ochoClases: string
  let cuatroYin: string

  const nuevo = async (cubre: string[], cantidad: number, unlimited = false) =>
    (await estudio.saldo({ cubre, cantidad, unlimited })).balanceId

  beforeEach(async () => {
    estudio = await sembrarEstudio('es-otro')
    ochoClases = await nuevo([estudio.clases.hatha, estudio.clases.yin], 8)
    cuatroYin = await nuevo([estudio.clases.yin], 4)
  })
  afterEach(() => estudio.limpiar())

  /** «Redimir» 1 desde una pantalla que sabe preguntar. Con `visto` es el «Sí, es otro». */
  const canjear = (id: string, visto: string | null = null, llave?: string) =>
    redeemItemManually(estudio.venue.id, id, estudio.staffVenueId, undefined, llave, 1, visto)
  const ajustar = (id: string, cuantos: number) =>
    adjustItemBalance(estudio.venue.id, id, cuantos, 'Corrección', estudio.staffVenueId, undefined, null)
  const quedan = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
  const haceDosMinutos = ({ id }: { id: string }) =>
    prisma.creditTransaction.update({ where: { id }, data: { createdAt: new Date(Date.now() - 120_000) } })

  /** Lo que contesta en vez de mover, con sus datos como los recibe la pantalla. */
  async function pregunta(toque: Promise<unknown>) {
    const no = await toque.then(
      () => undefined,
      (error: { code?: string; message: string; details?: unknown }) => error,
    )
    expect(no?.code).toBe('CREDIT_LOOKS_REPEATED')
    return { texto: no!.message, details: JSON.parse(JSON.stringify(no!.details)) }
  }

  /** Una reserva de Ana para HOY a esa hora: su lugar en la clase o, si son servicios, una cita. `pagar` descuenta uno de cada saldo. */
  async function reservaDeHoy(productIds: string[], aLas = 9) {
    const venueId = estudio.venue.id
    const customerId = estudio.ana.id
    const [productId] = productIds
    const cuando = { startsAt: hoyA(aLas), endsAt: hoyA(aLas + 1), duration: 60 }
    const que = Object.values(estudio.clases).includes(productId)
      ? { classSessionId: (await prisma.classSession.create({ data: { venueId, productId, capacity: 10, ...cuando } })).id }
      : { productIds }
    const { id, confirmationCode } = await prisma.reservation.create({
      data: {
        ...{ venueId, customerId, guestName: 'Ana', confirmationCode: cuid(), status: 'CONFIRMED', productId },
        ...{ ...cuando, blockedEndsAt: cuando.endsAt, ...que },
      },
    })
    const pagar = (tx: Prisma.TransactionClient, balanceIds: string[]) =>
      redeemCreditsForReservation(tx, {
        venueId,
        reservationId: id,
        confirmationCode,
        balanceIds,
        creditsPerBalance: 1,
        customerId,
        expectedProductIds: productIds,
      })
    return { id, pagar }
  }
  async function pagada(productIds: string[], balanceIds: string[], aLas?: number) {
    const { id, pagar } = await reservaDeHoy(productIds, aLas)
    await prisma.$transaction(tx => pagar(tx, balanceIds))
    return id
  }

  it('a mano en «4 YIN» y a los 2 minutos en «8 CLASES»: pregunta y dice de cuál salió; luego, al revés', async () => {
    const primero = await haceDosMinutos(await canjear(cuatroYin))
    const { texto, details } = await pregunta(canjear(ochoClases))
    expect(texto).toBe(`Lupita Caja ya descontó 1 de Yin a las ${hora(primero.createdAt)} Fue en otro de sus paquetes.`)
    expect(details).toEqual({
      lastTransactionId: primero.id,
      quantity: -1,
      createdAt: primero.createdAt.toISOString(),
      createdByName: 'Lupita Caja',
      remaining: null,
      otherPack: true,
      productName: 'Yin',
    })
    expect(await quedan(ochoClases)).toBe(8)

    const segundo = await canjear(ochoClases, details.lastTransactionId)
    expect(await quedan(ochoClases)).toBe(7)
    const alReves = await pregunta(canjear(cuatroYin))
    expect(alReves.texto).toBe(
      `Lupita Caja ya descontó 1 de Hatha o Yin a las ${hora(segundo.createdAt)} Antes ya se había descontado 1 más. Quedan 3 de Yin.`,
    )
    expect(alReves.details).toMatchObject({ productName: 'Hatha o Yin', earlierQuantity: -1, remaining: 3, otherPack: false })
  })

  it('entre paquetes que no comparten ninguna clase no pregunta, ni por lo hecho a mano ni por su reserva de hoy', async () => {
    const cincoMasajes = await nuevo([estudio.servicios.masaje], 5)
    await canjear(cincoMasajes)
    await pagada([estudio.servicios.masaje], [cincoMasajes])
    await canjear(ochoClases)
    expect([await quedan(ochoClases), await quedan(cincoMasajes)]).toEqual([7, 3])
  })

  it('«Ajustar» también: al sumar, por lo que se sumó en el otro; al restar, por lo que se le descontó', async () => {
    const { createdAt } = await ajustar(cuatroYin, 2)
    const alSumar = await pregunta(ajustar(ochoClases, 1))
    expect(alSumar.texto).toBe(`Lupita Caja ya agregó 2 de Yin a las ${hora(createdAt)} Fue en otro de sus paquetes.`)
    await ajustar(ochoClases, -3)
    expect((await pregunta(ajustar(cuatroYin, -1))).details).toMatchObject({ quantity: -3, productName: 'Hatha o Yin', otherPack: true })
    expect([await quedan(ochoClases), await quedan(cuatroYin)]).toEqual([5, 6])
  })

  it('con el mismo nombre que el paquete que se mueve, los datos salen como siempre', async () => {
    const { createdAt } = await canjear(ochoClases)
    const enElMismo = await pregunta(canjear(ochoClases))
    expect(enElMismo.texto).toBe(`Lupita Caja ya descontó 1 de Hatha o Yin a las ${hora(createdAt)} Quedan 7.`)
    expect(enElMismo.details).not.toHaveProperty('productName')

    // Dos paquetes de una sola clase.
    const { vinyasa } = estudio.clases
    const [uno, otro] = [await nuevo([vinyasa], 5), await nuevo([vinyasa], 5)]
    await pagada([vinyasa], [uno])
    const deUna = await pregunta(canjear(otro))
    expect(deUna.texto).toBe(`Su reserva de Vinyasa de hoy a las ${LAS_9} ya descontó 1. Fue en otro de sus paquetes.`)
    expect(deUna.details).toEqual({
      lastTransactionId: expect.any(String),
      quantity: -1,
      createdAt: expect.any(String),
      createdByName: null,
      remaining: null,
      otherPack: true,
      reservations: { count: 1, quantity: -1, startsAt: hoyA(9).toISOString(), only: true },
    })
  })

  it('con la llave repetida contesta lo mismo: ni pregunta ni descuenta otra vez', async () => {
    const llave = cuid()
    await canjear(cuatroYin)
    const { details } = await pregunta(canjear(ochoClases, null, llave))
    const hecho = await canjear(ochoClases, details.lastTransactionId, llave)
    expect(await canjear(ochoClases, null, llave)).toEqual(hecho)
    expect(await quedan(ochoClases)).toBe(7)
  })

  describe('su reserva de hoy', () => {
    it('de Yin, pagada con «4 YIN»: en «8 CLASES» pregunta y dice «Yin», aunque Yin ya no acepte paquetes', async () => {
      const { yin } = estudio.clases
      await pagada([yin], [cuatroYin])
      await prisma.product.update({ where: { id: yin }, data: { allowCreditRedemption: false } })
      const { texto, details } = await pregunta(canjear(ochoClases))
      expect(texto).toBe(`Su reserva de Yin de hoy a las ${LAS_9} ya descontó 1. Fue en otro de sus paquetes.`)
      expect(details).not.toHaveProperty('productName')
      const reservations = { count: 1, quantity: -1, startsAt: hoyA(9).toISOString(), only: true }
      expect(details.reservations).toEqual({ ...reservations, productName: 'Yin' })
      expect((await pregunta(canjear(cuatroYin))).details.reservations).toEqual(reservations) // «Yin» ya es su nombre
      expect([await quedan(ochoClases), await quedan(cuatroYin)]).toEqual([8, 3])
    })

    it('de Hatha, pagada con «8 CLASES»: en «4 YIN» también cuenta, y junto a lo hecho a mano cada cosa dice la suya', async () => {
      const { createdAt } = await canjear(cuatroYin)
      await pagada([estudio.clases.hatha], [ochoClases])
      const { texto, details } = await pregunta(canjear(cuatroYin))
      expect(texto).toBe(
        `Lupita Caja ya descontó 1 de Yin a las ${hora(createdAt)} Su reserva de Hatha de hoy a las ${LAS_9} ya descontó 1. Quedan 3 de Yin.`,
      )
      expect(details).not.toHaveProperty('productName')
      expect(details.reservations).toMatchObject({ count: 1, only: false, productName: 'Hatha' })
      for (const [remainingQuantity, dice] of [
        [1, 'Queda 1 de Yin.'],
        [0, 'Ya no queda ninguno de Yin.'],
      ] as const) {
        await prisma.creditItemBalance.update({ where: { id: cuatroYin }, data: { remainingQuantity } })
        expect((await pregunta(canjear(cuatroYin))).texto).toBe(texto.replace('Quedan 3 de Yin.', dice))
      }
    })

    it('varias: dice la lista de sus clases, sin repetir', async () => {
      const { hatha, yin } = estudio.clases
      await pagada([yin], [ochoClases], 7)
      await pagada([hatha], [ochoClases], 9)
      await pagada([yin], [cuatroYin], 18)
      const { texto, details } = await pregunta(canjear(ochoClases))
      expect(texto).toBe('Sus 3 reservas de Hatha y Yin de hoy ya descontaron 3. Quedan 6 de Hatha o Yin.')
      expect(details.reservations).toMatchObject({ count: 3, quantity: -3, productName: 'Hatha y Yin' })
    })

    it('una cita de masaje y facial pagada con dos paquetes es UNA reserva', async () => {
      const { masaje, facial } = estudio.servicios
      await pagada([masaje, facial], [await nuevo([masaje], 4), await nuevo([facial], 4)])
      const { texto, details } = await pregunta(canjear(await nuevo([masaje, facial], 6)))
      expect(texto).toBe(`Su reserva de Facial y Masaje de hoy a las ${LAS_9} ya descontó 2. Fue en otro de sus paquetes.`)
      expect(details.reservations).toMatchObject({ count: 1, quantity: -2, productName: 'Facial y Masaje' })
    })

    it('y si de esa cita ya se devolvió el facial, cuenta y dice sólo el masaje', async () => {
      const { masaje, facial } = estudio.servicios
      // El facial lo pagó un Ilimitado que también sirve para masaje. «No llegó» sin devolución: un Ilimitado regresa siempre.
      const id = await pagada([masaje, facial], [await nuevo([masaje], 4), await nuevo([masaje, facial], 99_999, true)])
      await prisma.reservation.update({ where: { id }, data: { status: 'NO_SHOW' } })
      const policy = { creditRefundMode: 'NEVER', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 0 } as const
      await refundCreditsForReservation({ venueId: estudio.venue.id, reservationId: id, startsAt: hoyA(9), policy })
      const { texto, details } = await pregunta(canjear(await nuevo([masaje, facial], 6)))
      expect(texto).toBe(`Su reserva de Masaje de hoy a las ${LAS_9} ya descontó 1. Fue en otro de sus paquetes.`)
      expect(details.reservations).toMatchObject({ count: 1, quantity: -1, productName: 'Masaje' })
    })

    it('a la cita le cambiaron el servicio por uno que ese paquete no cubre: dice el nombre del paquete', async () => {
      const { masaje, facial } = estudio.servicios
      const deHathaOMasaje = await nuevo([estudio.clases.hatha, masaje], 6)
      const id = await pagada([masaje], [deHathaOMasaje])
      await prisma.reservation.update({ where: { id }, data: { productId: facial, productIds: [facial] } })
      const { texto, details } = await pregunta(canjear(deHathaOMasaje))
      expect(texto).toBe(`Su reserva de Hatha o Masaje de hoy a las ${LAS_9} ya descontó 1. Quedan 5.`)
      expect(details.reservations).not.toHaveProperty('productName')
    })
  })

  describe('al mismo tiempo', () => {
    it('dos canjes, uno en cada paquete: uno pasa y el otro pregunta', async () => {
      const r = await enFila(
        tx => tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id IN (${ochoClases}, ${cuatroYin}) ORDER BY id FOR UPDATE`,
        [ochoClases, cuatroYin].map(id => () => asentar(canjear(id))),
      )
      expect(r.map(x => x.error?.code)).toEqual([undefined, 'CREDIT_LOOKS_REPEATED'])
      expect([await quedan(ochoClases), await quedan(cuatroYin)]).toEqual([7, 4])
    })

    // Sin `visto` no se esperan los saldos: a ella sólo la detiene el candado, que por eso es de la clienta y no de una clase.
    it('una app vieja en uno y el panel en el otro: la vieja pasa sin preguntar y el panel la espera y pregunta', async () => {
      const candado = `creditos-a-mano:${estudio.venue.id}:${estudio.ana.id}`
      const r = await enFila(
        tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${candado}, 0))`,
        [() => asentar(redeemItemManually(estudio.venue.id, cuatroYin, estudio.staffVenueId)), () => asentar(canjear(ochoClases))],
      )
      expect(r.map(x => x.error?.code)).toEqual([undefined, 'CREDIT_LOOKS_REPEATED'])
      expect([await quedan(ochoClases), await quedan(cuatroYin)]).toEqual([8, 3])
    })

    it('la reserva de Yin que está descontando en «4 YIN»: el canje en «8 CLASES» la espera y pregunta', async () => {
      const { pagar } = await reservaDeHoy([estudio.clases.yin])
      const [canje] = await enFila(tx => pagar(tx, [cuatroYin]), [() => asentar(canjear(ochoClases))])
      expect(canje.error?.code).toBe('CREDIT_LOOKS_REPEATED')
      expect([await quedan(ochoClases), await quedan(cuatroYin)]).toEqual([8, 3])
    })
  })
})
