/**
 * hz:34572469:D1 — el DUEÑO de la organización sin ficha en el local también envía y reenvía su KYC.
 * La puerta se prueba sola: con el estado VERIFIED, pasar la puerta termina en el 400 del estado y no en el 403.
 */
jest.mock('@/services/storage.service', () => ({
  uploadFileToStorage: jest.fn().mockResolvedValue('https://storage.test/doc.pdf'),
  buildStoragePath: jest.fn((path: string) => `dev/${path}`),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendKycDocumentUploadedNotification: jest.fn() }))

import { resubmitKycDocuments, submitKycForReview } from '@/services/dashboard/venueKyc.service'
import prisma from '@/utils/prismaClient'

const db = prisma as unknown as { venue: { findUnique: jest.Mock }; staffOrganization: { findFirst: jest.Mock } }

const enviar = () => submitKycForReview('venue-1', 'duena', 'OWNER')
const reenviar = () => resubmitKycDocuments('venue-1', 'duena', {})

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue({ id: 'venue-1', organizationId: 'org-1', name: 'Un negocio', kycStatus: 'VERIFIED', staff: [] })
})

describe.each([
  ['enviar a revisión', enviar],
  ['reenviar tras un rechazo', reenviar],
])('KYC · %s', (_n, hacer) => {
  it('la dueña de la organización sin ficha pasa la puerta', async () => {
    db.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' })
    await expect(hacer()).rejects.toMatchObject({ statusCode: 400 })
    expect(db.staffOrganization.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ staffId: 'duena', organizationId: 'org-1', role: 'OWNER', isActive: true }),
      }),
    )
  })

  it('sin ficha ni membresía de dueño sigue en 403', async () => {
    db.staffOrganization.findFirst.mockResolvedValue(null)
    await expect(hacer()).rejects.toMatchObject({ statusCode: 403 })
  })
})
