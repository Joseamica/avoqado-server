import { setVenueDefaultPaymentMethod, updateVenue } from '../../../../src/services/dashboard/venue.dashboard.service'
import { NotFoundError } from '../../../../src/errors/AppError'

// Mock Stripe service to prevent initialization errors
jest.mock('../../../../src/services/stripe.service', () => ({
  __esModule: true,
  getOrCreateStripeCustomer: jest.fn(),
  createTrialSubscriptions: jest.fn(),
  cancelStripeSubscription: jest.fn(),
  setDefaultPaymentMethod: jest.fn(),
  cobrarConLaPredeterminada: jest.fn(),
}))

// Mock activity log service (fire-and-forget, no need to assert)
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

// Mock Prisma Client
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    venueFeature: { findMany: jest.fn() },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(jest.requireMock('../../../../src/utils/prismaClient').default)),
  },
}))

// La sucursal sin estrenar (rumbo A) se prueba contra Postgres en `apagarSoloSucursalSinEstrenar.integration.test.ts`; aquí, que se use.
jest.mock('../../../../src/services/venueSalesGuard', () => ({
  ...jest.requireActual('../../../../src/services/venueSalesGuard'),
  exigirSucursalSinEstrenar: jest.fn().mockResolvedValue(undefined),
  apagarVentasSoloSinEstrenar: jest.fn((_venueId: string, escribir: (tx: unknown, antes: unknown) => Promise<unknown>) =>
    escribir(jest.requireMock('../../../../src/utils/prismaClient').default, { salesEnabled: true, operationalRole: 'STORE' }),
  ),
}))

// Codex r13 #5: el logo viejo se borra de Firebase sólo después de confirmar el guardado.
jest.mock('../../../../src/services/storage.service', () => ({
  ...jest.requireActual('../../../../src/services/storage.service'),
  deleteFileFromStorage: jest.fn().mockResolvedValue(undefined),
}))

import prisma from '../../../../src/utils/prismaClient'
import { apagarVentasSoloSinEstrenar, exigirSucursalSinEstrenar, VENUE_ALREADY_SOLD } from '../../../../src/services/venueSalesGuard'
import { deleteFileFromStorage } from '../../../../src/services/storage.service'
import { ConflictError } from '../../../../src/errors/AppError'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { cobrarConLaPredeterminada } from '../../../../src/services/stripe.service'

describe('Venue Dashboard Service', () => {
  const mockPrismaVenueFindFirst = prisma.venue.findFirst as jest.Mock
  const mockPrismaVenueUpdate = prisma.venue.update as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
  })

  // B4 P6: ante un cargo reclamado, quién cambió la tarjeta, cuándo y qué se cobra con ella desde entonces. También con el plan de hoy.
  describe('setVenueDefaultPaymentMethod («Predeterminado»)', () => {
    const cobrar = cobrarConLaPredeterminada as jest.Mock
    const elegir = () => setVenueDefaultPaymentMethod('org-123', 'venue-456', 'pm_1', { staffId: 'duena' })

    beforeEach(() => {
      mockPrismaVenueFindFirst.mockResolvedValue({ id: 'venue-456', stripeCustomerId: 'cus_1', conContratosNuevos: false })
      ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValue(
        ['sub_viva', 'sub_terminada'].map(stripeSubscriptionId => ({ stripeSubscriptionId })),
      )
      cobrar.mockReset().mockImplementation(async (id: string) => id === 'sub_viva')
    })

    it('🔴 deja su renglón, ya guardada: quién, qué tarjeta y sólo las suscripciones que pasaron a cobrarse con ella', async () => {
      await elegir()

      expect(logAction).toHaveBeenCalledTimes(1)
      expect(logAction).toHaveBeenCalledWith({
        staffId: 'duena',
        venueId: 'venue-456',
        action: 'TARJETA_PREDETERMINADA_CAMBIADA',
        entity: 'Venue',
        entityId: 'venue-456',
        data: { stripePaymentMethodId: 'pm_1', stripeSubscriptionIds: ['sub_viva'] },
      })
      expect(mockPrismaVenueUpdate.mock.invocationCallOrder[0]).toBeLessThan((logAction as jest.Mock).mock.invocationCallOrder[0])
    })

    it('si Stripe no la cambió, no deja renglón', async () => {
      cobrar.mockRejectedValue(new Error('Stripe 503'))
      await expect(elegir()).rejects.toThrow('Stripe 503')
      expect(logAction).not.toHaveBeenCalled()
    })
  })

  describe('updateVenue', () => {
    const orgId = 'org-123'
    const venueId = 'venue-456'

    const mockExistingVenue = {
      id: venueId,
      organizationId: orgId,
      name: 'Original Venue',
      timezone: 'America/Mexico_City',
      address: 'Original Address',
      city: 'Original City',
      phone: 'Original Phone',
    }

    it('hz:ddfcd1d0:D5 (Codex r10 #4): «Ventas habilitadas» y el papel de la sucursal sí se guardan al editar', async () => {
      // hz:a3cf9914:D31 (Codex r3 #5): lo que llega igual a la fila tomada ya no se escribe; aquí el papel sí cambia (HYBRID → STORE).
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, operationalRole: 'HYBRID' })
      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, salesEnabled: false })

      await updateVenue(orgId, venueId, { salesEnabled: false, operationalRole: 'STORE' })
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ salesEnabled: false, operationalRole: 'STORE' }) }),
      )

      mockPrismaVenueUpdate.mockClear()
      await updateVenue(orgId, venueId, { operationalRole: 'CEDIS', salesEnabled: true })
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ salesEnabled: false, operationalRole: 'CEDIS', type: 'OTHER' }) }),
      )
      // Los dos apagan: pasan por la revisión de sucursal sin estrenar, dentro de la transacción (ya no hay aviso rápido afuera).
      expect(apagarVentasSoloSinEstrenar).toHaveBeenCalledTimes(2)
      expect(exigirSucursalSinEstrenar).not.toHaveBeenCalled()
    })

    it('hz:ddfcd1d0:D5 (rumbo A y r13 #4): prender no pide sucursal sin estrenar y otro campo ni toma la fila de la sucursal', async () => {
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, operationalRole: 'STORE', salesEnabled: false })
      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, salesEnabled: true })
      await updateVenue(orgId, venueId, { salesEnabled: true })
      expect(apagarVentasSoloSinEstrenar).toHaveBeenCalledTimes(1) // relee el papel con la fila tomada (r13 #4)
      await updateVenue(orgId, venueId, { name: 'Otro' })
      expect(apagarVentasSoloSinEstrenar).toHaveBeenCalledTimes(1)
      expect(exigirSucursalSinEstrenar).not.toHaveBeenCalled()
      expect(mockPrismaVenueUpdate).toHaveBeenCalledTimes(2)
    })

    it('hz:ddfcd1d0:D5 (Codex r13 #5): un 409 al apagar no borra el logo viejo; un guardado confirmado sí', async () => {
      const logoViejo = 'https://firebasestorage.googleapis.com/v0/b/x/o/dev%2Fvenues%2Fmi-negocio%2Flogos%2Fviejo.png'
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, slug: 'mi-negocio', logo: logoViejo, operationalRole: 'STORE' })
      ;(apagarVentasSoloSinEstrenar as jest.Mock).mockRejectedValueOnce(new ConflictError('ya ha vendido', VENUE_ALREADY_SOLD))
      await expect(updateVenue(orgId, venueId, { logo: 'https://otro/nuevo.png', salesEnabled: false })).rejects.toMatchObject({
        statusCode: 409,
      })
      expect(deleteFileFromStorage).not.toHaveBeenCalled()

      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, logo: 'https://otro/nuevo.png' })
      await updateVenue(orgId, venueId, { logo: 'https://otro/nuevo.png' })
      expect(deleteFileFromStorage).toHaveBeenCalledWith(logoViejo)
    })

    it('hz:ddfcd1d0:D5: un valor que no es sí/no en «Ventas habilitadas» o un papel desconocido se rechazan (400) sin escribir', async () => {
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, operationalRole: 'STORE' })
      mockPrismaVenueUpdate.mockClear()
      await expect(updateVenue(orgId, venueId, { salesEnabled: 'false' })).rejects.toMatchObject({ statusCode: 400 })
      await expect(updateVenue(orgId, venueId, { operationalRole: 'BODEGA' })).rejects.toMatchObject({ statusCode: 400 })
      expect(mockPrismaVenueUpdate).not.toHaveBeenCalled()
    })

    it('should update timezone field correctly (bug fix)', async () => {
      // Arrange
      const newTimezone = 'America/Los_Angeles'
      const updateData = { timezone: newTimezone }

      mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        timezone: newTimezone,
      })

      // Act
      const result = await updateVenue(orgId, venueId, updateData)

      // Assert
      expect(result.timezone).toBe(newTimezone)
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith({
        where: { id: venueId },
        data: expect.objectContaining({
          timezone: newTimezone,
        }),
        include: {
          features: true,
        },
      })
    })

    it('should update name field correctly (regression)', async () => {
      // Arrange
      const newName = 'Updated Venue Name'
      const updateData = { name: newName }

      mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        name: newName,
      })

      // Act
      const result = await updateVenue(orgId, venueId, updateData)

      // Assert
      expect(result.name).toBe(newName)
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith({
        where: { id: venueId },
        data: expect.objectContaining({
          name: newName,
        }),
        include: {
          features: true,
        },
      })
    })

    it('should update address field correctly (regression)', async () => {
      // Arrange
      const newAddress = '123 New Street'
      const updateData = { address: newAddress }

      mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        address: newAddress,
      })

      // Act
      const result = await updateVenue(orgId, venueId, updateData)

      // Assert
      expect(result.address).toBe(newAddress)
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith({
        where: { id: venueId },
        data: expect.objectContaining({
          address: newAddress,
        }),
        include: {
          features: true,
        },
      })
    })

    it('should update multiple fields together (regression)', async () => {
      // Arrange
      const updateData = {
        phone: '+52 123 456 7890',
        email: 'test@venue.com',
        website: 'https://testvenue.com',
      }

      mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        ...updateData,
      })

      // Act
      const result = await updateVenue(orgId, venueId, updateData)

      // Assert
      expect(result.phone).toBe(updateData.phone)
      expect(result.email).toBe(updateData.email)
      expect(result.website).toBe(updateData.website)
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith({
        where: { id: venueId },
        data: expect.objectContaining({
          phone: updateData.phone,
          email: updateData.email,
          website: updateData.website,
        }),
        include: {
          features: true,
        },
      })
    })

    it('should throw NotFoundError if venue does not exist', async () => {
      // Arrange
      mockPrismaVenueFindFirst.mockResolvedValue(null)

      // Act & Assert
      await expect(updateVenue(orgId, venueId, { name: 'Test' })).rejects.toThrow(NotFoundError)
      await expect(updateVenue(orgId, venueId, { name: 'Test' })).rejects.toThrow(`Venue with ID ${venueId} not found in organization`)
    })

    it('should throw NotFoundError if venue belongs to different organization', async () => {
      // Arrange
      const differentOrgId = 'different-org-789'
      mockPrismaVenueFindFirst.mockResolvedValue(null)

      // Act & Assert
      await expect(updateVenue(differentOrgId, venueId, { name: 'Test' })).rejects.toThrow(NotFoundError)
    })

    it('should remove null/undefined values before updating', async () => {
      // Arrange
      const updateData = {
        name: 'New Name',
        address: null,
        city: undefined,
        phone: '+52 123',
      }

      mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        name: updateData.name,
        phone: updateData.phone,
      })

      // Act
      await updateVenue(orgId, venueId, updateData)

      // Assert
      expect(mockPrismaVenueUpdate).toHaveBeenCalledWith({
        where: { id: venueId },
        data: expect.not.objectContaining({
          address: null,
          city: undefined,
        }),
        include: {
          features: true,
        },
      })

      // Verify only non-null values are in the update
      const updateCall = mockPrismaVenueUpdate.mock.calls[0][0]
      expect(updateCall.data).toHaveProperty('name')
      expect(updateCall.data).toHaveProperty('phone')
      expect(updateCall.data).not.toHaveProperty('address')
      expect(updateCall.data).not.toHaveProperty('city')
    })

    // hz:e9a05344:D2 — una zona que no es IANA («GMT-7») hace que el SERVIDOR y el POS corten el día distinto.
    describe('zona horaria', () => {
      it.each(['GMT-7', 'GMT+0', 'Foo/Bar'])('rechaza la zona nueva «%s» y no guarda nada', async zona => {
        mockPrismaVenueFindFirst.mockResolvedValue(mockExistingVenue)

        await expect(updateVenue(orgId, venueId, { name: 'Otro', timezone: zona })).rejects.toThrow('Zona horaria inválida')
        expect(mockPrismaVenueUpdate).not.toHaveBeenCalled()
      })

      it('una sucursal vieja con «GMT-6» guarda sus otros datos aunque la pantalla reenvíe esa misma zona', async () => {
        mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, timezone: 'GMT-6' })
        mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, timezone: 'GMT-6', name: 'Otro' })

        await updateVenue(orgId, venueId, { name: 'Otro', timezone: 'GMT-6' })

        expect(mockPrismaVenueUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ name: 'Otro' }) }))
      })

      it('una sucursal vieja con «GMT-6» puede pasar a una zona IANA', async () => {
        mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, timezone: 'GMT-6' })
        mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, timezone: 'America/Mexico_City' })

        await updateVenue(orgId, venueId, { timezone: 'America/Mexico_City' })

        expect(mockPrismaVenueUpdate).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ timezone: 'America/Mexico_City' }) }),
        )
      })
    })

    it('la bitácora toma el «antes» de la fila releída con la sucursal tomada, no de la lectura previa (dos guardados casi a la vez)', async () => {
      // Lectura previa: prendidas y otro nombre. Con la fila tomada, otro guardado ya las apagó y ya puso el nombre: no se atribuye nada.
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, operationalRole: 'STORE', salesEnabled: true })
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
        ...mockExistingVenue,
        name: 'Almacén',
        operationalRole: 'STORE',
        salesEnabled: false,
      })
      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, name: 'Almacén', operationalRole: 'STORE', salesEnabled: false })

      await updateVenue(orgId, venueId, { salesEnabled: false, name: 'Almacén' }, { staffId: 'staff-b' })

      // hz:a3cf9914:D31 (Codex r2 #9): sin nada que atribuirle, el guardado tampoco se anota (antes: un VENUE_UPDATED con `changes: {}`).
      expect(logAction).not.toHaveBeenCalled()
    })

    it('un guardado sin ventas también toma la fila antes de leer el «antes» (el mismo candado que un UPDATE)', async () => {
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue })
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ ...mockExistingVenue, name: 'Ya cambiado' })
      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, name: 'Nuevo' })

      await updateVenue(orgId, venueId, { name: 'Nuevo' }, { staffId: 'staff-9' })

      // Codex r4 #2: espera la fila hasta 15 s, no los 5 s de Prisma (antes el UPDATE suelto esperaba sin límite propio)
      expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ timeout: 15_000 })
      expect(String((prisma.$queryRaw as jest.Mock).mock.calls[0][0].join('?'))).toContain('FOR NO KEY UPDATE')
      expect((logAction as jest.Mock).mock.calls[0][0].data).toEqual({ changes: { name: { antes: 'Ya cambiado', despues: 'Nuevo' } } })
      // Codex r3 #3 y r4: sin organización propia, como en develop (el registro corporativo lo encuentra por la sucursal)
      expect((logAction as jest.Mock).mock.calls[0][0]).not.toHaveProperty('organizationId')
    })

    it('la liga de una imagen no se copia a la bitácora (trae el token de descarga)', async () => {
      mockPrismaVenueFindFirst.mockResolvedValue({ ...mockExistingVenue, logo: 'https://x/viejo.png?token=AAA' })
      mockPrismaVenueUpdate.mockResolvedValue({ ...mockExistingVenue, logo: 'https://x/nuevo.png?token=BBB' })

      await updateVenue(orgId, venueId, { logo: 'https://x/nuevo.png?token=BBB' }, { staffId: 'staff-9' })

      expect((logAction as jest.Mock).mock.calls[0][0].data).toEqual({ changes: { logo: { cambio: true } } })
    })

    // hz:f32fb920:D6 — la bitácora dice quién guardó y qué cambió (antes → después), sin valores de secretos.
    it('la bitácora guarda al autor y sólo lo que cambió, sin el valor de los secretos', async () => {
      mockPrismaVenueFindFirst.mockResolvedValue({
        ...mockExistingVenue,
        stripeAccountId: 'cuenta-vieja',
        operationalRole: 'STORE',
        salesEnabled: true,
      })
      mockPrismaVenueUpdate.mockResolvedValue({
        ...mockExistingVenue,
        name: 'Almacén Centro',
        stripeAccountId: 'cuenta-nueva',
        operationalRole: 'CEDIS',
        salesEnabled: false,
        type: 'OTHER',
      })

      await updateVenue(
        orgId,
        venueId,
        { name: 'Almacén Centro', city: 'Original City', stripeAccountId: 'cuenta-nueva', operationalRole: 'CEDIS' },
        { staffId: 'staff-9' },
      )

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          staffId: 'staff-9',
          action: 'VENUE_UPDATED',
          data: {
            changes: {
              name: { antes: 'Original Venue', despues: 'Almacén Centro' },
              operationalRole: { antes: 'STORE', despues: 'CEDIS' },
              salesEnabled: { antes: true, despues: false },
              type: { antes: null, despues: 'OTHER' },
              stripeAccountId: { cambio: true },
            },
          },
        }),
      )
      expect(JSON.stringify((logAction as jest.Mock).mock.calls[0][0])).not.toMatch(/vieja|nueva/)
    })
  })
})
