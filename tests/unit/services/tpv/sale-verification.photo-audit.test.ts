/**
 * hz:0b19f986:D7 — la bitácora registra cuando la terminal cambia una foto de una venta que el back-office ya revisó.
 *
 * Los números que la terminal corrige ya dejaban `SALE_VERIFICATION_NUMBER_SET`; las fotos no dejaban nada, así que una
 * venta que el promotor corrigió (o que una TPV anterior a la 2.16 regresó de «Aprobada» a «Pendiente») no explicaba
 * por qué volvió a revisión (Asana 1221144856577454). La primera foto de una venta nunca revisada sigue sin registro:
 * es lo normal de cada venta, no un cambio.
 */

import { createOrUpdateProofOfSale } from '@/services/tpv/sale-verification.service'
import prisma from '@/utils/prismaClient'
import { moduleService } from '@/services/modules/module.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payment: { findFirst: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    saleVerification: { findFirst: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/services/modules/module.service', () => ({
  __esModule: true,
  moduleService: { isModuleEnabled: jest.fn() },
  MODULE_CODES: { SERIALIZED_INVENTORY: 'SERIALIZED_INVENTORY' },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

const mockedPaymentFindFirst = prisma.payment.findFirst as jest.Mock
const mockedStaffVenueFindFirst = prisma.staffVenue.findFirst as jest.Mock
const mockedSvUpdate = prisma.saleVerification.update as jest.Mock
const mockedTransaction = prisma.$transaction as jest.Mock
const mockedIsModuleEnabled = moduleService.isModuleEnabled as jest.Mock
const mockedActivityLogCreate = jest.fn()

const ORG_ID = 'org-1'
const VENUE_ID = 'venue-1'
const PAYMENT_ID = 'pay-1'
const STAFF_ID = 'staff-1'
const OLD_PHOTO = 'https://x/vinculacion-vieja.jpg'
const NEW_PHOTO = 'https://x/vinculacion-nueva.jpg'

beforeEach(() => {
  jest.clearAllMocks()
  mockedStaffVenueFindFirst.mockResolvedValue({ id: 'sv-row', staffId: STAFF_ID, venueId: VENUE_ID })
  mockedIsModuleEnabled.mockResolvedValue(true) // inventario serializado → revisión del back-office
  mockedActivityLogCreate.mockResolvedValue({ id: 'log-1' })
})

function existingSale(overrides: Record<string, unknown>) {
  return {
    id: 'ver-1',
    paymentId: PAYMENT_ID,
    venueId: VENUE_ID,
    staffId: STAFF_ID,
    photos: [OLD_PHOTO],
    isPortabilidad: false,
    linkingNumber: null,
    linkingNumberSource: null,
    portedNumber: null,
    portedNumberSource: null,
    appliedCaptureSeqs: {},
    ...overrides,
  }
}

function install(existing: Record<string, unknown>, updatedStatus: string) {
  mockedPaymentFindFirst.mockResolvedValue({ id: PAYMENT_ID, venueId: VENUE_ID, saleVerification: existing })
  const queryRaw = jest
    .fn()
    .mockResolvedValueOnce([{ id: PAYMENT_ID, venueId: VENUE_ID }])
    .mockResolvedValueOnce([existing])
  mockedTransaction.mockImplementation(async callback =>
    callback({
      $queryRaw: queryRaw,
      saleVerification: { update: mockedSvUpdate },
      activityLog: { create: mockedActivityLogCreate },
    }),
  )
  mockedSvUpdate.mockResolvedValue({
    ...existing,
    photos: [NEW_PHOTO],
    status: updatedStatus,
    scannedProducts: [],
    inventoryDeducted: false,
    deviceId: null,
    notes: null,
    rejectionReasons: [],
    reviewNotes: null,
    reviewedById: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

const uploadVinculacion = (opts: Record<string, unknown> = {}) =>
  createOrUpdateProofOfSale(VENUE_ID, PAYMENT_ID, [NEW_PHOTO], STAFF_ID, 'ver-1', undefined, 'Vinculacion', { orgId: ORG_ID, ...opts })

it('registra la foto que el promotor cambia en una venta regresada a «Revisar» (FAILED → PENDING)', async () => {
  install(existingSale({ status: 'FAILED', reviewedAt: new Date() }), 'PENDING')

  await uploadVinculacion()

  expect(mockedSvUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }))
  expect(mockedActivityLogCreate).toHaveBeenCalledTimes(1)
  expect(mockedActivityLogCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      staffId: STAFF_ID,
      venueId: VENUE_ID,
      organizationId: ORG_ID,
      action: 'SALE_VERIFICATION_PHOTO_SET',
      entity: 'SaleVerification',
      entityId: 'ver-1',
      data: expect.objectContaining({
        slot: 'VINCULACION',
        before: OLD_PHOTO,
        after: NEW_PHOTO,
        previousStatus: 'FAILED',
        newStatus: 'PENDING',
        source: 'TPV',
      }),
    }),
  })
})

it('registra cuando una TPV sin captura regresa una venta APROBADA a revisión (COMPLETED → PENDING, como hoy)', async () => {
  install(existingSale({ status: 'COMPLETED', reviewedAt: new Date() }), 'PENDING')

  await uploadVinculacion()

  // El estado se comporta igual que antes: la venta vuelve a revisión (la TPV vieja ya cambió el archivo; esto lo avisa).
  expect(mockedSvUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }))
  expect(mockedActivityLogCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: 'SALE_VERIFICATION_PHOTO_SET',
      data: expect.objectContaining({ previousStatus: 'COMPLETED', newStatus: 'PENDING', before: OLD_PHOTO, after: NEW_PHOTO }),
    }),
  })
})

it('guarda los datos de la captura cuando la foto viene de la terminal nueva', async () => {
  install(existingSale({ status: 'FAILED', reviewedAt: new Date() }), 'PENDING')
  const capturedAt = new Date('2026-12-03T18:00:00.000Z')

  await uploadVinculacion({ capture: { seq: 7, deviceId: 'AVQD-1', idempotencyKey: 'idem-1', capturedAt } })

  expect(mockedActivityLogCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      data: expect.objectContaining({
        captureSeq: 7,
        captureDeviceId: 'AVQD-1',
        idempotencyKey: 'idem-1',
        capturedAt: capturedAt.toISOString(),
      }),
    }),
  })
})

it('no registra la primera foto de una venta que nadie ha revisado (lo normal de cada venta)', async () => {
  install(existingSale({ status: 'PENDING', reviewedAt: null, photos: [] }), 'PENDING')

  await uploadVinculacion()

  expect(mockedSvUpdate).toHaveBeenCalled()
  expect(mockedActivityLogCreate).not.toHaveBeenCalled()
})

it('no registra nada si la foto no se aplicó (venta rechazada: sigue el candado de siempre)', async () => {
  install(existingSale({ status: 'REJECTED', reviewedAt: new Date() }), 'REJECTED')

  await expect(uploadVinculacion()).rejects.toMatchObject({ code: 'SALE_REJECTED' })

  expect(mockedSvUpdate).not.toHaveBeenCalled()
  expect(mockedActivityLogCreate).not.toHaveBeenCalled()
})
