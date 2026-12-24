/** Los avisos de documentos al dueño: en español, sin «KYC», y al aprobar se avisa de las terminales pagadas (hz:7ec64f51:D1 y D2). */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn(), update: jest.fn() },
    staffVenue: { findFirst: jest.fn(), findMany: jest.fn() },
    staff: { findUnique: jest.fn() },
    terminal: { count: jest.fn() },
    terminalOrder: { findFirst: jest.fn(), findMany: jest.fn() },
    onboardingProgress: { findUnique: jest.fn() },
  },
}))
const avisar = jest.fn()
jest.mock('@/services/dashboard/notification.service', () => ({ sendNotification: (...a: unknown[]) => avisar(...a) }))
const correoInterno = jest.fn()
jest.mock('@/services/resend.service', () => ({
  sendKycDocumentsToBlumon: jest.fn().mockResolvedValue(true),
  sendKycSubmissionNotification: (...a: unknown[]) => correoInterno(...a),
}))
jest.mock('@/services/superadmin/blumonExcelGenerator.service', () => ({
  generateBlumonExcel: jest.fn().mockResolvedValue({ success: false }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
const porEnviar = jest.fn()
const freno = jest.fn()
jest.mock('@/services/dashboard/terminalOrder/puedeSalir', () => ({ porQueNoSale: (...a: unknown[]) => freno(...a) }))
jest.mock('@/services/dashboard/terminalOrder/terminalOrder.service', () => ({
  avisarPedidosPorEnviar: (...a: unknown[]) => porEnviar(...a),
}))

import prisma from '@/utils/prismaClient'
import { approveKyc, markKycInReview, notifySuperadminsNewKycSubmission, rejectKyc } from '@/services/superadmin/kycReview.service'

const db = prisma as any
const venue = (extra = {}) => ({ id: 'v1', name: 'Estética Luna', slug: 'estetica-luna', type: 'SALON', kycStatus: 'IN_REVIEW', ...extra })
const superadmin = (staffId: string, email = `${staffId}@avoqado.io`) => ({ staffId, staff: { email } })
const alEquipo = () => avisar.mock.calls.map(c => c[0]).filter(n => n.type === 'NEW_KYC_SUBMISSION')
const alDueno = () => avisar.mock.calls.map(c => c[0]).filter(n => n.recipientId === 'dueno')

beforeEach(() => {
  jest.resetAllMocks()
  db.venue.findUnique.mockResolvedValue(venue())
  db.venue.update.mockResolvedValue(venue())
  db.staffVenue.findFirst.mockResolvedValue({ staffId: 'dueno' })
  db.staffVenue.findMany.mockResolvedValue([])
  db.terminal.count.mockResolvedValue(0)
  db.terminalOrder.findFirst.mockResolvedValue(null)
  freno.mockResolvedValue(null)
  db.terminalOrder.findMany.mockResolvedValue([])
})
afterEach(() => {
  for (const n of alDueno()) {
    const texto = `${n.title} ${n.message} ${n.actionLabel ?? ''}`
    expect(texto).not.toMatch(/KYC|Your|documents|Dashboard|—|undefined|null/)
    if (n.actionUrl) expect(n.actionUrl).toMatch(/^(\/venues\/estetica-luna\/|https:\/\/youtu\.be\/)/)
  }
})

describe('aprobados', () => {
  it('sin terminal: le ofrece comprarla y no promete que ya puede cobrar', async () => {
    await approveKyc('v1', 'sa')
    const [n] = alDueno()
    expect(n.title).toBe('Tus documentos quedaron aprobados')
    expect(n.message).not.toMatch(/ya puedes cobrar/i)
    expect(n).toMatchObject({ actionLabel: 'Comprar mi terminal', actionUrl: '/venues/estetica-luna/devices?action=buy' })
    expect(n.message).toContain('https://youtu.be/d00_qdepldY')
    expect(porEnviar).toHaveBeenCalledWith('v1')
  })

  it('a uno suspendido no se le escribe, pero el equipo sí se entera de la terminal que ya pagó', async () => {
    db.venue.findUnique.mockResolvedValue(venue({ status: 'SUSPENDED' }))
    await approveKyc('v1', 'sa')
    expect(alDueno()).toEqual([])
    expect(porEnviar).toHaveBeenCalledWith('v1')
  })

  it('si ya la pagó: le dice que va en camino a enviarse y lo lleva a su pedido', async () => {
    db.terminalOrder.findFirst.mockResolvedValue({ id: 'ord_1' })
    await approveKyc('v1', 'sa')
    const [n] = alDueno()
    expect(n.message).toMatch(/preparar el envío de tu terminal/)
    expect(n).toMatchObject({ actionLabel: 'Ver mi pedido', actionUrl: '/venues/estetica-luna/devices/orders/ord_1' })
  })

  it.each([
    ['ya se devolvió', { devuelto: true, motivo: 'x' }, 'Comprar mi terminal'],
    ['está en disputa', { devuelto: false, motivo: 'x' }, 'Ir a mi panel'],
  ])('si su pedido %s, no le promete el envío', async (_n, motivo, boton) => {
    db.terminalOrder.findFirst.mockImplementation(async ({ where }: any) => (where.paymentStatus === 'PAID' ? { id: 'ord_1' } : null))
    freno.mockResolvedValue(motivo)
    await approveKyc('v1', 'sa')
    const [n] = alDueno()
    expect(n.message).not.toMatch(/preparar el envío/)
    expect(n.actionLabel).toBe(boton)
  })

  it.each([
    ['PROOF_UPLOADED', /Ya tenemos el comprobante/],
    ['AWAITING_PROOF', /espera tu transferencia/],
    ['REJECTED', /espera tu transferencia/],
  ])('si eligió SPEI y su pago va en camino (%s): lo lleva a su pedido, no le vende otra', async (paymentStatus, texto) => {
    db.terminalOrder.findFirst.mockImplementation(async ({ where }: any) =>
      where.paymentMethod === 'SPEI' ? { id: 'ord_2', paymentStatus } : null,
    )
    await approveKyc('v1', 'sa')
    const [n] = alDueno()
    expect(n.message).toMatch(texto)
    expect(n).toMatchObject({ actionLabel: 'Ver mi pedido', actionUrl: '/venues/estetica-luna/devices/orders/ord_2' })
  })

  it('si su pedido por SPEI venció: no le vende otra sin decirle qué hacer si ya transfirió', async () => {
    db.terminalOrder.findFirst.mockImplementation(async ({ where }: any) => (where.paymentStatus === 'EXPIRED' ? { id: 'ord_3' } : null))
    await approveKyc('v1', 'sa')
    const [n] = alDueno()
    expect(n.message).toMatch(/Si ya transferiste, no vuelvas a pagar: escríbenos a hola@avoqado\.io/)
    expect(n).toMatchObject({ actionLabel: 'Ver mi pedido', actionUrl: '/venues/estetica-luna/devices/orders/ord_3' })
  })

  it('si ya tiene terminal: no le vende otra', async () => {
    db.terminal.count.mockResolvedValue(1)
    await approveKyc('v1', 'sa')
    expect(alDueno()[0].actionLabel).toBe('Ir a mi panel')
  })
})

describe('por cambiar', () => {
  it('nombra el documento y la razón, y dice que los demás están bien', async () => {
    await rejectKyc('v1', 'sa', 'La foto salió borrosa', ['comprobanteDomicilioUrl'])
    const [n] = alDueno()
    expect(n.title).toBe('Necesitamos otra vez un documento')
    expect(n.message).toMatch(/Comprobante de domicilio/i)
    expect(n.message).toMatch(/La foto salió borrosa/)
    expect(n.message).toMatch(/Los demás están bien/)
    // La campana se guarda en la base: nunca lleva la liga privada. El correo sí (hz:7ec64f51:D4).
    expect(n.actionUrl).toBe('/venues/estetica-luna/settings/local/documents')
    expect(n.emailActionUrl).toMatch(/\/documentos\/[\w-]+#token=[a-f0-9]{64}$/)
  })

  it('sin decir cuál, no afirma que los demás están bien', async () => {
    await rejectKyc('v1', 'sa', 'No se leen')
    expect(alDueno()[0].message).not.toMatch(/Los demás están bien/)
  })
})

describe('recibidos y en revisión', () => {
  it('al enviarlos, el dueño recibe SU aviso aunque no haya ningún superadmin', async () => {
    await notifySuperadminsNewKycSubmission('v1', 'Estética Luna')
    const [n] = alDueno()
    expect(n.title).toBe('Recibimos tus documentos')
    expect(n.message).toMatch(/1 a 2 días hábiles/)
    expect(n.actionUrl).toMatch(/^https:\/\/youtu\.be\//)
  })

  it('al equipo se le avisa en español', async () => {
    db.staffVenue.findMany.mockResolvedValue([superadmin('sa')])
    await notifySuperadminsNewKycSubmission('v1', 'Estética Luna')
    const equipo = avisar.mock.calls.map(c => c[0]).find(n => n.recipientId === 'sa')
    expect(`${equipo.title} ${equipo.message} ${equipo.actionLabel}`).not.toMatch(/New|submitted|Review/)
  })

  it('en revisión', async () => {
    db.venue.findUnique.mockResolvedValue(venue({ kycStatus: 'PENDING_REVIEW' }))
    await markKycInReview('v1', 'sa')
    expect(alDueno()[0].title).toBe('Estamos revisando tus documentos')
  })
})

describe('el correo interno del equipo: uno por envío, a toda la lista (hz:7ec64f51:D6)', () => {
  const enviar = () => notifySuperadminsNewKycSubmission('v1', 'Estética Luna')

  it('con 2 superadmins sale UN correo con la lista completa, y cada quien recibe su campana sin correo', async () => {
    db.staffVenue.findMany.mockResolvedValue([superadmin('sa1'), superadmin('sa2')])
    await enviar()
    expect(correoInterno).toHaveBeenCalledTimes(1)
    expect(correoInterno).toHaveBeenCalledWith({
      venueName: 'Estética Luna',
      venueId: 'v1',
      actionUrl: '/superadmin/kyc/v1',
      recipients: ['onboarding@avoqado.io', 'sa1@avoqado.io', 'sa2@avoqado.io'],
      terminalPagada: undefined,
    })
    expect(alEquipo().map(n => [n.recipientId, n.channels])).toEqual([
      ['sa1', ['IN_APP']],
      ['sa2', ['IN_APP']],
    ])
  })

  it('sin repetidos y sin direcciones que no reciben', async () => {
    db.staffVenue.findMany.mockResolvedValue([superadmin('sa1', 'onboarding@avoqado.io'), superadmin('sa2', 'superadmin@superadmin.com')])
    await enviar()
    expect(correoInterno.mock.calls[0][0].recipients).toEqual(['onboarding@avoqado.io'])
  })

  it('sin ningún superadmin activo, el alias de altas sí lo recibe', async () => {
    await enviar()
    expect(correoInterno.mock.calls[0][0].recipients).toEqual(['onboarding@avoqado.io'])
    expect(alEquipo()).toEqual([])
  })

  it('respeta ONBOARDING_NOTIFICATIONS_EMAIL', async () => {
    const antes = process.env.ONBOARDING_NOTIFICATIONS_EMAIL
    process.env.ONBOARDING_NOTIFICATIONS_EMAIL = 'leads@avoqado.io'
    try {
      await enviar()
      expect(correoInterno.mock.calls[0][0].recipients).toEqual(['leads@avoqado.io'])
    } finally {
      if (antes === undefined) delete process.env.ONBOARDING_NOTIFICATIONS_EMAIL
      else process.env.ONBOARDING_NOTIFICATIONS_EMAIL = antes
    }
  })

  it('dice qué terminal ya pagó, para elegir el procesador de esa marca (hz:7ec64f51:D2)', async () => {
    db.terminalOrder.findMany.mockResolvedValue([{ items: [{ productName: 'PAX A910S', quantity: 2 }] }])
    await enviar()
    expect(correoInterno.mock.calls[0][0].terminalPagada).toBe('PAX A910S × 2')
  })

  it('si no se puede leer lo que pagó, el correo sale igual', async () => {
    db.terminalOrder.findMany.mockRejectedValue(new Error('base caída'))
    await enviar()
    expect(correoInterno).toHaveBeenCalledTimes(1)
  })

  it('si falla el correo, la campana llega y no lanza', async () => {
    db.staffVenue.findMany.mockResolvedValue([superadmin('sa1')])
    correoInterno.mockRejectedValue(new Error('correo caído'))
    await expect(enviar()).resolves.toBeUndefined()
    expect(alEquipo()).toHaveLength(1)
  })

  it('si falla la campana de uno, sale el correo, le llega a los demás y no lanza', async () => {
    db.staffVenue.findMany.mockResolvedValue([superadmin('sa1'), superadmin('sa2')])
    avisar.mockImplementation(async n => {
      if (n.recipientId === 'sa1') throw new Error('campana caída')
    })
    await expect(enviar()).resolves.toBeUndefined()
    expect(correoInterno).toHaveBeenCalledTimes(1)
    expect(alEquipo().map(n => n.recipientId)).toEqual(['sa1', 'sa2'])
  })

  it('si no se puede leer quiénes son superadmins, el alias recibe el correo y no lanza', async () => {
    db.staffVenue.findMany.mockRejectedValue(new Error('base caída'))
    await expect(enviar()).resolves.toBeUndefined()
    expect(correoInterno.mock.calls[0][0].recipients).toEqual(['onboarding@avoqado.io'])
  })
})
