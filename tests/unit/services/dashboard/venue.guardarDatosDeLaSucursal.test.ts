import { getDatosDeLaSucursal, updateVenue } from '../../../../src/services/dashboard/venue.dashboard.service'

// Mock Stripe service to prevent initialization errors
jest.mock('../../../../src/services/stripe.service', () => ({
  __esModule: true,
  getOrCreateStripeCustomer: jest.fn(),
  createTrialSubscriptions: jest.fn(),
  cancelStripeSubscription: jest.fn(),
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
import { apagarVentasSoloSinEstrenar } from '../../../../src/services/venueSalesGuard'
import { deleteFileFromStorage } from '../../../../src/services/storage.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

/**
 * hz:a3cf9914:D31 (Codex r1 #2, #4 y #6): lo que el servicio de guardar la sucursal hace distinto ahora que un GERENTE con «Editar datos
 * de la sucursal» guarda nombre, logo y portada (el middleware ya decidió el permiso de lo que cambia).
 */
describe('updateVenue · datos de la sucursal (D31)', () => {
  const orgId = 'org-123'
  const venueId = 'venue-456'
  const findFirst = prisma.venue.findFirst as jest.Mock
  const findUnique = prisma.venue.findUnique as jest.Mock
  const update = prisma.venue.update as jest.Mock
  const enMarca = (archivo: string) =>
    `https://firebasestorage.googleapis.com/v0/b/x/o/${encodeURIComponent(`dev/venues/mi-negocio/${archivo}`)}?alt=media`
  const base = { id: venueId, organizationId: orgId, slug: 'mi-negocio', name: 'Almacén', timezone: 'America/Mexico_City' }

  beforeEach(() => {
    jest.clearAllMocks()
    findUnique.mockResolvedValue(undefined)
  })

  it('🔴 guardar el nombre de un almacén NO escribe giro ni ventas ni entra al apagado (Codex r1 #2)', async () => {
    findFirst.mockResolvedValue({ ...base, operationalRole: 'CEDIS', type: 'OTHER', salesEnabled: false })
    update.mockResolvedValue({ ...base, name: 'Almacén Norte' })
    await updateVenue(orgId, venueId, { name: 'Almacén Norte' })
    const data = update.mock.calls[0][0].data
    expect(data).toEqual({ name: 'Almacén Norte' })
    expect(apagarVentasSoloSinEstrenar).not.toHaveBeenCalled()
  })

  it('volverla almacén sigue fijando giro «Otro» y ventas apagadas (regresión de D5)', async () => {
    findFirst.mockResolvedValue({ ...base, operationalRole: 'STORE' })
    update.mockResolvedValue({ ...base })
    await updateVenue(orgId, venueId, { operationalRole: 'CEDIS' })
    expect(update.mock.calls[0][0].data).toEqual(expect.objectContaining({ operationalRole: 'CEDIS', type: 'OTHER', salesEnabled: false }))
  })

  it('🔴 un null en el logo o la portada los QUITA (antes se descartaba y el archivo se borraba) (Codex r1 #4)', async () => {
    findFirst.mockResolvedValue({ ...base, logo: enMarca('logos/viejo.png'), heroImageUrl: enMarca('hero/p.png') })
    update.mockResolvedValue({ ...base, logo: null, heroImageUrl: null })
    await updateVenue(orgId, venueId, { logo: null, heroImageUrl: null, phone: null })
    expect(update.mock.calls[0][0].data).toEqual({ logo: null, heroImageUrl: null }) // el teléfono en null sigue sin tocarse
    expect(deleteFileFromStorage).toHaveBeenCalledWith(enMarca('logos/viejo.png'))
  })

  it('🔴 al cambiar el logo sólo se borra el viejo si es de las carpetas de la marca, no un documento de la sucursal (Codex r1 #4)', async () => {
    findFirst.mockResolvedValue({ ...base, logo: enMarca('kyc/INE.pdf') })
    update.mockResolvedValue({ ...base, logo: enMarca('logos/nuevo.png') })
    await updateVenue(orgId, venueId, { logo: enMarca('logos/nuevo.png') })
    expect(deleteFileFromStorage).not.toHaveBeenCalled()
  })

  it('el logo viejo que se borra es el de la fila releída con la sucursal tomada, no el de la lectura previa', async () => {
    findFirst.mockResolvedValue({ ...base, logo: enMarca('logos/a.png') })
    findUnique.mockResolvedValue({ ...base, logo: enMarca('logos/b.png') }) // otro guardado lo cambió en medio
    update.mockResolvedValue({ ...base, logo: enMarca('logos/c.png') })
    await updateVenue(orgId, venueId, { logo: enMarca('logos/c.png') })
    expect(deleteFileFromStorage).toHaveBeenCalledTimes(1)
    expect(deleteFileFromStorage).toHaveBeenCalledWith(enMarca('logos/b.png'))
  })

  it('🔴 no se borra un logo viejo que la portada todavía usa (la misma liga pegada en las dos) (Codex r2 #8)', async () => {
    const compartida = enMarca('logos/compartida.png')
    findFirst.mockResolvedValue({ ...base, logo: compartida, heroImageUrl: compartida })
    update.mockResolvedValue({ ...base, logo: enMarca('logos/nuevo.png'), heroImageUrl: compartida })
    await updateVenue(orgId, venueId, { logo: enMarca('logos/nuevo.png') })
    expect(deleteFileFromStorage).not.toHaveBeenCalled()
  })

  it('🔴 un guardado que al final no cambió nada (otro igual llegó antes) no anota VENUE_UPDATED (Codex r2 #9)', async () => {
    findFirst.mockResolvedValue({ ...base, name: 'Viejo' })
    findUnique.mockResolvedValue({ ...base, name: 'Nuevo' }) // la fila releída ya trae el nombre: otro guardado igual ganó
    update.mockResolvedValue({ ...base, name: 'Nuevo' })
    await updateVenue(orgId, venueId, { name: 'Nuevo' })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 el mismo archivo con otra liga (otro token) también cuenta como «en uso» (Codex r3 #6)', async () => {
    const mismaConOtroToken = `${enMarca('logos/compartida.png')}&token=otro`
    findFirst.mockResolvedValue({ ...base, logo: enMarca('logos/compartida.png'), heroImageUrl: mismaConOtroToken })
    update.mockResolvedValue({ ...base, logo: enMarca('logos/nuevo.png'), heroImageUrl: mismaConOtroToken })
    await updateVenue(orgId, venueId, { logo: enMarca('logos/nuevo.png') })
    expect(deleteFileFromStorage).not.toHaveBeenCalled()
  })

  it('🔴 si con la fila tomada ya no queda nada que cambiar (otro guardado igual llegó antes), no hay UPDATE (Codex r3 #5)', async () => {
    findFirst.mockResolvedValue({ ...base, name: 'Viejo' })
    findUnique.mockResolvedValue({ ...base, name: 'Nuevo', features: [] })
    await updateVenue(orgId, venueId, { name: 'Nuevo' })
    expect(update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 sin nada que cambiar no se escribe ni se anota VENUE_UPDATED (Codex r1 #6)', async () => {
    findFirst.mockResolvedValue({ ...base })
    findUnique.mockResolvedValue({ ...base, features: [] })
    const venue = await updateVenue(orgId, venueId, {})
    expect(update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(venue).toEqual(expect.objectContaining({ id: venueId }))
  })
})

// Codex r8 #5: la ficha corta (quien entra sólo con «Editar datos de la sucursal») pide a la base sólo sus campos; no carga menús,
// mesas, personal, terminales ni ajustes para luego recortarlos.
describe('getDatosDeLaSucursal · la ficha corta (D31)', () => {
  it('🔴 pide sólo los campos de la ficha corta, de su organización', async () => {
    const findFirst = prisma.venue.findFirst as jest.Mock
    findFirst.mockReset().mockResolvedValue({ id: 'v1', name: 'Centro' })
    await getDatosDeLaSucursal('org-1', 'v1')
    const consulta = findFirst.mock.calls[0][0]
    expect(consulta.where).toEqual({ id: 'v1', organizationId: 'org-1' })
    expect(consulta.include).toBeUndefined()
    expect(Object.keys(consulta.select).sort()).toEqual(
      [
        'address',
        'city',
        'country',
        'currency',
        'email',
        'heroImageUrl',
        'id',
        'latitude',
        'logo',
        'logoFull',
        'longitude',
        'name',
        'operationalRole',
        'phone',
        'primaryColor',
        'salesEnabled',
        'secondaryColor',
        'slug',
        'state',
        'timezone',
        'type',
        'website',
        'zipCode',
      ].sort(),
    )
  })

  it('sin sucursal en su organización: 404, como la ficha completa', async () => {
    ;(prisma.venue.findFirst as jest.Mock).mockReset().mockResolvedValue(null)
    await expect(getDatosDeLaSucursal('org-1', 'otra')).rejects.toMatchObject({ statusCode: 404 })
  })
})
