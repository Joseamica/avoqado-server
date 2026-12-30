/**
 * Tests for the `notification.service` channel-resolution logic.
 *
 * Bug F (2026-05-27) — `KYC_APPROVED` notifications stored only `[IN_APP]` because the default preference object overrode the
 * caller's requested EMAIL channel. (El correo interno de documentos vive en `kycReview.avisos.test.ts` desde hz:7ec64f51:D6.)
 */
import { AlertType, NotificationType, NotificationChannel, NotificationPriority } from '@prisma/client'

// --- Mocks (must run before importing the SUT) ------------------------------

jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: jest.fn(() => ({ broadcastNewNotification: jest.fn() })),
  },
}))

jest.mock('../../../../src/services/resend.service', () => ({
  __esModule: true,
  sendNotificationEmail: jest.fn().mockResolvedValue(true),
}))

jest.mock('../../../../src/services/mobile/push.mobile.service', () => ({
  __esModule: true,
  sendPushNotification: jest.fn().mockResolvedValue(true),
}))

jest.mock('../../../../src/services/whatsapp.service', () => ({
  __esModule: true,
  sendWhatsAppMessage: jest.fn().mockResolvedValue(true),
}))

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    notificationPreference: { findUnique: jest.fn() },
    notification: { create: jest.fn(), update: jest.fn() },
    staff: { findUnique: jest.fn() },
    staffVenue: { findMany: jest.fn() },
    rawMaterial: { findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
  },
}))

// --- SUT --------------------------------------------------------------------

import prisma from '../../../../src/utils/prismaClient'
import * as resendService from '../../../../src/services/resend.service'
import {
  getNotificationPreferences,
  sendLowStockAlertNotification,
  sendNotification,
} from '../../../../src/services/dashboard/notification.service'

const prismaMock = prisma as any
const resendMock = resendService as jest.Mocked<typeof resendService>

beforeEach(() => {
  jest.clearAllMocks()
  // Echo the supplied `data` back so `notification.type` and `notification.channels`
  // reflect what `sendNotification` decided to persist — that's what the EMAIL
  // branch (and the test assertions) read downstream.
  prismaMock.notification.create.mockImplementation(({ data }: any) =>
    Promise.resolve({
      id: 'notif-1',
      isRead: false,
      ...data,
      recipient: { id: data.recipientId, email: 'gibran@example.com', phone: null, firstName: 'G', lastName: 'C' },
    }),
  )
})

// ---------------------------------------------------------------------------
// getNotificationPreferences — bug F regression
// ---------------------------------------------------------------------------
describe('getNotificationPreferences', () => {
  it('returns null channels when no preference row exists so caller channels survive', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)

    const prefs = await getNotificationPreferences('staff-1', 'venue-1', NotificationType.KYC_APPROVED)

    // null (or empty) — not the legacy hard-coded [IN_APP] that suppressed EMAIL.
    expect(prefs.channels === null || (Array.isArray(prefs.channels) && prefs.channels.length === 0)).toBe(true)
    expect(prefs.enabled).toBe(true)
  })

  it('returns the explicit preference row when it exists', async () => {
    const stored = {
      staffId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_APPROVED,
      enabled: true,
      channels: [NotificationChannel.IN_APP],
      priority: NotificationPriority.NORMAL,
      quietStart: null,
      quietEnd: null,
    }
    prismaMock.notificationPreference.findUnique.mockResolvedValue(stored)

    const prefs = await getNotificationPreferences('staff-1', 'venue-1', NotificationType.KYC_APPROVED)

    expect(prefs.channels).toEqual([NotificationChannel.IN_APP])
  })
})

// ---------------------------------------------------------------------------
// sendNotification — bug F regression
// ---------------------------------------------------------------------------
describe('sendNotification channel resolution', () => {
  it('respects payload.channels when no preference row exists (was silently dropping EMAIL)', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)

    await sendNotification({
      recipientId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_APPROVED,
      title: '✅ Approved',
      message: 'KYC approved',
      channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
    })

    // The persisted Notification row must include EMAIL — that's the bug we fixed.
    const created = prismaMock.notification.create.mock.calls[0][0].data
    expect(created.channels).toEqual([NotificationChannel.IN_APP, NotificationChannel.EMAIL])
  })

  it('honors explicit user preference even when payload asks for more channels', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue({
      staffId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_APPROVED,
      enabled: true,
      channels: [NotificationChannel.IN_APP], // user opted out of email
      priority: NotificationPriority.NORMAL,
      quietStart: null,
      quietEnd: null,
    })

    await sendNotification({
      recipientId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_APPROVED,
      title: 'x',
      message: 'y',
      channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
    })

    const created = prismaMock.notification.create.mock.calls[0][0].data
    expect(created.channels).toEqual([NotificationChannel.IN_APP])
  })

  it('falls back to IN_APP when neither preference nor payload specifies channels', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)

    await sendNotification({
      recipientId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_APPROVED,
      title: 'x',
      message: 'y',
    })

    const created = prismaMock.notification.create.mock.calls[0][0].data
    expect(created.channels).toEqual([NotificationChannel.IN_APP])
  })
})

describe('el botón del correo', () => {
  it.each([
    ['/venues/x/home', 'https://panel.test/venues/x/home'],
    ['https://youtu.be/abc', 'https://youtu.be/abc'],
    ['exports/1', 'exports/1'],
    [undefined, undefined],
  ])('«%s» llega como «%s»: sin dominio no abre nada desde un correo (hz:7ec64f51:D1)', async (actionUrl, esperado) => {
    const antes = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://panel.test'
    try {
      prismaMock.notificationPreference.findUnique.mockResolvedValue(null)
      await sendNotification({
        recipientId: 'staff-1',
        venueId: 'venue-1',
        type: NotificationType.KYC_APPROVED,
        title: 't',
        message: 'm',
        actionUrl,
        actionLabel: 'Abrir',
        channels: [NotificationChannel.EMAIL],
      })
      expect(resendMock.sendNotificationEmail.mock.calls[0][4]).toBe(esperado)
      // La campana sigue recibiendo la relativa: el panel la resuelve sola.
      expect(prismaMock.notification.create.mock.calls[0][0].data.actionUrl).toBe(actionUrl)
    } finally {
      if (antes === undefined) delete process.env.FRONTEND_URL
      else process.env.FRONTEND_URL = antes
    }
  })

  it('la liga privada va sólo en el botón del correo: nunca se guarda en la campana (hz:7ec64f51:D4)', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)
    const liga = 'https://panel.test/documentos/eyJ2Ijoi#token=clave'
    await sendNotification({
      recipientId: 'staff-1',
      venueId: 'venue-1',
      type: NotificationType.KYC_REJECTED,
      title: 'Necesitamos otra vez un documento',
      message: 'La foto salió borrosa',
      actionUrl: '/venues/luna/settings/local/documents',
      emailActionUrl: liga,
      channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
    })
    expect(resendMock.sendNotificationEmail.mock.calls[0][4]).toBe(liga)
    expect(JSON.stringify([prismaMock.notification.create.mock.calls, prismaMock.notification.update.mock.calls])).not.toContain('token=')
  })
})

describe('sendLowStockAlertNotification — a dónde lleva (hz:dffff673:D2)', () => {
  it('la campana conserva la «/» (las apps del POS sólo la entienden así) y el correo abre la sucursal', async () => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)
    prismaMock.rawMaterial.findUnique.mockResolvedValue({ id: 'rm-1', name: 'Leche', sku: 'L1', category: 'DAIRY' })
    prismaMock.staffVenue.findMany.mockResolvedValue([{ staffId: 'staff-1' }])
    prismaMock.venue.findUnique.mockResolvedValue({ slug: 'luna' })

    await sendLowStockAlertNotification('venue-1', 'rm-1', AlertType.LOW_STOCK, 2, 'L', 5)

    expect(prismaMock.notification.create.mock.calls[0][0].data).toMatchObject({
      actionUrl: '/inventory/raw-materials?highlight=rm-1',
      actionLabel: 'Gestionar inventario',
    })
    expect(resendMock.sendNotificationEmail.mock.calls[0][4]).toMatch(
      /^https?:\/\/[^/]+\/venues\/luna\/inventory\/raw-materials\?highlight=rm-1$/,
    )
  })

  it.each([
    [AlertType.LOW_STOCK, 'UNIT', '📉 Queda poco: Leche', 'Tienes 2 unidades de Leche (L1). Su punto de reorden es 5 unidades.'],
    [AlertType.LOW_STOCK, 'LITER', '📉 Queda poco: Leche', 'Tienes 2 L de Leche (L1). Su punto de reorden es 5 L.'],
    [AlertType.OUT_OF_STOCK, 'UNIT', '⚠️ Se acabó: Leche', 'Ya no queda Leche (L1) en tu inventario.'],
  ])('hz:15ec4b14:D19 · %s en %s llega en español, con su unidad dicha', async (tipo, unidad, title, message) => {
    prismaMock.notificationPreference.findUnique.mockResolvedValue(null)
    prismaMock.rawMaterial.findUnique.mockResolvedValue({ id: 'rm-1', name: 'Leche', sku: 'L1', category: 'DAIRY' })
    prismaMock.staffVenue.findMany.mockResolvedValue([{ staffId: 'staff-1' }])
    prismaMock.venue.findUnique.mockResolvedValue({ slug: 'luna' })

    await sendLowStockAlertNotification('venue-1', 'rm-1', tipo, 2, unidad, 5)

    expect(prismaMock.notification.create.mock.calls[0][0].data).toMatchObject({ title, message })
  })
})
