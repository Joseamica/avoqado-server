/**
 * hz:446f6f48:D1 — aprobar los documentos deja ACTIVO a un negocio nuevo, y NO reactiva a uno suspendido o cerrado.
 * hz:10fba840:D2 — `statusChangedAt` es «desde cuándo está así» y decide el cobro de una suspendida: sólo se mueve si el estado cambia.
 */
import { Prisma, VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { approveKyc, markKycInReview, rejectKyc } from '@/services/superadmin/kycReview.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { sendNotification } from '@/services/dashboard/notification.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/notification.service', () => ({ sendNotification: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendKycDocumentsToBlumon: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/superadmin/blumonExcelGenerator.service', () => ({
  generateBlumonExcel: jest.fn().mockResolvedValue({ success: false }),
}))

const db = prisma as any
const aprobar = async (status: VenueStatus) => {
  const venue = { id: 'v1', name: 'Estética Luna', slug: 'estetica-luna', kycStatus: 'IN_REVIEW', status }
  db.venue.findUnique.mockResolvedValue(venue)
  db.staffVenue.findFirst.mockResolvedValue({ staffId: 'dueno' })
  db.venue.update.mockImplementation(({ data }: any) => Promise.resolve({ ...venue, ...data }))
  const r = await approveKyc('v1', 'sa')
  return { r, escrito: db.venue.update.mock.calls[0][0] }
}

beforeEach(() => jest.clearAllMocks())

it.each([VenueStatus.ONBOARDING, VenueStatus.TRIAL, VenueStatus.PENDING_ACTIVATION, VenueStatus.ACTIVE])(
  'un negocio %s queda ACTIVE con active=true, y al dueño se le avisa; la fecha sólo se mueve si no estaba ACTIVE',
  async status => {
    const { escrito } = await aprobar(status)
    expect(escrito.data).toEqual({
      kycStatus: 'VERIFIED',
      kycCompletedAt: expect.any(Date),
      kycVerifiedBy: 'sa',
      status: 'ACTIVE',
      active: true,
      ...(status !== 'ACTIVE' && { statusChangedAt: expect.any(Date), statusChangedBy: 'sa' }),
    })
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'dueno' }))
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'KYC_APPROVED', data: { previousStatus: status, newStatus: 'ACTIVE' } }),
    )
  },
)

it.each([VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])(
  'un negocio %s: se aprueban sus documentos, sigue igual y no se le dice que ya puede cobrar',
  async status => {
    const { r, escrito } = await aprobar(status)
    expect(escrito.data).toEqual({ kycStatus: 'VERIFIED', kycCompletedAt: expect.any(Date), kycVerifiedBy: 'sa' })
    expect(r.status).toBe(status)
    expect(sendNotification).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'KYC_APPROVED', data: { previousStatus: status, newStatus: status } }),
    )
  },
)

it('si lo suspenden o alguien más lo aprueba en ese momento, no lo pisa ni lo repite: 409 y nada de bitácora', async () => {
  db.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Luna', kycStatus: 'IN_REVIEW', status: 'ACTIVE' })
  db.venue.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('no', { code: 'P2025', clientVersion: 'x' }))
  await expect(approveKyc('v1', 'sa')).rejects.toMatchObject({ statusCode: 409 })
  expect(db.venue.update.mock.calls[0][0].where).toEqual({ id: 'v1', status: 'ACTIVE', kycStatus: 'IN_REVIEW' })
  expect(logAction).not.toHaveBeenCalled()
})

describe.each([VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED, VenueStatus.ACTIVE, VenueStatus.PENDING_ACTIVATION])(
  'un negocio %s: ni rechazar ni revisar sus documentos cambia su estado, ni desde cuándo está así',
  status => {
    const venue = { id: 'v1', name: 'Estética Luna', kycStatus: 'PENDING_REVIEW', status }
    beforeEach(() => {
      db.venue.findUnique.mockResolvedValue(venue)
      db.staffVenue.findFirst.mockResolvedValue({ staffId: 'dueno' })
      db.venue.update.mockImplementation(({ data }: any) => Promise.resolve({ ...venue, ...data }))
    })

    it('al rechazar', async () => {
      await rejectKyc('v1', 'sa', 'La identificación está borrosa', ['ineUrl'])
      expect(db.venue.update.mock.calls[0][0].data).toEqual({
        kycStatus: 'REJECTED',
        kycRejectionReason: 'La identificación está borrosa',
        kycRejectedDocuments: ['ineUrl'],
        kycVerifiedBy: 'sa',
      })
    })

    it('al empezar a revisar', async () => {
      await markKycInReview('v1', 'sa')
      expect(db.venue.update.mock.calls[0][0].data).toEqual({ kycStatus: 'IN_REVIEW', kycVerifiedBy: 'sa' })
    })
  },
)
