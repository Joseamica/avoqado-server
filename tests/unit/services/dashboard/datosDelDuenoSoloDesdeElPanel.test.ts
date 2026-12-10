/**
 * hz:9ec1f8a5:D4 — la CLABE y los documentos del KYC no se ven ni se cambian desde un aparato compartido.
 *
 * Una sesión abierta por PIN en la TPV (`terminalSerialNumber`) o el POS (`origen`), o la de la ayuda por WhatsApp
 * (`support-personal`), recibe 403 PANEL_SESSION_REQUIRED en «Activar cobros» y al subir, enviar o reenviar el KYC, aunque
 * sea del DUEÑO o diga SUPERADMIN. Desde el panel de la persona todo sigue igual.
 */
jest.mock('@/services/storage.service', () => ({
  uploadFileToStorage: jest.fn().mockResolvedValue('https://storage.test/doc.pdf'),
  buildStoragePath: jest.fn((path: string) => `dev/${path}`),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendKycDocumentUploadedNotification: jest.fn() }))

import { assertPaymentActivationAccess } from '@/services/dashboard/paymentActivation.service'
import {
  puedeVerDocumentosKyc,
  resubmitKycDocuments,
  submitKycForReview,
  uploadSingleKycDocument,
} from '@/services/dashboard/venueKyc.service'
import prisma from '@/utils/prismaClient'

const db = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  staffVenue: { findFirst: jest.Mock }
  staffOrganization: { findFirst: jest.Mock }
}

const archivo = { buffer: Buffer.from('x'), originalname: 'ine.pdf', mimetype: 'application/pdf' }

const SESIONES_DE_APARATO: Array<[string, Record<string, string>]> = [
  ['TPV (PIN en la terminal)', { terminalSerialNumber: 'AVQD-123' }],
  ['POS (PIN en la tablet)', { origen: 'POS' }],
  ['ayuda por WhatsApp', { venueId: 'support-personal' }],
]

const PUERTAS: Array<[string, (rol: string, extra: Record<string, string>) => Promise<unknown>]> = [
  ['Activar cobros', (rol, extra) => assertPaymentActivationAccess('venue-1', 'duena', rol, { userId: 'duena', ...extra })],
  [
    'subir un documento',
    (rol, extra) => uploadSingleKycDocument('venue-1', 'duena', 'ineUrl', archivo, rol, { userId: 'duena', ...extra }),
  ],
  ['enviar a revisión', (rol, extra) => submitKycForReview('venue-1', 'duena', rol, { userId: 'duena', ...extra })],
  ['reenviar tras un rechazo', (_rol, extra) => resubmitKycDocuments('venue-1', 'duena', {}, { userId: 'duena', ...extra })],
]

beforeEach(() => {
  jest.clearAllMocks()
  // La dueña tiene ficha de OWNER en la sucursal y sería superadmin real si lo dijera el token: sólo la sesión la frena.
  db.venue.findUnique.mockResolvedValue({
    id: 'venue-1',
    organizationId: 'org-1',
    name: 'Un negocio',
    slug: 'un-negocio',
    kycStatus: 'VERIFIED',
    staff: [{ id: 'sv-1' }],
  })
  db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1' })
  db.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' })
})

describe.each(PUERTAS)('%s', (_puerta, hacer) => {
  it.each(SESIONES_DE_APARATO)('🔴 la DUEÑA con sesión de %s → 403 PANEL_SESSION_REQUIRED', async (_n, extra) => {
    await expect(hacer('OWNER', extra)).rejects.toMatchObject({ statusCode: 403, code: 'PANEL_SESSION_REQUIRED' })
  })

  it('🔴 un SUPERADMIN que entró por PIN tampoco pasa', async () => {
    await expect(hacer('SUPERADMIN', { terminalSerialNumber: 'AVQD-9' })).rejects.toMatchObject({ code: 'PANEL_SESSION_REQUIRED' })
  })

  it('regresión: la misma DUEÑA desde su panel pasa la puerta (no es un 403)', async () => {
    const r = hacer('OWNER', { venueId: 'venue-1' }).catch((e: { statusCode?: number }) => e)
    await expect(r).resolves.not.toMatchObject({ statusCode: 403 })
  })
})

describe('ver las ligas del KYC en la ficha (D2)', () => {
  it('🔴 un SUPERADMIN que entró por PIN no las ve', async () => {
    db.staffVenue.findFirst.mockResolvedValue({ id: 'fila-sa' }) // sería superadmin real
    await expect(
      puedeVerDocumentosKyc('venue-1', { userId: 'sa', role: 'SUPERADMIN', terminalSerialNumber: 'AVQD-1' } as never),
    ).resolves.toBe(false)
  })
})
