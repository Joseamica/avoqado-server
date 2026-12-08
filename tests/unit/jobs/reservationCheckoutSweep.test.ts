/**
 * hz:ea4f509b:D7 — Barrido de las citas por pagar cada 5 min. Rescata la cita pagada cuyo aviso de Stripe se perdió y cierra las
 * abandonadas: (a) con liga y creadas hace ≥ 2 min, la menos consultada primero, sella la consulta aunque Stripe falle y decide con
 * la misma lectura que el aviso y el GET; (b) sin liga y con más de 5 min, las vence sin llamar a Stripe, sólo si siguen sin liga
 * (A1). Una vuelta a la vez.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'

const leerPagoDeLaCita = jest.fn()
const crearCitaPagada = jest.fn()
jest.mock('@/services/reservation/citaPagada.service', () => ({
  leerPagoDeLaCita: (...a: unknown[]) => leerPagoDeLaCita(...a),
  crearCitaPagada: (...a: unknown[]) => crearCitaPagada(...a),
}))
const vencerCitaPorPagar = jest.fn()
const vencerLaLiga = jest.fn()
jest.mock('@/services/reservation/citaPorPagar.service', () => ({
  vencerCitaPorPagar: (...a: unknown[]) => vencerCitaPorPagar(...a),
  vencerLaLiga: (...a: unknown[]) => vencerLaLiga(...a),
}))

import { ReservationCheckoutSweepJob } from '@/jobs/reservation-checkout-sweep.job'

const AHORA = new Date('2026-12-07T18:00:00Z')
const MIN = 60_000
const conLiga = (id: string, expiresAt = new Date(AHORA.getTime() + 20 * MIN)) => ({
  id,
  venueId: 'negocio-d7',
  checkoutSessionId: `cs_${id}`,
  ecommerceMerchantId: 'comercio-d7',
  expiresAt,
})
const pagada = (id: string) => ({
  checkoutSessionId: `cs_${id}`,
  pagado: true,
  montoPagado: new Prisma.Decimal(250),
  paymentIntentId: `pi_${id}`,
  pagadoEn: new Date(AHORA.getTime() - 3 * MIN),
})

/** La primera lectura es la de las citas con liga (a); la segunda, la de las que nunca tuvieron liga (b). */
const filas = (a: unknown[], b: unknown[] = []) =>
  prismaMock.reservationCheckout.findMany.mockResolvedValueOnce(a as any).mockResolvedValueOnce(b as any)

let job: ReservationCheckoutSweepJob
beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.reservationCheckout.findMany.mockReset()
  prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 1 })
  job = new ReservationCheckoutSweepJob()
})

describe('D7 · barrido de las citas por pagar', () => {
  it('pagada sin aviso → la crea, después de sellar la consulta', async () => {
    filas([conLiga('c1')])
    leerPagoDeLaCita.mockResolvedValue(pagada('c1'))
    crearCitaPagada.mockResolvedValue({ desenlace: 'CREADA', reservationId: 'r1' })

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 1, vencidas: 0 })

    expect(leerPagoDeLaCita).toHaveBeenCalledWith('c1', 10_000)
    expect(crearCitaPagada).toHaveBeenCalledWith('c1', pagada('c1'))
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', venueId: 'negocio-d7', status: 'ESPERANDO_PAGO' },
      data: { lastStripeCheckAt: expect.any(Date) },
    })
    expect(prismaMock.reservationCheckout.updateMany.mock.invocationCallOrder[0]).toBeLessThan(leerPagoDeLaCita.mock.invocationCallOrder[0])
  })

  it('la fila nunca consultada va primero: con liga, de hace ≥ 2 min, por lastStripeCheckAt con los nulos primero, hasta 50', async () => {
    filas([])

    await job.barrer(AHORA)

    expect(prismaMock.reservationCheckout.findMany).toHaveBeenNthCalledWith(1, {
      where: { status: 'ESPERANDO_PAGO', checkoutSessionId: { not: null }, createdAt: { lte: new Date(AHORA.getTime() - 2 * MIN) } },
      orderBy: [{ lastStripeCheckAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: 50,
      select: { id: true, venueId: true, checkoutSessionId: true, ecommerceMerchantId: true, expiresAt: true },
    })
  })

  it('sin sesión y con 5 min → VENCIDA sin llamar a Stripe, sólo si sigue sin liga (A1)', async () => {
    filas([], [{ id: 'c2', venueId: 'negocio-d7' }])
    vencerCitaPorPagar.mockResolvedValue(true)

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 1 })

    expect(prismaMock.reservationCheckout.findMany).toHaveBeenNthCalledWith(2, {
      where: { status: 'ESPERANDO_PAGO', checkoutSessionId: null, createdAt: { lte: new Date(AHORA.getTime() - 5 * MIN) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
      select: { id: true, venueId: true },
    })
    expect(vencerCitaPorPagar).toHaveBeenCalledWith('c2', { checkoutSessionId: null })
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(vencerLaLiga).not.toHaveBeenCalled()
  })

  it('la liga se instaló entre la selección y la escritura (A1) → no cuenta como vencida', async () => {
    filas([], [{ id: 'c2', venueId: 'negocio-d7' }])
    vencerCitaPorPagar.mockResolvedValue(false)

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 0 })
  })

  it('Stripe dice vencida → la vence con ESA liga', async () => {
    filas([conLiga('c3')])
    leerPagoDeLaCita.mockResolvedValue('VENCIDA')
    vencerCitaPorPagar.mockResolvedValue(true)

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 1 })

    expect(vencerCitaPorPagar).toHaveBeenCalledWith('c3', { checkoutSessionId: 'cs_c3' })
    expect(crearCitaPagada).not.toHaveBeenCalled()
  })

  it('abierta con la liga ya vencida → la vence en Stripe; abierta y vigente → nada', async () => {
    filas([conLiga('c4', new Date(AHORA.getTime() - MIN)), conLiga('c5')])
    leerPagoDeLaCita.mockResolvedValue('ABIERTA')
    vencerLaLiga.mockResolvedValue(true)

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 0 })

    expect(vencerLaLiga).toHaveBeenCalledTimes(1)
    expect(vencerLaLiga).toHaveBeenCalledWith(expect.objectContaining({ id: 'c4', venueId: 'negocio-d7' }), 'cs_c4')
    expect(vencerCitaPorPagar).not.toHaveBeenCalled()
  })

  it('Stripe no contesta → se queda sellada y se sigue con la siguiente', async () => {
    filas([conLiga('c6'), conLiga('c7')])
    leerPagoDeLaCita.mockResolvedValueOnce('SIN_RESPUESTA').mockResolvedValueOnce(pagada('c7'))
    crearCitaPagada.mockResolvedValue({ desenlace: 'CREADA', reservationId: 'r7' })

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 1, vencidas: 0 })

    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledTimes(2)
    expect(crearCitaPagada).toHaveBeenCalledTimes(1)
    expect(crearCitaPagada).toHaveBeenCalledWith('c7', pagada('c7'))
  })

  it('el error de una fila no frena la vuelta', async () => {
    filas([conLiga('c8'), conLiga('c9')], [{ id: 'c10', venueId: 'negocio-d7' }])
    leerPagoDeLaCita.mockResolvedValue(pagada('c9'))
    crearCitaPagada.mockRejectedValueOnce(new Error('se cayó la base')).mockResolvedValueOnce({ desenlace: 'CREADA', reservationId: 'r9' })
    vencerCitaPorPagar.mockResolvedValue(true)

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 1, vencidas: 1 })
  })

  it('otro camino ya la resolvió → no cuenta como creada', async () => {
    filas([conLiga('c11')])
    leerPagoDeLaCita.mockResolvedValue(pagada('c11'))
    crearCitaPagada.mockResolvedValue({ desenlace: 'YA_RESUELTA', reservationId: 'r11' })

    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 0 })
  })

  it('dos vueltas a la vez → la segunda no corre', async () => {
    let soltar!: () => void
    prismaMock.reservationCheckout.findMany.mockImplementationOnce(() => new Promise(resolve => (soltar = () => resolve([] as any))) as any)
    prismaMock.reservationCheckout.findMany.mockResolvedValue([] as any)

    const primera = job.barrer(AHORA)
    await expect(job.barrer(AHORA)).resolves.toEqual({ creadas: 0, vencidas: 0 })
    expect(prismaMock.reservationCheckout.findMany).toHaveBeenCalledTimes(1)

    soltar()
    await primera
    // Al terminar la primera, la bandera se suelta: la siguiente vuelta sí corre.
    await job.barrer(AHORA)
    expect(prismaMock.reservationCheckout.findMany).toHaveBeenCalledTimes(4)
  })
})
