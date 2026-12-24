/**
 * hz:7ec64f51:D4 — la liga privada de los correos para subir los documentos sin entrar al panel. Quién puede usarla, qué enseña, qué cambia y qué
 * nunca. Las carreras contra Postgres de verdad: tests/integration/onboarding/documentosPorLiga.integration.test.ts.
 */
import 'express-async-errors'
import http from 'http'
import type { AddressInfo } from 'net'
import express from 'express'
import request from 'supertest'

jest.mock('@/services/storage.service', () => ({
  uploadFileToStorage: jest.fn(async (_b: Buffer, ruta: string) => `https://almacen.test/${ruta}`),
  buildStoragePath: jest.fn((ruta: string) => `dev/${ruta}`),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendKycDocumentUploadedNotification: jest.fn().mockResolvedValue(true) }))

import router from '@/routes/public/documentRequests.routes'
import { logAction } from '@/services/dashboard/activity-log.service'
import { leerLiga, ligaDeDocumentos, ligaParaElCorreo } from '@/services/onboarding/ligaDeDocumentos'
import { sendKycDocumentUploadedNotification } from '@/services/resend.service'
import { uploadFileToStorage } from '@/services/storage.service'
import { notifySuperadminsNewKycSubmission } from '@/services/superadmin/kycReview.service'
import prisma from '@/utils/prismaClient'

const db = prisma as any
const PDF = Buffer.from('%PDF-1.4 un documento')
const CUATRO = { idDocumentUrl: 'u1', rfcDocumentUrl: 'u2', comprobanteDomicilioUrl: 'u3', caratulaBancariaUrl: 'u4' }
const negocio = (extra = {}) => ({
  id: 'v1',
  name: 'Estética Luna',
  slug: 'estetica-luna',
  status: 'ACTIVE',
  entityType: null,
  kycStatus: 'NOT_SUBMITTED',
  kycRejectedDocuments: [],
  kycRejectionReason: null,
  idDocumentUrl: null,
  rfcDocumentUrl: null,
  comprobanteDomicilioUrl: null,
  caratulaBancariaUrl: null,
  actaDocumentUrl: null,
  poderLegalUrl: null,
  address: 'Calle 1',
  city: 'CDMX',
  state: 'CDMX',
  zipCode: '04000',
  documentRequestLinks: [],
  staff: [{ id: 'sv1' }],
  ...extra,
})

const app = express()
app.use(express.json())
app.use('/document-requests', router)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode || 500).json({ message: err.message, code: err.code }))

const partes = (url: string) => /\/documentos\/([^#]+)#token=(.+)$/.exec(url)!.slice(1) as [string, string]
const [liga, token] = partes(ligaDeDocumentos('v1', 'dueno'))
const ruta = (resto = '', l = liga) => `/document-requests/negocio/${l}${resto}`
const ver = (l = liga, t = token) => request(app).get(ruta('', l)).set('X-Document-Token', t)
const subir = (key: string, archivo = PDF, nombre = 'doc.pdf') =>
  request(app)
    .post(ruta(`/documents/${key}`))
    .set('X-Document-Token', token)
    .attach('file', archivo, nombre)
const enviar = () => request(app).post(ruta('/submit')).set('X-Document-Token', token)
const estadoDe = (cuerpo: any, key: string) => cuerpo.documentos.find((d: any) => d.key === key)

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue(negocio())
  db.venue.update.mockResolvedValue({ id: 'v1' })
  db.activityLog.findFirst.mockResolvedValue(null)
  db.activityLog.findMany.mockResolvedValue([])
})

describe('quién puede usar la liga', () => {
  it('la clave sólo sirve para su negocio y su dueño, y no se puede cambiar el vencimiento', () => {
    expect(leerLiga(liga, token)).toEqual({ venueId: 'v1', staffId: 'dueno' })
    const otra = Buffer.from(JSON.stringify({ v: 'v2', s: 'dueno', e: 4_000_000_000 })).toString('base64url')
    expect(() => leerLiga(otra, token)).toThrow(expect.objectContaining({ statusCode: 404 }))
    expect(() => leerLiga(liga, 'f'.repeat(64))).toThrow(expect.objectContaining({ statusCode: 404 }))
    expect(() => leerLiga(liga, '')).toThrow(expect.objectContaining({ statusCode: 404 }))
  })

  it('vence a los 30 días y lo dice con su código', async () => {
    const dia = 86_400_000
    expect(() => leerLiga(...partes(ligaDeDocumentos('v1', 'dueno', new Date(Date.now() - 29 * dia))))).not.toThrow()
    const r = await ver(...partes(ligaDeDocumentos('v1', 'dueno', new Date(Date.now() - 31 * dia))))
    expect(r.status).toBe(410)
    expect(r.body.code).toBe('LIGA_VENCIDA')
    expect(db.venue.findUnique).not.toHaveBeenCalled()
  })

  it.each([
    ['la persona ya no es dueña activa', negocio({ staff: [] })],
    ['el negocio está suspendido', negocio({ status: 'SUSPENDED' })],
    ['el negocio está cerrado', negocio({ status: 'CLOSED' })],
    ['el negocio ya no existe', null],
  ])('no sirve si %s', async (_caso, encontrado) => {
    db.venue.findUnique.mockResolvedValue(encontrado)
    expect((await ver()).status).toBe(410)
    expect((await subir('ineUrl')).status).toBe(410)
    expect((await enviar()).status).toBe(410)
    expect(uploadFileToStorage).not.toHaveBeenCalled()
  })

  it('pide que la persona siga activa como dueña de ESE negocio', async () => {
    await ver()
    const { where, select } = db.venue.findUnique.mock.calls[0][0]
    expect(where).toEqual({ id: 'v1' })
    expect(select.staff.where).toEqual({ staffId: 'dueno', role: 'OWNER', active: true, staff: { active: true } })
  })

  it('sin clave no se lee ni un byte del archivo', async () => {
    const r = await request(app).post(ruta('/documents/ineUrl')).attach('file', PDF, 'ine.pdf')
    expect(r.status).toBe(404)
    expect(uploadFileToStorage).not.toHaveBeenCalled()
  })

  it('la bienvenida sólo la lleva si el correo es el de un dueño activo', async () => {
    db.staffVenue.findFirst.mockResolvedValueOnce(null)
    expect(await ligaParaElCorreo('v1', 'contacto@negocio.mx')).toBeNull()
    db.staffVenue.findFirst.mockResolvedValueOnce({ staffId: 'dueno' })
    expect(await ligaParaElCorreo('v1', 'Dueno@negocio.mx')).toContain('/documentos/')
  })
})

describe('qué enseña', () => {
  it('nunca la dirección de un archivo ni otro dato del negocio', async () => {
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, caratulaBancariaUrl: null, idDocumentUrl: 'https://almacen/secreto.pdf' }))
    const r = await ver()
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toBe('no-store')
    expect(JSON.stringify(r.body)).not.toMatch(/almacen|https|u2|slug|estetica-luna|dueno/)
    expect(Object.keys(r.body).sort()).toEqual(['documentos', 'estado', 'maxBytes', 'negocio', 'puedeEnviar'])
    expect(estadoDe(r.body, 'ineUrl')).toEqual({ key: 'ineUrl', estado: 'GUARDADO', opcional: false, editable: true })
    expect(estadoDe(r.body, 'caratulaBancariaUrl').estado).toBe('FALTA')
    expect(r.body.puedeEnviar).toBe(false)
  })

  it('4 obligatorios; el acta y el poder: opcionales si no dijo si es empresa, obligatorios si lo es, y no salen si no lo es', async () => {
    db.venue.findUnique.mockResolvedValue(negocio(CUATRO))
    let { body } = await ver()
    expect(estadoDe(body, 'actaDocumentUrl')).toMatchObject({ estado: 'FALTA', opcional: true })
    expect(body.puedeEnviar).toBe(true)
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, entityType: 'PERSONA_MORAL' }))
    body = (await ver()).body
    expect(estadoDe(body, 'poderLegalUrl')).toMatchObject({ estado: 'FALTA', opcional: false })
    expect(body.puedeEnviar).toBe(false)
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, entityType: 'PERSONA_FISICA' }))
    body = (await ver()).body
    expect(body.documentos).toHaveLength(4)
    // Subió uno de los dos papeles de empresa: se le pide el otro, como en los recordatorios, pero puede enviar sin él. Quizá fue por error o
    // su poder viene en el acta, y aquí no se puede quitar un archivo; el envío del panel tampoco se lo exige.
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, actaDocumentUrl: 'u5' }))
    body = (await ver()).body
    expect(estadoDe(body, 'poderLegalUrl')).toMatchObject({ estado: 'FALTA', opcional: false })
    expect(body.puedeEnviar).toBe(true)
    expect((await enviar()).body).toEqual({ estado: 'ENVIADO' })
  })

  it('si ya mandó todo por la liga que le dio el equipo, no se lo pide otra vez', async () => {
    db.venue.findUnique.mockResolvedValue(negocio({ documentRequestLinks: [{ id: 'l1' }] }))
    expect((await ver()).body).toMatchObject({ estado: 'ENVIADO', documentos: [] })
    expect((await subir('ineUrl')).status).toBe(410)
    // Pero si el equipo los rechazó después, sí se piden.
    db.venue.findUnique.mockResolvedValue(negocio({ documentRequestLinks: [{ id: 'l1' }], kycStatus: 'REJECTED' }))
    expect((await ver()).body.estado).toBe('RECHAZADO')
  })

  it('al terminar dice si falta la dirección del local y a dónde ir a ponerla', async () => {
    db.venue.findUnique.mockResolvedValue(negocio({ kycStatus: 'PENDING_REVIEW', zipCode: null }))
    expect((await ver()).body.faltaDireccion).toBe('/venues/estetica-luna/activar-cobros')
    db.venue.findUnique.mockResolvedValue(negocio({ kycStatus: 'PENDING_REVIEW' }))
    expect((await ver()).body).not.toHaveProperty('faltaDireccion')
  })

  it.each([
    ['PENDING_REVIEW', 'ENVIADO'],
    ['IN_REVIEW', 'ENVIADO'],
    ['VERIFIED', 'APROBADO'],
  ])('con %s sólo dice %s', async (kycStatus, estado) => {
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, kycStatus }))
    expect((await ver()).body).toMatchObject({ estado, documentos: [], puedeEnviar: false })
  })
})

describe('subir', () => {
  it('guarda donde el panel, con nombre único, y queda a nombre del dueño por la liga', async () => {
    const r = await subir('ineUrl', PDF, 'cualquier nombre.exe')
    expect(r.status).toBe(201)
    expect(r.body).toEqual({ key: 'ineUrl' })
    const [, donde, tipo] = (uploadFileToStorage as jest.Mock).mock.calls[0]
    expect(donde).toMatch(/^dev\/venues\/estetica-luna\/kyc\/INE-[a-f0-9]{16}\.pdf$/)
    expect(tipo).toBe('application/pdf')
    // Condicional: si otro teléfono ya lo envió, no cambia nada.
    expect(db.venue.update).toHaveBeenCalledWith({
      where: { id: 'v1', kycStatus: 'NOT_SUBMITTED' },
      data: { idDocumentUrl: `https://almacen.test/${donde}` },
    })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'dueno',
        action: 'KYC_DOCUMENT_UPLOADED',
        data: { documentKey: 'ineUrl', via: 'LIGA_DEL_CORREO' },
      }),
    )
  })

  it('el tipo sale de sus bytes: una foto con nombre .pdf se guarda como foto y lo que no es PDF, JPG o PNG no entra', async () => {
    await subir('ineUrl', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'ine.pdf')
    expect((uploadFileToStorage as jest.Mock).mock.calls[0][2]).toBe('image/jpeg')
    const r = await subir('ineUrl', Buffer.from('<html><script>'), 'ine.pdf')
    expect(r.status).toBe(400)
    expect(uploadFileToStorage).toHaveBeenCalledTimes(1)
  })

  it.each(['PENDING_REVIEW', 'IN_REVIEW', 'VERIFIED'])('con %s no cambia nada', async kycStatus => {
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, kycStatus }))
    const r = await subir('ineUrl')
    expect(r.status).toBe(410)
    expect(r.body.code).toBe('DOCUMENTOS_YA_ENVIADOS')
    expect(uploadFileToStorage).not.toHaveBeenCalled()
    expect(db.venue.update).not.toHaveBeenCalled()
  })

  it('acepta un PDF con algo antes de su encabezado, como los de algunos escáneres', async () => {
    expect((await subir('ineUrl', Buffer.concat([Buffer.from('\r\n@PJL basura\r\n'), PDF]))).status).toBe(201)
  })

  it('al equipo le dice que llegó por la liga y si cambia uno que ya estaba', async () => {
    await subir('caratulaBancariaUrl')
    expect(sendKycDocumentUploadedNotification).toHaveBeenLastCalledWith(expect.objectContaining({ porLiga: true, reemplaza: false }))
    db.venue.findUnique.mockResolvedValue(negocio(CUATRO))
    await subir('caratulaBancariaUrl')
    expect(sendKycDocumentUploadedNotification).toHaveBeenLastCalledWith(expect.objectContaining({ porLiga: true, reemplaza: true }))
  })

  it('no acepta un documento que no se pide', async () => {
    expect((await subir('taxDocumentUrl')).status).toBe(400)
    expect((await subir('kycStatus')).status).toBe(400)
  })
})

describe('tras un rechazo', () => {
  const rechazado = (extra = {}) =>
    negocio({ ...CUATRO, kycStatus: 'REJECTED', kycRejectedDocuments: ['ineUrl'], kycRejectionReason: 'La foto salió borrosa', ...extra })
  const cargas = (...keys: string[]) => db.activityLog.findMany.mockResolvedValue(keys.map(documentKey => ({ data: { documentKey } })))

  it('pide sólo el rechazado, con su motivo, y no deja enviar hasta que se cambie', async () => {
    db.venue.findUnique.mockResolvedValue(rechazado())
    db.activityLog.findFirst.mockResolvedValue({ createdAt: new Date('2026-12-20T10:00:00Z') })
    let { body } = await ver()
    expect(body).toMatchObject({ estado: 'RECHAZADO', motivo: 'La foto salió borrosa', puedeEnviar: false })
    expect(estadoDe(body, 'ineUrl')).toMatchObject({ estado: 'CAMBIAR', editable: true })
    expect(estadoDe(body, 'rfcDocumentUrl')).toMatchObject({ estado: 'GUARDADO', editable: false })
    expect((await enviar()).status).toBe(400)
    expect(db.activityLog.findMany.mock.calls[0][0].where.createdAt).toEqual({ gt: new Date('2026-12-20T10:00:00Z') })
    cargas('ineUrl')
    body = (await ver()).body
    expect(estadoDe(body, 'ineUrl').estado).toBe('GUARDADO')
    expect(body.puedeEnviar).toBe(true)
  })

  it('los demás ya están bien: no se cambian', async () => {
    db.venue.findUnique.mockResolvedValue(rechazado())
    expect((await subir('rfcDocumentUrl')).status).toBe(400)
    expect((await subir('ineUrl')).status).toBe(201)
  })

  it('rechazado sin haber mandado todo: el que falta sí se puede subir', async () => {
    db.venue.findUnique.mockResolvedValue(rechazado({ caratulaBancariaUrl: null }))
    expect(estadoDe((await ver()).body, 'caratulaBancariaUrl')).toMatchObject({ estado: 'FALTA', editable: true })
    expect((await subir('caratulaBancariaUrl')).status).toBe(201)
  })

  it('un rechazo que no dice cuáles deja cambiar cualquiera y pide al menos uno nuevo', async () => {
    db.venue.findUnique.mockResolvedValue(rechazado({ kycRejectedDocuments: [] }))
    let { body } = await ver()
    expect(body.puedeEnviar).toBe(false)
    expect(body.documentos.every((d: any) => d.editable)).toBe(true)
    cargas('rfcDocumentUrl')
    body = (await ver()).body
    expect(body.puedeEnviar).toBe(true)
  })
})

describe('enviar', () => {
  it('completo: pasa a revisión como desde el panel y avisa al equipo', async () => {
    db.venue.findUnique.mockResolvedValue(negocio(CUATRO))
    const r = await enviar()
    expect(r.body).toEqual({ estado: 'ENVIADO' })
    expect(db.venue.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'v1', kycStatus: 'NOT_SUBMITTED' },
        data: expect.objectContaining({ kycStatus: 'PENDING_REVIEW' }),
      }),
    )
    expect(notifySuperadminsNewKycSubmission).toHaveBeenCalledTimes(1)
  })

  it('incompleto: no se envía', async () => {
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, caratulaBancariaUrl: null }))
    expect((await enviar()).status).toBe(400)
    expect(db.venue.update).not.toHaveBeenCalled()
  })

  it('otra vez (se perdió la respuesta): contesta recibido y no avisa dos veces', async () => {
    db.venue.findUnique.mockResolvedValue(negocio({ ...CUATRO, kycStatus: 'PENDING_REVIEW' }))
    expect((await enviar()).body).toEqual({ estado: 'ENVIADO' })
    expect(db.venue.update).not.toHaveBeenCalled()
    expect(notifySuperadminsNewKycSubmission).not.toHaveBeenCalled()
  })
})

describe('límites', () => {
  /** Manda el encabezado de una carga y corta la conexión mientras se revisa la clave. */
  const cortarDuranteLaClave = async (puerto: number) => {
    let revisando!: () => void, seguir!: (v: unknown) => void
    const llego = new Promise<void>(r => (revisando = r))
    db.venue.findUnique.mockImplementationOnce(() => (revisando(), new Promise(r => (seguir = r))))
    const carga = http.request({
      port: puerto,
      method: 'POST',
      path: ruta('/documents/ineUrl'),
      headers: { 'X-Document-Token': token, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': 1000 },
    })
    carga.on('error', () => undefined)
    carga.flushHeaders()
    await llego
    const cerrada = new Promise(r => servidor.once('corte', r))
    carga.destroy()
    await cerrada
    seguir(negocio())
    await new Promise(r => setImmediate(r))
  }
  let servidor: http.Server
  beforeAll(async () => {
    servidor = app.listen(0)
    servidor.on('request', (_req, res) => res.once('close', () => servidor.emit('corte')))
    await new Promise(r => servidor.once('listening', r))
  })
  afterAll(() => new Promise(r => servidor.close(r)))

  it('las cargas que se cortan mientras se revisa la clave no dejan su lugar ocupado', async () => {
    for (let i = 0; i < 4; i++) await cortarDuranteLaClave((servidor.address() as AddressInfo).port)
    expect((await subir('ineUrl')).status).toBe(201)
  })

  it('el tope por minuto es de cada visitante, no de todos juntos', async () => {
    const quedan = async (ip: string) => Number((await ver().set('CF-Connecting-IP', ip)).headers['ratelimit-remaining'])
    const antes = await quedan('203.0.113.7')
    expect(await quedan('203.0.113.8')).toBe(antes)
    expect(await quedan('203.0.113.7')).toBe(antes - 1)
  })
})
