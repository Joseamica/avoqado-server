/**
 * Lo que se puede hacer con la liga privada de los correos (hz:7ec64f51:D4): saber qué documentos faltan, subirlos y enviarlos. Nunca ver ni
 * descargar uno, ni tocar algo ya enviado o aprobado. Escribe donde escribe el panel (`venueKyc.service.ts`): una sola verdad, así que el
 * panel, los recordatorios y la revisión del SUPERADMIN se enteran solos.
 */
import type { Venue } from '@prisma/client'
import { BadRequestError, GoneError } from '@/errors/AppError'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { enrichContext } from '@/observability/executionContext'
import {
  DOCUMENT_KEY_TO_PRISMA,
  DOCUMENTOS_YA_ENVIADOS,
  documentosObligatorios,
  enviarARevision,
  guardarDocumento,
  type NegocioConDocumentos,
  type QuienLoManda,
} from '@/services/dashboard/venueKyc.service'
import prisma from '@/utils/prismaClient'
import { leerLiga } from './ligaDeDocumentos'

export const MAX_BYTES = 10 * 1024 * 1024 // lo mismo que el panel y lo que dice el correo
/** En el orden en que se piden. `taxDocumentUrl` es la constancia vieja: ya no se pide. */
const DOCUMENTOS = [
  'ineUrl',
  'rfcDocumentUrl',
  'comprobanteDomicilioUrl',
  'caratulaBancariaUrl',
  'actaDocumentUrl',
  'poderLegalUrl',
] as const
type Documento = (typeof DOCUMENTOS)[number]
const columna = (d: Documento) => DOCUMENT_KEY_TO_PRISMA[d] as keyof Pick<NegocioConDocumentos, 'idDocumentUrl'>

export interface LigaAbierta {
  venue: NegocioConDocumentos & Pick<Venue, 'kycRejectionReason' | 'address' | 'city' | 'state' | 'zipCode'>
  quien: QuienLoManda
}

/** Comprueba la liga y que siga valiendo: su dueño lo sigue siendo y el negocio está en operación. */
export async function abrirLiga(liga: string, token: string): Promise<LigaAbierta> {
  const { venueId, staffId } = leerLiga(liga, token)
  const encontrado = await prisma.venue.findUnique({
    where: { id: venueId },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      entityType: true,
      kycStatus: true,
      kycRejectedDocuments: true,
      kycRejectionReason: true,
      idDocumentUrl: true,
      rfcDocumentUrl: true,
      comprobanteDomicilioUrl: true,
      caratulaBancariaUrl: true,
      actaDocumentUrl: true,
      poderLegalUrl: true,
      address: true,
      city: true,
      state: true,
      zipCode: true,
      documentRequestLinks: { select: { id: true }, take: 1 },
      staff: { where: { staffId, role: 'OWNER', active: true, staff: { active: true } }, select: { id: true }, take: 1 },
    },
  })
  if (!encontrado?.staff.length || NON_OPERATIONAL_VENUE_STATUSES.includes(encontrado.status))
    throw new GoneError('Esta liga ya no está disponible')
  // Los logs y el candado de los negocios demo saben de qué negocio es, como en las demás rutas públicas.
  enrichContext({ venueId, venueName: encontrado.name })
  // Mandó todo por la liga que le dio el equipo: ya los tenemos, como lo cuentan los recordatorios (`leerHechos`).
  if (encontrado.kycStatus === 'NOT_SUBMITTED' && encontrado.documentRequestLinks.length) encontrado.kycStatus = 'PENDING_REVIEW'
  return { venue: encontrado, quien: { staffId, porLiga: true } }
}

/**
 * Los que se volvieron a subir (aquí o en el panel) después del último rechazo: la ficha conserva la dirección del rechazado, así que sólo la
 * bitácora lo sabe. Si el rechazo no quedó escrito, cuentan todas las cargas: se pide de menos, como en el panel, nunca se traba.
 */
async function subidosTrasElRechazo(venueId: string): Promise<Set<unknown>> {
  const rechazo = await prisma.activityLog.findFirst({
    where: { venueId, action: 'KYC_REJECTED' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  })
  const cargas = await prisma.activityLog.findMany({
    where: { venueId, action: 'KYC_DOCUMENT_UPLOADED', ...(rechazo && { createdAt: { gt: rechazo.createdAt } }) },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: { data: true },
  })
  return new Set(cargas.map(c => (c.data as { documentKey?: string } | null)?.documentKey))
}

/** Lo que ve la página. Sin direcciones de archivos, CLABE, RFC ni correos. */
export async function verLiga({ venue }: LigaAbierta) {
  const base = { negocio: venue.name, maxBytes: MAX_BYTES }
  if (venue.kycStatus !== 'NOT_SUBMITTED' && venue.kycStatus !== 'REJECTED')
    return {
      ...base,
      estado: venue.kycStatus === 'VERIFIED' ? ('APROBADO' as const) : ('ENVIADO' as const),
      documentos: [],
      puedeEnviar: false,
      // Es lo otro que pide «Activar cobros» (`paymentActivation.service.ts`), y aquí no se captura.
      ...(!(venue.address && venue.city && venue.state && venue.zipCode) && { faltaDireccion: `/venues/${venue.slug}/activar-cobros` }),
    }

  const rechazado = venue.kycStatus === 'REJECTED'
  const nuevos = rechazado ? await subidosTrasElRechazo(venue.id) : new Set()
  const senalados = rechazado ? venue.kycRejectedDocuments : []
  // Subió uno de los dos papeles de empresa: es una empresa y le falta el otro. La misma regla de los recordatorios.
  const entityType = venue.entityType ?? (venue.actaDocumentUrl || venue.poderLegalUrl ? 'PERSONA_MORAL' : null)
  const obligatorios = documentosObligatorios(entityType)
  // Lo que exige el envío (`enviarARevision`): lo que se pide sólo por haber subido un papel de empresa no lo traba.
  const paraEnviar = documentosObligatorios(venue.entityType)

  const documentos = DOCUMENTOS.map(key => {
    const guardado = Boolean(venue[columna(key)])
    const porCambiar = senalados.includes(key) && !nuevos.has(key)
    return {
      key,
      estado: porCambiar ? ('CAMBIAR' as const) : guardado ? ('GUARDADO' as const) : ('FALTA' as const),
      opcional: !obligatorios.includes(columna(key)) && !senalados.includes(key),
      // La misma regla de `guardarDocumento`: tras un rechazo con lista, los demás ya están bien.
      editable: !guardado || !senalados.length || senalados.includes(key),
    }
  }).filter(d => !d.opcional || d.estado !== 'FALTA' || venue.entityType !== 'PERSONA_FISICA')

  return {
    ...base,
    estado: rechazado ? ('RECHAZADO' as const) : ('ABIERTO' as const),
    ...(rechazado && { motivo: venue.kycRejectionReason }),
    documentos,
    puedeEnviar:
      documentos.every(d => d.estado === 'GUARDADO' || (d.estado === 'FALTA' && !paraEnviar.includes(columna(d.key)))) &&
      // Un rechazo que no dice cuáles: al menos uno tiene que ser nuevo.
      (!rechazado || senalados.length > 0 || nuevos.size > 0),
  }
}

/** Por sus primeros bytes, no por lo que diga el teléfono: decide el tipo con que se guarda. */
function tipoReal(b: Buffer): { extension: string; mimetype: string } {
  // Algunos escáneres escriben algo antes del encabezado; los lectores lo aceptan en el primer KB.
  if (b.subarray(0, 1024).includes('%PDF-')) return { extension: 'pdf', mimetype: 'application/pdf' }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { extension: 'jpg', mimetype: 'image/jpeg' }
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { extension: 'png', mimetype: 'image/png' }
  throw new BadRequestError('Ese archivo no es un PDF, JPG o PNG. Elige otro.')
}

export async function subirPorLiga({ venue, quien }: LigaAbierta, key: string, buffer: Buffer) {
  if (!(DOCUMENTOS as readonly string[]).includes(key)) throw new BadRequestError('Ese documento no se pide')
  if (venue.kycStatus !== 'NOT_SUBMITTED' && venue.kycStatus !== 'REJECTED')
    throw new GoneError('Ya recibimos los documentos de este negocio', DOCUMENTOS_YA_ENVIADOS)
  const { extension, mimetype } = tipoReal(buffer)
  await guardarDocumento(venue, key, { buffer, mimetype, originalname: `documento.${extension}` }, quien)
  return { key }
}

/** Enviar dos veces (dos teléfonos, o se perdió la respuesta) cuenta una: la segunda también contesta «recibido». */
export async function enviarPorLiga(abierta: LigaAbierta): Promise<{ estado: 'ENVIADO' }> {
  const { puedeEnviar, estado } = await verLiga(abierta)
  if (estado === 'ENVIADO' || estado === 'APROBADO') return { estado: 'ENVIADO' }
  if (!puedeEnviar) throw new BadRequestError('Todavía faltan documentos por subir')
  await enviarARevision(abierta.venue, abierta.quien).catch(async (error: { code?: string }) => {
    if (error.code !== DOCUMENTOS_YA_ENVIADOS) throw error
    const ahora = await prisma.venue.findUnique({ where: { id: abierta.venue.id }, select: { kycStatus: true } })
    if (ahora?.kycStatus === 'REJECTED' || ahora?.kycStatus === 'NOT_SUBMITTED') throw error // no lo envió otro: lo cambió el equipo
  })
  return { estado: 'ENVIADO' }
}
