/**
 * hz:0817eb11:D3 — subir, enviar y reenviar el KYC no se fían del rol que dice el token (vive 24 h):
 * «superadmin» se lee de la base (`esSuperadminDeLaSesion`) y la ficha de dueño o administrador sólo vale si la persona sigue activa.
 * Los tres caminos de `venueKyc.service` (la ruta sólo trae `authenticateTokenMiddleware`, que no mira la base).
 */
jest.mock('@/services/storage.service', () => ({
  uploadFileToStorage: jest.fn().mockResolvedValue('https://storage.test/doc.pdf'),
  buildStoragePath: jest.fn((path: string) => `dev/${path}`),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendKycDocumentUploadedNotification: jest.fn().mockResolvedValue(true) }))

import { resubmitKycDocuments, submitKycForReview, uploadSingleKycDocument } from '@/services/dashboard/venueKyc.service'
import prisma from '@/utils/prismaClient'

const db = prisma as unknown as {
  venue: { findUnique: jest.Mock; update: jest.Mock }
  staffVenue: { findFirst: jest.Mock }
  staffOrganization: { findFirst: jest.Mock }
}

const archivo = { buffer: Buffer.from('%PDF-1.4'), originalname: 'ine.pdf', mimetype: 'application/pdf' }

// Con VERIFIED, pasar la puerta termina en el 400 del estado (enviar y reenviar) o en el éxito (subir): nunca en el 403.
const subir = (rol?: string) => uploadSingleKycDocument('venue-1', 'persona', 'ineUrl', archivo, rol)
const enviar = (rol?: string) => submitKycForReview('venue-1', 'persona', rol)
const reenviar = () => resubmitKycDocuments('venue-1', 'persona', {})

const fichaPedida = () => db.venue.findUnique.mock.calls[0]![0].include.staff

// Cómo termina una operación: 200 si sale bien; si no, su código y su mensaje (para distinguir el 400 del estado de un 500).
const desenlace = (hacer: () => Promise<unknown>) =>
  hacer().then(
    () => ({ codigo: 200, mensaje: '' }),
    (e: { statusCode?: number; message?: string }) => ({ codigo: e.statusCode, mensaje: e.message ?? '' }),
  )

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue({
    id: 'venue-1',
    organizationId: 'org-1',
    name: 'Un negocio',
    slug: 'un-negocio',
    kycStatus: 'VERIFIED',
    kycRejectedDocuments: [],
    staff: [],
  })
  db.venue.update.mockResolvedValue({ id: 'venue-1' })
  db.staffVenue.findFirst.mockResolvedValue(null)
  db.staffOrganization.findFirst.mockResolvedValue(null)
})

describe('KYC · «superadmin» es lo que dice la base, no el token', () => {
  describe.each([
    ['subir un documento', subir, { codigo: 200, mensaje: '' }],
    ['enviar a revisión', enviar, { codigo: 400, mensaje: 'Cannot submit KYC. Current status: VERIFIED' }],
  ])('%s', (_n, hacer, alPasarLaPuerta) => {
    it('el token dice SUPERADMIN pero la base ya no: 403 (sin ficha en el negocio)', async () => {
      db.staffVenue.findFirst.mockResolvedValue(null)
      await expect(hacer('SUPERADMIN')).rejects.toMatchObject({ statusCode: 403 })
    })

    it('el token dice SUPERADMIN pero la base ya no, y la ficha de la sucursal sí sirve: pasa por su ficha, no como superadmin', async () => {
      db.staffVenue.findFirst.mockResolvedValue(null)
      db.venue.findUnique.mockResolvedValue({
        id: 'venue-1',
        organizationId: 'org-1',
        name: 'N',
        slug: 'n',
        kycStatus: 'VERIFIED',
        kycRejectedDocuments: [],
        staff: [{ staffId: 'persona', role: 'OWNER' }],
      })
      const resultado = await desenlace(() => hacer('SUPERADMIN'))
      expect(resultado).toEqual(alPasarLaPuerta) // su ficha de la sucursal sí vale: subir termina bien, enviar en el 400 del estado
      expect(fichaPedida()).toBeDefined() // y se pide: ya no se salta
    })

    it('superadmin de verdad (la base lo confirma): pasa sin ficha en el negocio y no se le pide la ficha', async () => {
      db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-super' })
      const resultado = await desenlace(() => hacer('SUPERADMIN'))
      expect(resultado).toEqual(alPasarLaPuerta) // subir termina bien; enviar, en el 400 del estado
      expect(db.staffVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ staffId: 'persona', active: true, role: 'SUPERADMIN', staff: { active: true } }),
        }),
      )
      expect(fichaPedida()).toBeUndefined()
    })

    it('otro rol en el token: no se consulta si es superadmin (cero costo para los demás)', async () => {
      await expect(hacer('OWNER')).rejects.toMatchObject({ statusCode: 403 })
      expect(db.staffVenue.findFirst).not.toHaveBeenCalled()
    })
  })
})

describe('KYC · el acceso de emergencia (login maestro por TOTP) sigue entrando como antes', () => {
  // El login maestro no es una persona de la base: su usuario es el sintético `MASTER_ADMIN` y no tiene fila (hz:0817eb11:D3, Codex r1 #2).
  it.each([
    [
      'subir un documento',
      () => uploadSingleKycDocument('venue-1', 'MASTER_ADMIN', 'ineUrl', archivo, 'SUPERADMIN'),
      { codigo: 200, mensaje: '' },
    ],
    [
      'enviar a revisión',
      () => submitKycForReview('venue-1', 'MASTER_ADMIN', 'SUPERADMIN'),
      { codigo: 400, mensaje: 'Cannot submit KYC. Current status: VERIFIED' },
    ],
  ])('%s: pasa la puerta y no se le busca ficha ni fila en la base', async (_n, hacer, alPasarLaPuerta) => {
    const resultado = await desenlace(hacer)
    expect(resultado).toEqual(alPasarLaPuerta)
    expect(db.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(fichaPedida()).toBeUndefined()
  })

  it('el usuario MASTER_ADMIN con un token que NO dice SUPERADMIN no pasa', async () => {
    await expect(uploadSingleKycDocument('venue-1', 'MASTER_ADMIN', 'ineUrl', archivo, 'OWNER')).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('KYC · la ficha de dueño o administrador sólo vale si la persona sigue activa', () => {
  it.each([
    ['subir un documento', () => subir('OWNER'), { in: ['OWNER', 'ADMIN'] }],
    ['enviar a revisión', () => enviar('OWNER'), { in: ['OWNER', 'ADMIN'] }],
    ['reenviar tras un rechazo', reenviar, 'OWNER'],
  ])('%s: pide la ficha del puesto que toca, activa y de una persona activa (una gerente no entra)', async (_n, hacer, puesto) => {
    await hacer().catch(() => undefined)
    // El `where` exacto: si alguien quita el puesto, la activa o la persona activa, esta prueba se pone roja.
    expect(fichaPedida()).toEqual({ where: { staffId: 'persona', role: puesto, active: true, staff: { active: true } } })
  })

  it.each([
    ['subir un documento', () => subir('OWNER')],
    ['enviar a revisión', () => enviar('ADMIN')],
    ['reenviar tras un rechazo', reenviar],
  ])('%s: la persona dada de baja (la base ya no trae su ficha) recibe 403', async (_n, hacer) => {
    db.venue.findUnique.mockResolvedValue({
      id: 'venue-1',
      organizationId: 'org-1',
      name: 'N',
      slug: 'n',
      kycStatus: 'VERIFIED',
      kycRejectedDocuments: [],
      staff: [],
    })
    await expect(hacer()).rejects.toMatchObject({ statusCode: 403 })
  })

  it('la dueña o administradora activa sigue entrando (subir)', async () => {
    db.venue.findUnique.mockResolvedValue({
      id: 'venue-1',
      organizationId: 'org-1',
      name: 'N',
      slug: 'n',
      kycStatus: 'VERIFIED',
      kycRejectedDocuments: [],
      staff: [{ staffId: 'persona', role: 'ADMIN' }],
    })
    await expect(subir('ADMIN')).resolves.toMatchObject({ documentKey: 'ineUrl' })
  })
})
