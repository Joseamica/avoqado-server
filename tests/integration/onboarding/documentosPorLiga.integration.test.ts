/**
 * hz:7ec64f51:D4 — la liga privada de los correos contra Postgres de verdad: dos teléfonos a la vez, un rechazo y lo que ve el panel después.
 * Sólo se simulan el almacén de archivos y los correos.
 */
import { MAX_BYTES, abrirLiga, enviarPorLiga, subirPorLiga, verLiga } from '@/services/onboarding/documentosPorLiga.service'
import { ligaDeDocumentos, ligaParaElCorreo } from '@/services/onboarding/ligaDeDocumentos'
import { rejectKyc } from '@/services/superadmin/kycReview.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async (_b: Buffer, ruta: string) => `https://almacen.test/${ruta}`),
}))
jest.mock('@/services/resend.service', () => ({
  ...jest.requireActual('@/services/resend.service'),
  sendKycDocumentUploadedNotification: jest.fn().mockResolvedValue(true),
  sendKycSubmissionNotification: jest.fn().mockResolvedValue(true),
  sendNotificationEmail: jest.fn().mockResolvedValue(true),
}))

// La preparación de integración simula la bitácora; aquí es la que dice qué se cambió tras un rechazo.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const stamp = `${Date.now().toString(36)}${process.pid}`
const CUATRO = ['ineUrl', 'rfcDocumentUrl', 'comprobanteDomicilioUrl', 'caratulaBancariaUrl']
const PDF = Buffer.from('%PDF-1.4 prueba')
let org = ''
let venueId = ''
let staffId = ''
const partes = () => /\/documentos\/([^#]+)#token=(.+)$/.exec(ligaDeDocumentos(venueId, staffId))!.slice(1) as [string, string]
const abrir = () => abrirLiga(...partes())
const estado = async () => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { kycStatus: true } })).kycStatus
const asientos = (action: string) => prisma.activityLog.findMany({ where: { venueId, action }, orderBy: { createdAt: 'asc' } })

beforeEach(async () => {
  const id = `d4${stamp}${Math.random().toString(36).slice(2, 7)}`
  staffId = (await prisma.staff.create({ data: { email: `${id}@correo-de-prueba.mx`, firstName: 'Ana', lastName: 'Prueba' } })).id
  org = (await prisma.organization.create({ data: { name: id, email: `${id}@correo-de-prueba.mx`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: org, name: `Negocio ${id}`, slug: id, type: 'SALON', status: 'ACTIVE' } }))
    .id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'OWNER', active: true } })
})
afterEach(async () => {
  if (!venueId) return
  // Los asientos que no se esperan terminan antes de borrar.
  await new Promise(r => setTimeout(r, 200))
  await prisma.notification.deleteMany({ where: { recipientId: staffId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.staff.delete({ where: { id: staffId } })
  await prisma.organization.delete({ where: { id: org } })
})
afterAll(() => prisma.$disconnect())

it('de punta a punta: sube los 4, envía y queda como si lo hubiera hecho en el panel', async () => {
  expect(await verLiga(await abrir())).toMatchObject({ estado: 'ABIERTO', puedeEnviar: false, maxBytes: MAX_BYTES })
  for (const key of CUATRO) await subirPorLiga(await abrir(), key, PDF)
  expect((await verLiga(await abrir())).puedeEnviar).toBe(true)
  expect(await enviarPorLiga(await abrir())).toEqual({ estado: 'ENVIADO' })
  expect(await estado()).toBe('PENDING_REVIEW')
  expect((await asientos('KYC_DOCUMENT_UPLOADED')).map(a => [a.staffId, (a.data as any).documentKey, (a.data as any).via])).toEqual(
    CUATRO.map(key => [staffId, key, 'LIGA_DEL_CORREO']),
  )
  expect(await verLiga(await abrir())).toMatchObject({ estado: 'ENVIADO', documentos: [] })
})

it('dos teléfonos envían a la vez: los dos ven «recibido» y se avisa una vez', async () => {
  for (const key of CUATRO) await subirPorLiga(await abrir(), key, PDF)
  const [a, b] = [await abrir(), await abrir()]
  expect(await Promise.all([enviarPorLiga(a), enviarPorLiga(b)])).toEqual([{ estado: 'ENVIADO' }, { estado: 'ENVIADO' }])
  await new Promise(r => setTimeout(r, 200))
  expect(await asientos('KYC_SUBMITTED')).toHaveLength(1)
  expect(await prisma.notification.count({ where: { recipientId: staffId } })).toBe(1)
})

it('una carga que empezó antes de que otro teléfono enviara no cambia lo que ya está en revisión', async () => {
  for (const key of CUATRO) await subirPorLiga(await abrir(), key, PDF)
  const tarde = await abrir()
  await enviarPorLiga(await abrir())
  const antes = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { idDocumentUrl: true } })
  await expect(subirPorLiga(tarde, 'ineUrl', PDF)).rejects.toMatchObject({ code: 'DOCUMENTOS_YA_ENVIADOS' })
  expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { idDocumentUrl: true } })).toEqual(antes)
})

it('rechazado: pide sólo ése, y al cambiarlo se puede volver a enviar', async () => {
  for (const key of CUATRO) await subirPorLiga(await abrir(), key, PDF)
  await enviarPorLiga(await abrir())
  await rejectKyc(venueId, staffId, 'La foto salió borrosa', ['ineUrl'])
  await new Promise(r => setTimeout(r, 200))
  const vista = await verLiga(await abrir())
  expect(vista).toMatchObject({ estado: 'RECHAZADO', motivo: 'La foto salió borrosa', puedeEnviar: false })
  expect(vista.documentos.filter(d => d.estado === 'CAMBIAR').map(d => d.key)).toEqual(['ineUrl'])
  await expect(enviarPorLiga(await abrir())).rejects.toMatchObject({ statusCode: 400 })
  await subirPorLiga(await abrir(), 'ineUrl', PDF)
  expect(await enviarPorLiga(await abrir())).toEqual({ estado: 'ENVIADO' })
  expect(await estado()).toBe('PENDING_REVIEW')
})

it('deja de servir si la persona ya no es dueña; y sólo su correo recibe una', async () => {
  const { email } = await prisma.staff.findUniqueOrThrow({ where: { id: staffId }, select: { email: true } })
  expect(await ligaParaElCorreo(venueId, email.toUpperCase())).toContain('/documentos/')
  expect(await ligaParaElCorreo(venueId, 'otra@correo-de-prueba.mx')).toBeNull()
  await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { role: 'MANAGER' } })
  await expect(abrir()).rejects.toMatchObject({ statusCode: 410 })
})
