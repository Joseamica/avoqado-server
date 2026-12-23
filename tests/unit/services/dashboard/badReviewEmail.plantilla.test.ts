/**
 * El correo de calificación baja sigue el diseño de correos de Avoqado (hz:882a0b95:D2): el nombre del negocio se lee
 * (gris #666, antes rosa muy claro sobre blanco), sin emojis en asunto ni título, logo arriba y abajo y botón negro.
 */
import { sendBadReviewNotifications } from '@/services/dashboard/badReviewNotification.service'
import prisma from '@/utils/prismaClient'

const mockSend = jest.fn().mockResolvedValue({ data: { id: 'x' }, error: null })
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: (o: unknown) => mockSend(o) } })) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venueSettings: { findUnique: jest.fn() }, staffVenue: { findMany: jest.fn() } },
}))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({ sendVenueNotification: jest.fn().mockResolvedValue([]) }))
jest.mock('@/services/demo/candadoDemo', () => ({ omitirPorDemo: jest.fn().mockResolvedValue(false) }))

const EMOJI = /\p{Extended_Pictographic}/u

it('nombre legible, diseño de Avoqado y todos los datos de la reseña', async () => {
  process.env.RESEND_API_KEY = 're_prueba'
  ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([{ staff: { email: 'duena@avoqado.io' } }])

  await sendBadReviewNotifications({
    reviewId: 'r1',
    venueId: 'v1',
    venueName: "O'Brien",
    venueSlug: 'obrien',
    rating: 2,
    tableNumber: '7',
    orderNumber: 'ORD-1',
    customerName: 'Ana',
    waiterName: 'Luis',
    comment: 'Tardó mucho',
    foodRating: 3,
    serviceRating: 1,
    ambienceRating: 4,
  })

  const { subject, html, text } = mockSend.mock.calls[0][0]
  expect(subject).toBe("Calificación baja (2/5) en O'Brien")
  expect(html).toMatch(/color:#666;">O&#39;Brien</)
  expect(html).not.toContain('#fee2e2')
  expect(html.match(/<h1[^>]*>([^<]*)<\/h1>/)![1]).not.toMatch(EMOJI)
  expect(html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
  expect(html).toContain('background-color:#000000')
  expect(html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
  expect(html).toContain('https://avoqado.io/privacy')
  for (const dato of ['2 de 5', 'ORD-1', 'Ana', 'Luis', 'Tardó mucho', '3/5', '1/5', '4/5', '>7<', 'r1', 'highlight=r1']) {
    expect(html).toContain(dato)
  }
  expect(html).not.toMatch(EMOJI)
  expect(text).toContain('Tardó mucho')
  expect(text).not.toMatch(EMOJI)
})
