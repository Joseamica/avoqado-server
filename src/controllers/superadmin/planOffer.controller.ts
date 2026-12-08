/**
 * Planes editables B1 (Task 9): la oferta de los planes desde el SUPERADMIN, en /api/v1/superadmin/plan-offer. Hereda el token y el
 * rol SUPERADMIN del router padre (`superadmin.routes.ts`).
 *
 * Delgado a propósito: `zod` revisa sólo la FORMA de cada cuerpo (estricta, mensajes en español) y un error de forma responde 400
 * `PLAN_OFFER_INVALID` con `details.issues` ANTES de llamar al servicio. Las reglas (la oferta, el interruptor, los destinatarios) son
 * de los servicios, y sus errores pasan tal cual (`{ message, code, details }`) por el manejador global.
 *
 * Con el interruptor apagado (todo B1), lo que escribe responde 409 `PLAN_EDIT_DISABLED`, salvo descartar, el interruptor (que en B1
 * responde 409 `PLAN_EDIT_PREREQUISITE`) y los destinatarios.
 */
import { z } from 'zod'
import { asyncHandler } from '@/utils/asyncHandler'
import { BadRequestError } from '@/errors/AppError'
import { planOfferInput } from '@/services/billing/planOffer'
import {
  descartarPublicacion,
  estadoDeLaOferta,
  estadoDespuesDeConfirmar,
  pagadasAparteTrasPublicar,
  publicarVersion,
  reintentarPublicacion,
  vistaPreviaDeLaOferta,
  type RespuestaDePublicacion,
} from '@/services/billing/planOfferPublisher'
import { apagarPlanesEditables, estadoDelInterruptor, prenderPlanesEditables } from '@/services/billing/interruptorPlanesEditables'
import { setDestinatariosDelAlta } from '@/services/superadmin/platformSettings.service'
import { versionesConResultados } from '@/services/billing/planOfferVersionsReport'

const errorMap: z.ZodErrorMap = () => ({ message: 'Falta este dato o no tiene el formato esperado.' })
const NO_ADMITIDO = 'Trae un campo que no se conoce.'

// Planes libres (A6): una entrada con `schemaVersion: 2` (todos los planes). Aquí sólo que sea un objeto; su forma completa, con las
// rutas por id del plan (`planes.<id>.<campo>`), la revisa el servicio (`validarEntradaV2`), con el mismo 400 `PLAN_OFFER_INVALID`.
const entradaV2 = z.object({ schemaVersion: z.literal(2) }, { errorMap }).passthrough()
/** La forma de la `entrada` según lo que dice ser: la de planes libres o la clásica (sin `schemaVersion`), como siempre. */
const entradaDe = (body: unknown) =>
  (body as { entrada?: { schemaVersion?: unknown } | null } | null)?.entrada?.schemaVersion === 2 ? entradaV2 : planOfferInput

const cuerpoDeLaVistaPrevia = (body: unknown) => z.object({ entrada: entradaDe(body) }, { errorMap }).strict(NO_ADMITIDO)
const cuerpoDePublicar = (body: unknown) =>
  z
    .object(
      {
        entrada: entradaDe(body),
        // La revisión del puntero que vio quien confirmó (0 = todavía sin versiones).
        expectedRevision: z.number({ errorMap }).int('La revisión debe ser un número entero.').min(0, 'La revisión no puede ser negativa.'),
      },
      { errorMap },
    )
    .strict(NO_ADMITIDO)
const cuerpoVacio = z.object({}, { errorMap }).strict(NO_ADMITIDO)
const cuerpoDelInterruptor = z.object({ prendido: z.boolean({ errorMap }) }, { errorMap }).strict(NO_ADMITIDO)
// Sólo la forma (y un techo para no recorrer una lista enorme): recortar, minúsculas, repetidos, el tope de 10 y que cada uno sea un
// correo los decide el servicio.
const cuerpoDeLosDestinatarios = z
  .object({ correos: z.array(z.string({ errorMap }), { errorMap }).max(100, 'Son demasiados correos.') }, { errorMap })
  .strict(NO_ADMITIDO)
// La página de «Versiones» (de 10): un entero de 1 en adelante; sin `page`, la 1. El techo sólo evita un salto absurdo.
const consultaDeVersiones = z.object(
  {
    page: z.coerce
      .number({ errorMap })
      .int('La página debe ser un número entero.')
      .min(1, 'La página empieza en 1.')
      .max(100_000, 'La página es demasiado grande.')
      .default(1),
  },
  { errorMap },
)
const parametrosDeLaPendiente = z.object(
  { versionId: z.string({ errorMap }).cuid('El identificador de la versión no es válido.') },
  { errorMap },
)

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    throw new BadRequestError(
      `Revisa lo que mandaste: ${issues.map(i => (i.path ? `${i.path}: ` : '') + i.message).join(' ')}`,
      'PLAN_OFFER_INVALID',
      { issues },
    )
  }
  return result.data
}

/** `GET /` — la vigente (con la entrada que llena el editor), la pendiente, el interruptor y los destinatarios. */
export const estado = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await estadoDeLaOferta() })
})

/** `GET /versions?page=N` — B3: cada versión publicada (10 por página), cuántos se registraron mientras regía y dónde están hoy. */
export const versiones = asyncHandler(async (req, res) => {
  const { page } = parse(consultaDeVersiones, req.query)
  res.json({ success: true, data: await versionesConResultados({ page }) })
})

/** `POST /preview` — lo que publicar haría con esta `entrada`. No escribe. */
export const vistaPrevia = asyncHandler(async (req, res) => {
  const { entrada } = parse(cuerpoDeLaVistaPrevia(req.body), req.body)
  res.json({ success: true, data: await vistaPreviaDeLaOferta(entrada) })
})

/**
 * La respuesta de publicar y reintentar, ya confirmados: nunca un error. `estado` es el completo, el parcial si no se pudo leer, o
 * `null` si ni la revisión del puntero se pudo leer (`RespuestaDePublicacion`). `pagadasAparte` (Task 13), recalculado con la versión
 * que quedó vigente; ninguno de los dos lanza.
 */
async function respuestaDePublicacion(publicada: RespuestaDePublicacion['publicada'], accion: string): Promise<RespuestaDePublicacion> {
  const [estado, pagadasAparte] = await Promise.all([
    estadoDespuesDeConfirmar(accion, publicada.versionId),
    // No lanza ni tarda más de 8 s (su propio plazo); el `catch` es para no depender de eso: ya se publicó.
    pagadasAparteTrasPublicar(publicada.number).catch(() => undefined),
  ])
  return { publicada, estado, ...(pagadasAparte ? { pagadasAparte } : {}) }
}

/** `POST /publish` — publica exactamente esta `entrada` sobre `expectedRevision` (no hay borrador en el SERVIDOR). */
export const publicar = asyncHandler(async (req, res) => {
  const { entrada, expectedRevision } = parse(cuerpoDePublicar(req.body), req.body)
  const publicada = await publicarVersion(entrada, expectedRevision, req.authContext!.userId)
  res.json({ success: true, data: await respuestaDePublicacion(publicada, 'se publicó la versión') })
})

/** `POST /pending/:versionId/retry` — retoma ESA versión pendiente; responde como publicar. */
export const reintentar = asyncHandler(async (req, res) => {
  const { versionId } = parse(parametrosDeLaPendiente, req.params)
  parse(cuerpoVacio, req.body ?? {})
  const publicada = await reintentarPublicacion(versionId, req.authContext!.userId)
  res.json({ success: true, data: await respuestaDePublicacion(publicada, 'se reintentó la publicación') })
})

/** `POST /pending/:versionId/discard` — descarta ESA versión pendiente (también con el interruptor apagado). */
export const descartar = asyncHandler(async (req, res) => {
  const { versionId } = parse(parametrosDeLaPendiente, req.params)
  parse(cuerpoVacio, req.body ?? {})
  // El estado completo o, si no se pudo leer después del descarte, el parcial (`revision: -1` si ni la revisión se pudo leer): tal cual.
  res.json({ success: true, data: await descartarPublicacion(versionId, req.authContext!.userId) })
})

/** `POST /interruptor` — prende (en B1: 409 `PLAN_EDIT_PREREQUISITE` con `faltan`) o apaga; responde el estado del interruptor. */
export const interruptor = asyncHandler(async (req, res) => {
  const { prendido } = parse(cuerpoDelInterruptor, req.body)
  if (prendido) await prenderPlanesEditables(req.authContext!.userId)
  else await apagarPlanesEditables(req.authContext!.userId)
  res.json({ success: true, data: await estadoDelInterruptor() })
})

/** `PUT /recipients` — reemplaza los destinatarios de los avisos internos; responde la lista guardada (normalizada). */
export const destinatarios = asyncHandler(async (req, res) => {
  const { correos } = parse(cuerpoDeLosDestinatarios, req.body)
  res.json({ success: true, data: { correos: await setDestinatariosDelAlta(correos, req.authContext!.userId) } })
})
