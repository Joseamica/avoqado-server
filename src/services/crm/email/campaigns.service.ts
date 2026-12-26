/**
 * Las campañas masivas del CRM (spec 2026-10-30 §5.6, fase 2): crear desde una plantilla, editar en BORRADOR, ver a cuántos
 * les llega, mandarse la prueba, confirmar y encolar, y cancelar.
 *
 * 🔴 Lo que no se negocia:
 *  - Nunca sale un contenido que no se probó ni se confirmó. «Envíame una prueba» deja la huella de ESA versión
 *    (`testSentHash`) y la vista previa firma contenido + público + conteo + las PERSONAS contadas (`conjuntoHash`; token de
 *    15 min); el encolado revisa todo con la fila de la campaña BLOQUEADA, así que una edición que llega a la vez espera y
 *    luego ya no la encuentra en BORRADOR (o el envío encuentra el contenido cambiado, o a otras personas, y da 409).
 *  - El encolado es UNA transacción: o quedan la campaña en ENVIANDO y TODAS sus deliveries, o nada. El remitente nunca ve
 *    una campaña a medias.
 */
import { createHash, createHmac, timingSafeEqual } from 'crypto'
import type { Prisma } from '@prisma/client'
import { ACCESS_TOKEN_SECRET } from '../../../config/env'
import { BadRequestError, ConflictError, NotFoundError } from '../../../errors/AppError'
import { audienciaSchema, type Audiencia } from '../../../schemas/crm.schema'
import prisma from '../../../utils/prismaClient'
import { logAction } from '../../dashboard/activity-log.service'
import { campanasPausadasPorCupo } from '../../email/resendQuota'
import type { BloqueCampana } from '../../marketing/campaignBlocks'
import { ponerAlDiaLasFotos } from '../../planesLibres/conciliadorDelTier.service'
import type { CrmAccess } from '../access.service'
import { erasedEmailsTx, MARGEN_DE_LA_LAPIDA_MS, MOTIVO_PERSONA_ELIMINADA } from '../erase.service'
import { contarAudiencia, paginaDeDestinatarios, personasNoElegibles, recorrerAudiencia } from './audience.service'
import { PUDO_SALIR_EN_UN_INTENTO_ANTERIOR } from './campaignSender.service'
import { assertSinVariablesDesconocidas, contentHash, enviarPrueba } from './templates.service'
import { MOTIVO_FUERA_DE_LA_LISTA } from './testAllowlist'

export type EstadoDeCampana = 'BORRADOR' | 'ENVIANDO' | 'ENVIADA' | 'CANCELADA'

const DEFAULT_PAGE = 50
const MAX_PAGE = 100

const CAMPAIGN_SELECT = {
  id: true,
  name: true,
  templateId: true,
  subject: true,
  blocks: true,
  audience: true,
  status: true,
  testSentHash: true,
  total: true,
  createdById: true,
  enqueuedAt: true,
  finishedAt: true,
  cancelledAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CrmCampaignSelect

type Fila = Prisma.CrmCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>

const notFound = () => new NotFoundError('Esa campaña no existe', 'CRM_CAMPANA_NOT_FOUND')
const yaSeManda = () => new ConflictError('La campaña ya se está mandando', 'CRM_CAMPANA_NO_EDITABLE')

/** Por qué una campaña que no está en BORRADOR ya no se edita ni se manda. */
function noEditable(status: string): ConflictError {
  if (status === 'ENVIADA') return new ConflictError('La campaña ya se mandó', 'CRM_CAMPANA_NO_EDITABLE')
  if (status === 'CANCELADA') return new ConflictError('La campaña está cancelada', 'CRM_CAMPANA_NO_EDITABLE')
  return yaSeManda()
}

const bloquesDe = (fila: { blocks: Prisma.JsonValue }) => fila.blocks as unknown as BloqueCampana[]

// ── Cómo se guarda el público (plan B, tarea 4; rediseño tras Codex r2, Familia 2) ──────────────────────────────────────
// Sin personas sueltas, la fila es la de siempre (`{ segmentos }`): la misma huella y el mismo token que antes del despliegue. Con
// personas quitadas o agregadas, la fila es `{ v: 2, publicos, excluir, incluir }`, SIN la llave `segmentos`: el `audienciaSchema` de un
// SERVIDOR viejo la exige («Elige a quién le mandas»), así que tras una reversa no cuenta, no firma y no le manda a nadie que se quitó.

const esV2 = (raw: Prisma.JsonValue): raw is Prisma.JsonObject =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw) && raw.v === 2

/** El público guardado, en cualquiera de las dos formas, o null si el JSON no es un público. Nunca truena. */
function leerPublico(raw: Prisma.JsonValue): Audiencia | null {
  const forma = esV2(raw) ? { segmentos: raw.publicos, excluir: raw.excluir, incluir: raw.incluir } : raw
  const parsed = audienciaSchema.safeParse(forma)
  return parsed.success ? parsed.data : null
}

/** La fila que se guarda: la de hoy sin personas sueltas; la v2 (que un SERVIDOR viejo no puede leer) con ellas. */
function formaGuardada(audiencia: Audiencia): Prisma.InputJsonValue {
  const excluir = audiencia.excluir ?? []
  const incluir = audiencia.incluir ?? []
  const forma =
    excluir.length || incluir.length ? { v: 2, publicos: audiencia.segmentos, excluir, incluir } : { segmentos: audiencia.segmentos }
  return forma as unknown as Prisma.InputJsonValue
}

/** El público guardado, para contar y mandar. Un borrador sin públicos es válido (cuenta 0); sólo un JSON corrupto truena. */
function audienciaDe(raw: Prisma.JsonValue): Audiencia {
  const publico = leerPublico(raw)
  if (!publico) throw new BadRequestError('Elige a quién le mandas', 'CRM_CAMPANA_SIN_PUBLICO')
  return publico
}

/** La huella del público: zod devuelve las llaves en el orden del esquema, así que el mismo público da la misma huella. */
const audienceHash = (audiencia: Audiencia) => createHash('sha256').update(JSON.stringify(audiencia)).digest('hex')

/**
 * La huella del público GUARDADO (`huellaPublico` en la vista; la pantalla la devuelve como `basePublico` al guardarlo). Sin personas
 * sueltas es el `audienceHash` de hoy. Un JSON corrupto también la tiene.
 */
function huellaDelPublico(raw: Prisma.JsonValue): string {
  const publico = leerPublico(raw)
  return publico ? audienceHash(publico) : createHash('sha256').update(JSON.stringify(raw)).digest('hex')
}

/**
 * La huella de la VERSIÓN que se ve: contenido + público (H3, Codex código r2). La vista la entrega y la pantalla la devuelve al
 * pedir la vista previa; si alguien cambió la campaña mientras tanto, no se firma nada. Un borrador sin público también la tiene.
 */
function huellaDe(fila: { subject: string; blocks: Prisma.JsonValue; audience: Prisma.JsonValue }): string {
  return createHash('sha256')
    .update(`${contentHash(fila.subject, bloquesDe(fila))}:${huellaDelPublico(fila.audience)}`)
    .digest('hex')
}

// ── El token de confirmación (mismo patrón que `marketing/campaignConfirmToken.ts`) ─────────────────────────────────────
// Llave derivada de ACCESS_TOKEN_SECRET con una etiqueta PROPIA (un token de otro carril nunca vale aquí), cuerpo en base64url
// y firma HMAC-SHA256 comparada en tiempo constante. No se guarda nada: se firma y se verifica al vuelo.

const CONFIRM_KEY_LABEL = 'avoqado-crm-campaign-confirm-v1'
/** Lo que dura una vista previa antes de exigir que se vuelva a revisar. */
const VIGENCIA_MS = 15 * 60 * 1000

interface Confirmacion {
  v: 1
  campaignId: string
  contentHash: string
  audienceHash: string
  total: number
  /**
   * Las personas que se contaron (sha256 de sus correos, ya sin bajas, en el orden del recorrido): mismo total con otra gente no es lo
   * que se confirmó (Codex r1 #5). Ausente en un token firmado antes del despliegue: ése se valida como antes (dura 15 min).
   */
  conjuntoHash?: string
  exp: number
}

const llave = () => createHmac('sha256', ACCESS_TOKEN_SECRET).update(CONFIRM_KEY_LABEL).digest()
const firma = (cuerpo: string) => createHmac('sha256', llave()).update(cuerpo).digest('base64url')

function firmarConfirmacion(p: Omit<Confirmacion, 'v'>): string {
  const cuerpo = Buffer.from(JSON.stringify({ v: 1, ...p })).toString('base64url')
  return `${cuerpo}.${firma(cuerpo)}`
}

/** El contenido del token, o null si está alterado, mal formado o es de otro propósito. */
function leerConfirmacion(token: string): Confirmacion | null {
  const punto = token.indexOf('.')
  if (punto <= 0 || punto === token.length - 1) return null
  const cuerpo = token.slice(0, punto)
  const recibida = Buffer.from(token.slice(punto + 1))
  const esperada = Buffer.from(firma(cuerpo))
  if (recibida.length !== esperada.length || !timingSafeEqual(recibida, esperada)) return null
  try {
    const p = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf-8')) as Confirmacion
    const forma =
      p?.v === 1 &&
      typeof p.campaignId === 'string' &&
      typeof p.contentHash === 'string' &&
      typeof p.audienceHash === 'string' &&
      Number.isInteger(p.total) &&
      (p.conjuntoHash === undefined || typeof p.conjuntoHash === 'string') &&
      typeof p.exp === 'number'
    return forma ? p : null
  } catch {
    return null
  }
}

// ── Leer ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Cuántas deliveries hay en cada estado, de varias campañas en UNA consulta. */
async function contadoresDe(ids: string[]): Promise<Map<string, Record<string, number>>> {
  const porCampana = new Map<string, Record<string, number>>()
  if (!ids.length) return porCampana
  const grupos = await prisma.crmCampaignDelivery.groupBy({
    by: ['campaignId', 'status'],
    where: { campaignId: { in: ids } },
    _count: { _all: true },
  })
  for (const g of grupos) {
    const cuenta = porCampana.get(g.campaignId) ?? {}
    cuenta[g.status] = g._count._all
    porCampana.set(g.campaignId, cuenta)
  }
  return porCampana
}

/**
 * Lo que ve la pantalla: sin la huella cruda de la prueba, con «¿ya te mandaste la prueba de esta versión?», los contadores, si la
 * campaña espera al cupo de Resend (`pausadaPorCupo`, campo nuevo y opcional: hasta las 18:00 de CDMX, cuando Resend reinicia su día;
 * sólo si sigue enviando) y la `huella` de esta versión (campo nuevo y opcional) para atar la vista previa a lo que se ve.
 *
 * El público (plan B, tarea 4): `publico` (nuevo) siempre con sus tres llaves, en el orden en que se guardó, y `huellaPublico` (nuevo),
 * que la pantalla nueva manda como `basePublico` al guardarlo. `audience` se queda para la pantalla vieja: el JSON de hoy en una fila sin
 * personas sueltas; en una fila v2, `{ segmentos: [] }` (ve «sin público», no puede mandar y, si guarda, recibe 409 PANTALLA_VIEJA).
 */
function vista(fila: Fila, contadores: Record<string, number> = {}) {
  const { testSentHash, ...resto } = fila
  const publico = leerPublico(fila.audience)
  return {
    ...resto,
    audience: esV2(fila.audience) ? { segmentos: [] } : fila.audience,
    publico: { segmentos: publico?.segmentos ?? [], excluir: publico?.excluir ?? [], incluir: publico?.incluir ?? [] },
    huellaPublico: huellaDelPublico(fila.audience),
    pruebaVigente: testSentHash === contentHash(fila.subject, bloquesDe(fila)),
    contadores,
    pausadaPorCupo: fila.status === 'ENVIANDO' && campanasPausadasPorCupo(),
    huella: huellaDe(fila),
  }
}

export interface ListCampaignsQuery {
  cursor?: string
  limit?: number
  status?: EstadoDeCampana
}

export async function listCampaigns(q: ListCampaignsQuery = {}) {
  const limit = Math.min(Math.max(q.limit ?? DEFAULT_PAGE, 1), MAX_PAGE)
  const where: Prisma.CrmCampaignWhereInput = q.status ? { status: q.status } : {}
  const [found, total] = await Promise.all([
    prisma.crmCampaign.findMany({
      where,
      select: CAMPAIGN_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // Una de más dice si hay página siguiente.
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    }),
    prisma.crmCampaign.count({ where }),
  ])
  const rows = found.slice(0, limit)
  const contadores = await contadoresDe(rows.map(r => r.id))
  return {
    rows: rows.map(r => vista(r, contadores.get(r.id))),
    nextCursor: found.length > limit ? rows[rows.length - 1].id : null,
    total,
  }
}

export interface ListRecipientsQuery {
  cursor?: string
  limit?: number
  q?: string
}

const MOTIVO_DE_PUBLICO = { PROSPECTOS: 'PROSPECTO', CLIENTES: 'CLIENTE', USUARIOS: 'USUARIO', AGREGADOS: 'AGREGADO' } as const

const topeDePagina = (limit: number | undefined) =>
  Math.min(Math.max(Math.trunc(Number.isFinite(limit) ? (limit as number) : DEFAULT_PAGE), 1), MAX_PAGE)

const cursorDe = (correo: string) => Buffer.from(correo).toString('base64url')

/** El cursor es el correo en base64url; uno que no hace el viaje de ida y vuelta (o no es un correo) es 400. */
function leerCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined
  const correo = Buffer.from(cursor, 'base64url').toString('utf8')
  if (!correo || correo.includes('\u0000') || !correo.includes('@') || cursorDe(correo) !== cursor) {
    throw new BadRequestError('La página pedida no es válida', 'CRM_CURSOR_INVALIDO')
  }
  return correo
}

/**
 * «Ver quiénes»: a quién le llega un BORRADOR, una consulta por página (tope 100 impuesto aquí) y SIN total: la pantalla usa el
 * «Le llega a N» que ya tiene. Sólo lo que la pantalla enseña (correo, nombre, negocio, por qué le llega y su cuenta).
 */
export async function listRecipients(id: string, q: ListRecipientsQuery = {}) {
  const fila = await prisma.crmCampaign.findUnique({ where: { id }, select: { status: true, audience: true } })
  if (!fila) throw notFound()
  if (fila.status !== 'BORRADOR') throw noEditable(fila.status)
  const limit = topeDePagina(q.limit)
  const desde = leerCursor(q.cursor)
  const { filas, siguiente } = await paginaDeDestinatarios(audienciaDe(fila.audience), { desde, limit, buscar: q.q })
  return {
    rows: filas.map(d => ({
      email: d.email,
      nombre: d.name ?? null,
      negocio: d.vars.negocio ?? null,
      motivo: MOTIVO_DE_PUBLICO[d.publico],
      accountId: d.accountId ?? null,
    })),
    nextCursor: siguiente === null ? null : cursorDe(siguiente),
    hasMore: siguiente !== null,
  }
}

export interface ListDeliveriesQuery {
  /** Los tres contadores en los que a alguien no le llegó, o no se sabe. */
  estado: 'FALLIDO' | 'OMITIDO' | 'DESCONOCIDO'
  cursor?: string
  limit?: number
}

const POR_QUE_SE_OMITIO: Record<string, string> = {
  BAJA: 'Se dio de baja de los correos de Avoqado',
  REBOTE: 'Su correo ya había rebotado antes',
  QUEJA: 'Nos marcó como spam antes',
  'campaña cancelada': 'La campaña se canceló antes de mandarle',
  [MOTIVO_FUERA_DE_LA_LISTA]: 'Fuera de la lista de prueba',
}

/** Lo que guardaron el remitente (`campaignSender`) y el aviso de Resend (`campaignWebhook`), dicho para quien vende. */
function porQueNoLlego(estado: ListDeliveriesQuery['estado'], d: { skipReason: string | null; lastError: string | null }): string {
  if (estado === 'OMITIDO') return POR_QUE_SE_OMITIO[d.skipReason ?? ''] ?? d.skipReason ?? 'No se le mandó'
  if (estado === 'DESCONOCIDO') {
    const motivo = (d.lastError ?? 'No hubo respuesta del servicio de correo').replace(/^No sabemos si salió: /, '')
    return motivo.charAt(0).toUpperCase() + motivo.slice(1)
  }
  // Los dos primeros los frena Avoqado antes de llamar al servicio de correo (`emailService.sendEmailWithResult`).
  if (d.lastError === 'UNDELIVERABLE_RECIPIENT') return 'No se mandó: esa dirección está mal escrita o no puede recibir correo'
  if (d.lastError === 'NEGOCIO_DEMO') return 'No se mandó: es de un negocio de demostración'
  if (d.lastError?.startsWith('Rebote permanente')) return 'Rebotó: esa dirección no existe o no acepta correos'
  if (d.lastError?.startsWith('Resend lo suprimió')) return 'No se mandó: ese correo ya había rebotado o nos marcó como spam'
  if (d.lastError === 'Resend no pudo mandarlo') return 'El servicio de correo no pudo mandarlo'
  return `El servicio de correo lo rechazó${d.lastError ? ` (${d.lastError})` : ''}`
}

/**
 * A quién no le llegó una campaña ya encolada, y por qué: una página (tope 100 impuesto aquí) por correo, sin total (la pantalla usa
 * sus contadores). Quien se eliminó del CRM (D7) desde que se leyó el público sale sin nombre, negocio ni correo; por eso el cursor es
 * el id de la entrega y no su correo, que viajaría en la respuesta y en la dirección de la página siguiente.
 */
export async function listDeliveries(id: string, q: ListDeliveriesQuery) {
  const campaign = await prisma.crmCampaign.findUnique({ where: { id }, select: { enqueuedAt: true } })
  if (!campaign) throw notFound()
  const ultima = q.cursor
    ? await prisma.crmCampaignDelivery.findFirst({ where: { id: q.cursor, campaignId: id }, select: { email: true } })
    : undefined
  if (ultima === null) throw new BadRequestError('La página pedida no es válida', 'CRM_CURSOR_INVALIDO')
  const limit = topeDePagina(q.limit)
  const found = await prisma.crmCampaignDelivery.findMany({
    where: { campaignId: id, status: q.estado, ...(ultima ? { email: { gt: ultima.email } } : {}) },
    select: { id: true, email: true, name: true, vars: true, accountId: true, skipReason: true, lastError: true },
    orderBy: { email: 'asc' },
    // Una de más dice si hay página siguiente.
    take: limit + 1,
  })
  const filas = found.slice(0, limit)
  const cuentas = [...new Set(filas.flatMap(d => d.accountId ?? []))]
  const [eliminados, vivas] = await Promise.all([
    erasedEmailsTx(
      prisma,
      filas.map(d => d.email),
      campaign.enqueuedAt ? new Date(campaign.enqueuedAt.getTime() - MARGEN_DE_LA_LAPIDA_MS) : undefined,
    ),
    cuentas.length ? prisma.crmAccount.findMany({ where: { id: { in: cuentas } }, select: { id: true }, take: cuentas.length }) : [],
  ])
  // Sólo «Eliminar» borra una cuenta: si ya no existe, la persona se eliminó (igual que `fueEliminada` en el remitente).
  const existe = new Set(vivas.map(c => c.id))
  return {
    rows: filas.map(d => {
      if (d.skipReason === MOTIVO_PERSONA_ELIMINADA || eliminados.has(d.email) || (d.accountId && !existe.has(d.accountId))) {
        return { email: null, nombre: null, negocio: null, motivo: 'Se eliminó del CRM' }
      }
      return {
        email: d.email,
        nombre: d.name,
        negocio: (d.vars as { negocio?: string } | null)?.negocio ?? null,
        motivo: porQueNoLlego(q.estado, d),
      }
    }),
    nextCursor: found.length > limit ? filas[filas.length - 1].id : null,
    hasMore: found.length > limit,
  }
}

export async function getCampaign(id: string) {
  const fila = await prisma.crmCampaign.findUnique({ where: { id }, select: CAMPAIGN_SELECT })
  if (!fila) throw notFound()
  return vista(fila, (await contadoresDe([id])).get(id))
}

// ── Escribir el BORRADOR ──────────────────────────────────────────────────────────────────────────────────────────────

/** Copia el asunto y los bloques de la plantilla: editar la plantilla después no cambia la campaña. */
export async function createCampaign(actor: CrmAccess, input: { name: string; templateId: string }) {
  const template = await prisma.crmEmailTemplate.findUnique({ where: { id: input.templateId }, select: { subject: true, blocks: true } })
  if (!template) throw new NotFoundError('Esa plantilla no existe', 'CRM_PLANTILLA_NOT_FOUND')
  const fila = await prisma.crmCampaign.create({
    data: {
      name: input.name,
      templateId: input.templateId,
      subject: template.subject,
      blocks: template.blocks as Prisma.InputJsonValue,
      audience: { segmentos: [] },
      createdById: actor.staffId,
    },
    select: CAMPAIGN_SELECT,
  })
  void logAction({
    staffId: actor.staffId,
    venueId: null,
    action: 'CRM_CAMPAIGN_CREATED',
    entity: 'CrmCampaign',
    entityId: fila.id,
    data: { name: fila.name, templateId: input.templateId },
  })
  return vista(fila)
}

type CambiosDeCampana = { name?: string; subject?: string; blocks?: BloqueCampana[]; audience?: Audiencia }

/**
 * ¿Se puede guardar este público sobre el guardado? (con la fila ya bloqueada).
 *  - Con `basePublico` (pantalla nueva): si el público guardado ya no es el que leyó, 409 CAMBIO: nadie pisa en silencio lo que otro
 *    quitó o agregó.
 *  - Sin él (pantalla vieja): si lo guardado tiene personas sueltas que esa pantalla no conoce, 409 PANTALLA_VIEJA; si no, reemplaza
 *    como siempre.
 *  - Sólo los correos NUEVOS de `incluir` pasan por la revisión de quién se puede agregar. Quitar o regresar a alguien nunca.
 */
async function revisarPublico(db: Prisma.TransactionClient, guardadoRaw: Prisma.JsonValue, nuevo: Audiencia, basePublico?: string) {
  const guardado = leerPublico(guardadoRaw)
  if (basePublico !== undefined) {
    if (huellaDelPublico(guardadoRaw) !== basePublico) {
      throw new ConflictError(
        'Alguien cambió a quién le llega esta campaña mientras la editabas. Ya te enseñamos la versión nueva: revísala y vuelve a hacer tu cambio.',
        'CRM_CAMPANA_CAMBIO',
      )
    }
  } else if (guardado?.excluir?.length || guardado?.incluir?.length) {
    throw new ConflictError(
      'Recarga la página: esta campaña tiene personas quitadas o agregadas que esta pantalla no conoce',
      'CRM_CAMPANA_PANTALLA_VIEJA',
    )
  }
  const yaEstaban = new Set(guardado?.incluir ?? [])
  const correos = await personasNoElegibles(
    (nuevo.incluir ?? []).filter(correo => !yaEstaban.has(correo)),
    db,
  )
  if (correos.length) {
    throw new BadRequestError(
      'Estas personas no se pueden agregar: no aceptaron recibir correos, se dieron de baja o ya no están en el CRM',
      'CRM_CAMPANA_PERSONA_SIN_PERMISO',
      { correos },
    )
  }
}

/** Revisa y escribe los cambios de un BORRADOR con `db` (la transacción con la fila bloqueada, si cambia el público). */
async function escribirCambios(db: Prisma.TransactionClient, id: string, cambios: CambiosDeCampana, basePublico?: string) {
  const antes = await db.crmCampaign.findUnique({ where: { id }, select: { status: true, subject: true, blocks: true, audience: true } })
  if (!antes) throw notFound()
  if (antes.status !== 'BORRADOR') throw noEditable(antes.status)
  if (cambios.subject !== undefined || cambios.blocks !== undefined) {
    assertSinVariablesDesconocidas(cambios.subject ?? antes.subject, cambios.blocks ?? bloquesDe(antes))
  }
  if (cambios.audience !== undefined) await revisarPublico(db, antes.audience, cambios.audience, basePublico)

  const { count } = await db.crmCampaign.updateMany({
    where: { id, status: 'BORRADOR' },
    data: {
      ...(cambios.name !== undefined ? { name: cambios.name } : {}),
      ...(cambios.subject !== undefined ? { subject: cambios.subject } : {}),
      ...(cambios.blocks !== undefined ? { blocks: cambios.blocks as unknown as Prisma.InputJsonValue } : {}),
      ...(cambios.audience !== undefined ? { audience: formaGuardada(cambios.audience) } : {}),
    },
  })
  if (!count) throw yaSeManda()
}

/**
 * Sólo en BORRADOR, con un CAS: si la campaña ya se encoló (aunque sea un instante antes), 409 y no se toca nada. Si cambia el público,
 * todo corre en UNA transacción con la fila bloqueada (el candado de `enqueueCampaign`): leer, comparar con `basePublico`, revisar a
 * los agregados y escribir, sin que otro PATCH ni un envío se metan en medio. `basePublico` = la `huellaPublico` que leyó la pantalla.
 */
export async function updateCampaign(actor: CrmAccess, id: string, input: CambiosDeCampana & { basePublico?: string }) {
  const { basePublico, ...cambios } = input
  if (cambios.audience === undefined) {
    // Sólo contenido: el CAS de siempre. La prueba y el contenido nunca cambian el público, así que no chocan con `basePublico`.
    await escribirCambios(prisma, id, cambios)
  } else {
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "CrmCampaign" WHERE "id" = ${id} FOR UPDATE`
        await escribirCambios(tx, id, cambios, basePublico)
      },
      // Puede esperar el candado detrás de un envío que encola miles: el mismo plazo que él, para contestar 409 y no un error.
      { timeout: 120_000 },
    )
  }
  void logAction({
    staffId: actor.staffId,
    venueId: null,
    action: 'CRM_CAMPAIGN_UPDATED',
    entity: 'CrmCampaign',
    entityId: id,
    // Qué llaves cambiaron: nunca los correos de las personas quitadas o agregadas (D1).
    data: { cambios: Object.keys(cambios) },
  })
  return getCampaign(id)
}

// ── Vista previa, prueba, envío y cancelación ────────────────────────────────────────────────────────────────────────

const llevaGratis = (audience: Prisma.JsonValue): boolean =>
  (leerPublico(audience)?.segmentos ?? []).some(s => s.tipo === 'CLIENTES' && !!s.planes?.includes('GRATIS'))

/**
 * Planes libres B4: «Gratis» no se decide con fotos de hace unos minutos, o quien acaba de contratar recibiría «hoy usas el plan
 * gratuito». Los demás públicos leen la foto como esté. Contesta si le tocó.
 */
async function alDiaSiLlevaGratis(audience: Prisma.JsonValue): Promise<boolean> {
  if (!llevaGratis(audience)) return false
  await ponerAlDiaLasFotos()
  return true
}

/**
 * A cuántos les llega ahora mismo, por público, cuántos se quedan fuera por baja, y el token para confirmar ESTO. Con `huella` (la de
 * la versión que pinta la pantalla), si la campaña ya cambió: 409 y no se firma nada. Sin ella (la pantalla vieja), igual que antes.
 * Con 0 personas no se firma: `token: null` (el campo sigue; el encolado también rechaza sin destinatarios). El token también firma a
 * QUIÉNES se contó (`conjuntoHash`), que no sale en la respuesta ni cambia la `huella`.
 */
export async function previewSend(_actor: CrmAccess, id: string, huella?: string) {
  const fila = await prisma.crmCampaign.findUnique({ where: { id }, select: { status: true, subject: true, blocks: true, audience: true } })
  if (!fila) throw notFound()
  if (fila.status !== 'BORRADOR') throw noEditable(fila.status)
  if (huella !== undefined && huella !== huellaDe(fila)) {
    throw new ConflictError(
      'Alguien cambió esta campaña mientras la veías. Ya te enseñamos la versión nueva: revísala y vuelve a confirmar.',
      'CRM_CAMPANA_CAMBIO',
    )
  }
  const audiencia = audienciaDe(fila.audience)
  await alDiaSiLlevaGratis(fila.audience)
  const { total, porSegmento, bloqueados, conjuntoHash } = await contarAudiencia(audiencia)
  const token =
    total > 0
      ? firmarConfirmacion({
          campaignId: id,
          contentHash: contentHash(fila.subject, bloquesDe(fila)),
          audienceHash: audienceHash(audiencia),
          total,
          conjuntoHash,
          exp: Date.now() + VIGENCIA_MS,
        })
      : null
  // `huella` (campo nuevo): la versión que se contó y se firmó. La pantalla sólo deja mandar si es la que enseña, así un
  // SERVIDOR viejo (que no la manda ni la revisa) nunca confirma una versión distinta (H3, Codex código r4).
  return { total, porSegmento, bloqueados, token, huella: huellaDe(fila) }
}

/**
 * «Envíame una prueba» con el contenido de la campaña. 🔴 Sólo una prueba que SALIÓ (`ok: true`) habilita el envío: una
 * omitida por la lista de prueba o rechazada por Resend no escribe la huella.
 */
export async function sendCampaignTest(actor: CrmAccess, id: string, opciones: { destinoStaffId?: string } = {}) {
  const fila = await prisma.crmCampaign.findUnique({ where: { id }, select: { subject: true, blocks: true } })
  if (!fila) throw notFound()
  const { resultado, llave } = await enviarPrueba(actor, {
    subject: fila.subject,
    blocks: bloquesDe(fila),
    destinoStaffId: opciones.destinoStaffId,
  })
  if (resultado.ok) {
    // La huella de lo que se probó, no de lo que haya ahora: si alguien editó mientras tanto, la nueva versión pide su prueba.
    await prisma.crmCampaign.updateMany({ where: { id }, data: { testSentHash: contentHash(fila.subject, bloquesDe(fila)) } })
    // Una repetida no deja otra bitácora (la primera sigue contando); la llave y el «para» no llevan correos.
    if (!resultado.repetida) {
      void logAction({
        staffId: actor.staffId,
        venueId: null,
        action: 'CRM_CAMPAIGN_TEST_SENT',
        entity: 'CrmCampaign',
        entityId: id,
        data: { para: opciones.destinoStaffId ?? actor.staffId, llave },
      })
    }
  }
  return resultado
}

/**
 * Confirma y encola. Todo en una transacción interactiva, con la fila de la campaña bloqueada ANTES de validar:
 * estado → token → prueba de esta versión → BORRADOR a ENVIANDO → deliveries en lotes de 1,000 → total.
 */
export async function enqueueCampaign(actor: CrmAccess, id: string, token: string): Promise<{ total: number }> {
  // Fuera de la transacción: la pasada tarda segundos y no debe tener bloqueada la campaña. Todo se vuelve a leer bajo el candado.
  const previa = await prisma.crmCampaign.findUnique({ where: { id }, select: { status: true, audience: true } })
  const alDia = previa?.status === 'BORRADOR' && (await alDiaSiLlevaGratis(previa.audience))

  const total = await prisma.$transaction(
    async tx => {
      // 0. El candado primero: una edición o un segundo envío que llegan a la vez esperan aquí, y luego ya no la encuentran en
      //    BORRADOR o encuentran el contenido cambiado.
      await tx.$queryRaw`SELECT "id" FROM "CrmCampaign" WHERE "id" = ${id} FOR UPDATE`
      const fila = await tx.crmCampaign.findUnique({ where: { id }, select: CAMPAIGN_SELECT })
      if (!fila) throw notFound()
      if (fila.status !== 'BORRADOR') throw noEditable(fila.status)

      const confirmacion = leerConfirmacion(token)
      if (!confirmacion || confirmacion.campaignId !== id) {
        throw new BadRequestError('La confirmación no es válida: vuelve a revisar la campaña', 'CRM_CAMPANA_CONFIRMACION_INVALIDA')
      }
      if (Date.now() > confirmacion.exp) {
        throw new ConflictError('La vista previa venció: revísala y confirma otra vez', 'CRM_CAMPANA_CONFIRMACION_VENCIDA')
      }
      const audiencia = audienciaDe(fila.audience)
      const hash = contentHash(fila.subject, bloquesDe(fila))
      // También cambió si lleva «Gratis» y la lectura de antes del candado no: su huella puede coincidir (la pasaron a otro plan y la
      // regresaron), pero las fotos no se pusieron al día para esta confirmación (Codex P5 r4 #3).
      const sinPonerAlDia = llevaGratis(fila.audience) && !alDia
      if (confirmacion.contentHash !== hash || confirmacion.audienceHash !== audienceHash(audiencia) || sinPonerAlDia) {
        throw new ConflictError('La campaña cambió desde la vista previa: revísala y confirma otra vez', 'CRM_CAMPANA_CAMBIO')
      }
      if (fila.testSentHash !== hash) throw new ConflictError('Mándate la prueba de esta versión antes', 'CRM_CAMPANA_SIN_PRUEBA')
      const confirmado = confirmacion.total
      if (confirmado <= 0) throw new ConflictError('No hay a quién mandarle esta campaña', 'CRM_CAMPANA_SIN_DESTINATARIOS')

      // 1. BORRADOR → ENVIANDO. Bajo el candado no puede fallar; se deja el CAS por si alguien reordena estos pasos.
      const { count } = await tx.crmCampaign.updateMany({
        where: { id, status: 'BORRADOR' },
        data: { status: 'ENVIANDO', enqueuedAt: new Date() },
      })
      if (!count) throw yaSeManda()

      // 2. Las deliveries, por lote (recorrerAudiencia ya junta repetidos y quita bloqueados; `skipDuplicates` es la segunda capa).
      // ponytail: una transacción alcanza hasta ~50 mil destinatarios; más allá, un estado PREPARANDO reanudable.
      let creadas = 0
      const { conjuntoHash } = await recorrerAudiencia(audiencia, async lote => {
        const { count: n } = await tx.crmCampaignDelivery.createMany({
          data: lote.map(d => ({
            campaignId: id,
            email: d.email,
            name: d.name ?? null,
            reason: d.reason,
            reasonVenueName: d.reasonVenueName ?? null,
            vars: d.vars as Prisma.InputJsonValue,
            accountId: d.accountId ?? null,
          })),
          skipDuplicates: true,
        })
        creadas += n
      })

      // Más de los que se confirmaron: se deshace todo, con el código de siempre.
      if (creadas > confirmado) {
        throw new ConflictError(
          `El público creció (${confirmado} → ${creadas}): revísalo y confirma otra vez`,
          'CRM_CAMPANA_PUBLICO_CRECIO',
          {
            confirmado,
            actual: creadas,
          },
        )
      }
      if (creadas === 0) throw new ConflictError('No hay a quién mandarle esta campaña', 'CRM_CAMPANA_SIN_DESTINATARIOS')
      // Las mismas cuántas no son las mismas personas (Codex r1 #5): si salió alguien y entró otro, o alguien se dio de baja, lo que
      // sale ya no es lo que se confirmó. Se deshace todo. Un token de antes del despliegue (sin `conjuntoHash`) sigue como antes.
      if (confirmacion.conjuntoHash !== undefined && confirmacion.conjuntoHash !== conjuntoHash) {
        throw new ConflictError('El público cambió: revisa otra vez', 'CRM_CAMPANA_PUBLICO_CAMBIO', { confirmado, actual: creadas })
      }

      // 3. El total.
      await tx.crmCampaign.update({ where: { id }, data: { total: creadas } })
      return creadas
    },
    { timeout: 120_000 },
  )

  void logAction({
    staffId: actor.staffId,
    venueId: null,
    action: 'CRM_CAMPAIGN_ENQUEUED',
    entity: 'CrmCampaign',
    entityId: id,
    data: { total },
  })
  return { total }
}

/**
 * Lo que nunca se reclamó queda OMITIDO «campaña cancelada»; lo que esperaba otro intento, DESCONOCIDO (pudo haber salido); lo que ya
 * está en manos del remitente lo revisa él al borde.
 */
export async function cancelCampaign(actor: CrmAccess, id: string) {
  const omitidas = await prisma.$transaction(async tx => {
    const { count } = await tx.crmCampaign.updateMany({
      where: { id, status: { in: ['BORRADOR', 'ENVIANDO'] } },
      data: { status: 'CANCELADA', cancelledAt: new Date() },
    })
    if (!count) {
      const actual = await tx.crmCampaign.findUnique({ where: { id }, select: { status: true } })
      if (!actual) throw notFound()
      throw new ConflictError(
        actual.status === 'CANCELADA' ? 'La campaña ya estaba cancelada' : 'La campaña ya se mandó: no se puede cancelar',
        'CRM_CAMPANA_TERMINADA',
      )
    }
    const { count: n } = await tx.crmCampaignDelivery.updateMany({
      where: { campaignId: id, status: 'PENDIENTE' },
      data: { status: 'OMITIDO', skipReason: 'campaña cancelada', nextAttemptAt: null },
    })
    // Una REINTENTO ya tuvo un intento que pudo llegar a Resend (su respuesta se perdió): no es «omitida», es «no sabemos».
    const { count: inciertas } = await tx.crmCampaignDelivery.updateMany({
      where: { campaignId: id, status: 'REINTENTO' },
      data: {
        status: 'DESCONOCIDO',
        skipReason: 'campaña cancelada',
        lastError: PUDO_SALIR_EN_UN_INTENTO_ANTERIOR,
        nextAttemptAt: null,
      },
    })
    return n + inciertas
  })
  void logAction({
    staffId: actor.staffId,
    venueId: null,
    action: 'CRM_CAMPAIGN_CANCELLED',
    entity: 'CrmCampaign',
    entityId: id,
    data: { omitidas },
  })
  return getCampaign(id)
}
