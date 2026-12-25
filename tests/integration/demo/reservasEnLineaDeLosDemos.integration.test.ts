/**
 * Los negocios demo de citas nacen con su página de reservas prendida, y reservar ahí no le manda nada a nadie.
 *
 * Antes la semilla no creaba `ReservationSettings`: la página pública contestaba «Las reservaciones en línea están deshabilitadas» y
 * quien vende no podía enseñarla. Aquí se siembra el salón y se recorre la página por HTTP, como lo hace el widget: el negocio, sus
 * horarios y una reserva con un teléfono cualquiera.
 *
 * Contra base real. Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci \
 *   --runTestsByPath tests/integration/demo/reservasEnLineaDeLosDemos.integration.test.ts
 */
import request from 'supertest'

import app from '@/app'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { deleteVenueDataTx } from '@/services/cleanup/liveDemoCleanup.service'
import { sembrarNegociosDemo } from '@/services/demo/negociosDemo.service'

jest.setTimeout(180_000)

const venues: string[] = []

async function sembrar(soloClave: string) {
  const { ok, fallas } = await sembrarNegociosDemo({ soloClave })
  expect(fallas).toEqual([])
  venues.push(ok[0].venueId)
  return prisma.venue.findUniqueOrThrow({ where: { id: ok[0].venueId }, select: { id: true, slug: true } })
}

beforeAll(() => {
  process.env.NEGOCIOS_DEMO_PASSWORD = 'demo-prueba-1234'
})

afterAll(async () => {
  // Con la misma limpieza que usan los demos; sin ids no se borra nada.
  for (const venueId of venues) {
    await withDeadlockRetry(tx => deleteVenueDataTx(tx, venueId), { etiqueta: 'reservas-demo.limpieza', timeout: 60_000, maxWait: 10_000 })
  }
})

describe('la página de reservas de los negocios demo', () => {
  it('el salón: se ve, tiene horarios, se reserva sin pagar y no sale ningún mensaje', async () => {
    const { id: venueId, slug } = await sembrar('bloom')
    const base = `/api/v1/public/venues/${slug}`

    const info = await request(app).get(`${base}/info`)
    expect(info.status).toBe(200)
    const corte = info.body.products.find((p: { name: string }) => p.name === 'Corte y peinado')
    expect(corte).toMatchObject({ duration: 45, upfrontPolicy: 'at_venue' })
    // El teléfono del demo es inventado: sin «Escríbenos», que abriría un WhatsApp que no existe.
    expect(info.body.chat.canMessage).toBe(false)

    // El primer día abierto a partir de mañana (el domingo el horario de fábrica cierra).
    let horarios: Array<{ startsAt: string; endsAt: string }> = []
    for (let dia = 1; dia <= 3 && horarios.length === 0; dia++) {
      const date = new Date(Date.now() + dia * 86_400_000).toISOString().slice(0, 10)
      const res = await request(app).get(`${base}/availability`).query({ date, duration: 45, productId: corte.id })
      expect(res.status).toBe(200)
      horarios = res.body.slots
    }
    expect(horarios.length).toBeGreaterThan(0)

    const { startsAt, endsAt } = horarios[0]
    const reserva = await request(app)
      .post(`${base}/reservations`)
      .send({ startsAt, endsAt, duration: 45, productId: corte.id, guestName: 'Clienta de prueba', guestPhone: '5555555555' })
    expect(reserva.status).toBe(201)
    expect(reserva.body).toMatchObject({ status: 'CONFIRMED', depositRequired: false })
    expect(await prisma.reservation.count({ where: { venueId, guestName: 'Clienta de prueba' } })).toBe(1)

    // El WhatsApp de confirmación se intenta y el candado lo para.
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Candado demo: WhatsApp .* no se manda \(negocio demo\)/), { venueId })
  })

  it('el reinicio de la noche la deja prendida otra vez, y un giro sin citas sigue sin página', async () => {
    const antes = await sembrar('bloom')
    const despues = await sembrar('bloom')
    expect(despues.id).not.toBe(antes.id)
    expect((await request(app).get(`/api/v1/public/venues/${despues.slug}/info`)).status).toBe(200)

    const boutique = await sembrar('lunaria')
    // Contesta lo mínimo, sin catálogo (hz:0e9fdf20:D1): la página dice que no hay reservas en línea.
    const sinPagina = await request(app).get(`/api/v1/public/venues/${boutique.slug}/info`)
    expect(sinPagina.body).toMatchObject({ publicBooking: { enabled: false }, products: [] })
  })
})
