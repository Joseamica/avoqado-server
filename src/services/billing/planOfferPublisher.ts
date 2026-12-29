/**
 * Planes editables (B1, Task 6): vista previa, publicar, reintentar y descartar una versión de la oferta de los planes.
 *
 * Publicar mueve los punteros juntos, en una sola transacción: el de la oferta (`PlanOfferPointer`) y las listas híbridas de sus
 * planes: en la v1, `PLAN:PRO` / `PLAN:PREMIUM`; en una v2 (Planes libres, A6), las dos de cada plan de pago (`PLAN:<id>` y
 * `PLAN:<id>:YEARLY`), todo o nada. Antes, fuera de toda transacción, prepara lo que pide Stripe: los precios que faltan
 * (`asegurarPrecioDeLaRanura`) y las publicaciones de las listas (`prepararListaDelPlan`). Si algo falla, la versión se queda
 * `PREPARING` como la pendiente, la vigente se sigue vendiendo, y se reintenta o se descarta.
 *
 * 🔴 Reglas que no se negocian aquí:
 * 1. **Ninguna llamada a Stripe con `plan-offer-publish` tomado.** Las transacciones con ese candado son cortas y sólo tocan la base.
 * 2. **El interruptor se lee con la transacción del candado** (al empezar, al reintentar y en el movimiento): apagar toma el mismo
 *    candado, así que o confirmó antes (y aquí se ve apagado) o espera a que esto termine. Apagado → 409 `PLAN_EDIT_DISABLED`.
 * 3. **Cada escritura de la preparación toca sólo su ranura** (`jsonb_set` sobre el estado ACTUAL de la fila y `status =
 *    'PREPARING'`), nunca el JSON entero leído antes: dos reintentos encimados no se borran lo que guardó el otro, y una
 *    preparación que pierde contra un descarte no escribe nada (409 `PLAN_OFFER_STALE`). Las rutas JSON salen de tablas fijas
 *    (v1) o del lugar y el id de un plan ya validado (v2: `ID_DE_PLAN`, sólo mayúsculas, dígitos y `_`), y se mandan como
 *    parámetro; nada sin validar entra al SQL.
 * 5. **Planes libres (A6): la PRIMERA v2 sólo sale con `PLANES_LIBRES_LISTOS`** (409 `PLANES_LIBRES_APAGADO`), revisado al publicar,
 *    al reintentar y en el movimiento, bajo el candado. Con una v2 ya vigente, otra v2 sale aunque esté apagado.
 * 4. **Sólo un rechazo definitivo sube el intento**, y sólo si sigue en el que se usó (CAS): un rechazo viejo no lo sube dos veces.
 *
 * No hay borrador en el SERVIDOR: se publica exactamente la `entrada` que se confirmó.
 * Dinero: centavos enteros CON IVA (excepción declarada de `critical-warnings.md`); las listas híbridas, en pesos.
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import AppError, { BadRequestError, ConflictError } from '../../errors/AppError'
import { lockProducts, priceTransaction } from '../launchCampaigns/hybridProduct'
import { finalizarListaDelPlanEn, prepararListaDelPlan, soltarListaPendienteDelPlanEn } from '../launchCampaigns/hybridListPrice.service'
import { planesEditablesPrendidos } from './interruptorPlanesEditables'
import { planOfferRenameJob } from '../../jobs/plan-offer-rename.job'
import { olvidarRepartos, TOPE_DE_VERSIONES } from '../access/repartosDeLaOferta'
import { estrenarRegistroDeDepositos } from '../depositos/depositos.service'
import {
  asegurarPrecioDeLaRanura,
  ErrorDePreparacion,
  productoDelPrecio,
  type MotivoDePreparacion,
  type RanuraDePlan,
} from './preciosDeLaVersion'
import {
  nombreDelProductoEnStripe,
  ofertaDeRespaldo,
  ofertaPorId,
  ofertaVigente,
  problemaDeRetiradas,
  ranurasQueCambian,
  tomarCandadoDeLaOferta,
  type Periodicidad,
  type PlanPagado,
} from './planOffer'
import { aV2, planDe, planDeLaOferta, planDePagoDe, type CualquierDefinicion } from './planOfferV2'
import { PLANES_LIBRES_LISTOS, TRANSFERENCIA_DEL_PLAN_LISTA } from './planesLibresListos'
import {
  cambiosEntre,
  datosDeLaLista,
  desfasada,
  esEntradaV2,
  estadoDeLaOferta,
  exigirSinCampanas,
  leerEntrada,
  listasDe,
  listasDeLasClaves,
  PLANES,
  precioDeLaRanura,
  promocionesQueRompe,
  PUNTERO_ID,
  ranurasDe,
  vistaPreviaDeLaOferta,
  type Db,
  type EstadoDeLaOferta,
  type ListaDeLaVersion,
  type RanuraDeLaVersion,
  type VistaPrevia,
} from './planOfferPreview'
import { pagadasAparteTrasPublicar, type PagadaAparte } from './planOfferImpacto'

// Lo público de la lectura vive en `planOfferPreview.ts`; se reexporta para que el publicador siga siendo la puerta de entrada.
export { estadoDeLaOferta, vistaPreviaDeLaOferta, pagadasAparteTrasPublicar }
export type { EstadoDeLaOferta, VistaPrevia }

type Etapa = 'PRECIO' | 'LISTA'
/**
 * Lo que la pantalla enseña de la última falla. En la preparación, la etapa y el motivo de Stripe; si el movimiento (paso 6) se negó,
 * `MOVIMIENTO` (o `LISTA`, si faltaban los ids de Stripe de una lista) con el CÓDIGO con que se negó.
 */
type UltimoError = { etapa: Etapa | 'MOVIMIENTO'; ranura: RanuraDePlan | null; motivo: MotivoDePreparacion | string; at: string }

/**
 * Lo que se responde cuando una escritura ya se confirmó pero el estado completo no se pudo leer después: la revisión del puntero, o
 * `revision: -1` si tampoco ésa se pudo leer (sólo en descartar; publicar y reintentar responden `estado: null`). La pantalla vuelve a
 * pedir el estado completo.
 */
export interface EstadoParcialDeLaOferta {
  /** La revisión del puntero; `-1` = tampoco se pudo leer. */
  revision: number
  pendiente: null
  parcial: true
}

/**
 * Lo que responden publicar y reintentar (`POST /publish`, `POST /pending/:versionId/retry`): la versión publicada y el estado. `estado`
 * es el parcial si el completo no se pudo leer, y `null` si ni la revisión del puntero se pudo leer. Nunca un error: ya se publicó.
 */
export interface RespuestaDePublicacion {
  publicada: { number: number; versionId: string }
  estado: EstadoDeLaOferta | EstadoParcialDeLaOferta | null
  /**
   * Task 13: quiénes ya pagan aparte lo que esta versión metió a su plan, contado DESPUÉS de publicar (cuenta también a quien compró
   * entre la vista previa y el «Publicar»). Ausente si no metió nada a ningún plan o si no se pudo contar.
   */
  pagadasAparte?: PagadaAparte[]
}

// ---------------------------------------------------------------------------------------------------------------------
// Constantes y rutas (fijas en la v1; en la v2, con el id de un plan ya validado: nunca texto libre del usuario)
// ---------------------------------------------------------------------------------------------------------------------

const CODIGO_DEL_PLAN: Record<PlanPagado, 'PLAN_PRO' | 'PLAN_PREMIUM'> = { PRO: 'PLAN_PRO', PREMIUM: 'PLAN_PREMIUM' }

/** La llave de cada ranura en `preparacion.intentos` (con `_`, no `:`): `PRO_monthly`, `BASICO_2_annual`. */
const claveDelIntento = (r: Pick<RanuraDeLaVersion, 'planId' | 'periodo'>) => `${r.planId}_${r.periodo}`
const rutaDelIntento = (r: RanuraDeLaVersion) => `{intentos,${claveDelIntento(r)}}`
/** La ruta de una lista en `hybridPublicationIds`: `{PRO}`, `{PRO:YEARLY}`. */
const rutaDeLaLista = (lista: ListaDeLaVersion) => `{${lista.clave}}`

const NOMBRE_DEL_PLAN: Record<string, string> = { PRO: 'Pro', PREMIUM: 'Premium' }
const NOMBRE_DEL_PERIODO: Record<Periodicidad, string> = { monthly: 'mensual', annual: 'anual' }

// ---------------------------------------------------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------------------------------------------------

const apagado = () =>
  new ConflictError('La edición de los planes está apagada. Préndela en «Planes» del SUPERADMIN para publicar.', 'PLAN_EDIT_DISABLED')

/** A6: la PRIMERA v2 (no hay una vigente) sólo sale con el interruptor de código prendido. */
function exigirPlanesLibres(esV2: boolean, vigente: CualquierDefinicion): void {
  if (esV2 && !PLANES_LIBRES_LISTOS && vigente.schemaVersion !== 2)
    throw new ConflictError('Los planes nuevos todavía no están listos para publicarse.', 'PLANES_LIBRES_APAGADO')
}

const hayPendiente = (pendingVersionId: string) =>
  new ConflictError(
    'Ya hay una versión de los planes publicándose. Reintenta o descarta esa antes de publicar otra.',
    'PLAN_OFFER_PENDING',
    { pendingVersionId },
  )

/** Cómo se nombra el plan de una ranura en un error: «Pro» y «Premium» como siempre; otro plan, por su nombre visible. */
const nombreDelPlan = (def: CualquierDefinicion, planId: string) => NOMBRE_DEL_PLAN[planId] ?? planDeLaOferta(def, planId).displayName

function errorDePreparacion(
  versionId: string,
  etapa: Etapa,
  motivo: MotivoDePreparacion,
  ranura?: { ranura: RanuraDePlan; periodo: Periodicidad; nombre: string },
): ConflictError {
  const que = ranura ? `el precio ${NOMBRE_DEL_PERIODO[ranura.periodo]} de ${ranura.nombre}` : 'la lista de precios de los planes'
  const salida =
    motivo === 'INCIERTO'
      ? 'Reintenta. Si se repite, descarta esta versión y vuelve a publicarla.'
      : motivo === 'RECHAZADO'
        ? 'Reintenta.'
        : 'Descarta esta versión y vuelve a publicarla.'
  return new ConflictError(
    `No pudimos preparar ${que} en Stripe. La versión vigente se sigue vendiendo. ${salida}`,
    'PLAN_OFFER_PREPARING',
    {
      versionId,
      etapa,
      ...(ranura ? { ranura: ranura.ranura } : {}),
      motivo,
    },
  )
}

// ---------------------------------------------------------------------------------------------------------------------
// Las escrituras de la preparación: una ranura a la vez, sobre la fila actual, sólo mientras siga PREPARING
// ---------------------------------------------------------------------------------------------------------------------

type FilaPendiente = {
  definition: CualquierDefinicion
  basedOnVersionId: string | null
  preparacion: Prisma.JsonValue
  hybridPublicationIds: Prisma.JsonValue
}

/** La versión, que tiene que seguir `PREPARING` (si no, 409 `PLAN_OFFER_STALE`), con su definición validada. */
async function leerPendiente(db: Db, versionId: string): Promise<FilaPendiente> {
  const fila = await db.planOfferVersion.findUnique({
    where: { id: versionId },
    select: { status: true, basedOnVersionId: true, preparacion: true, hybridPublicationIds: true },
  })
  if (!fila || fila.status !== 'PREPARING') throw desfasada({ versionId })
  const { definition } = await ofertaPorId(versionId, db)
  return {
    definition,
    basedOnVersionId: fila.basedOnVersionId,
    preparacion: fila.preparacion,
    hybridPublicationIds: fila.hybridPublicationIds,
  }
}

const intentoDe = (preparacion: Prisma.JsonValue, ranura: RanuraDeLaVersion): number => {
  const valor = (preparacion as { intentos?: Record<string, unknown> } | null)?.intentos?.[claveDelIntento(ranura)]
  return typeof valor === 'number' && Number.isInteger(valor) ? valor : 0
}

const listaLigada = (hybridPublicationIds: Prisma.JsonValue, clave: string): string | null => {
  const valor = (hybridPublicationIds as Record<string, unknown> | null)?.[clave]
  return typeof valor === 'string' && valor ? valor : null
}

/** Con qué nace una versión: el intento 0 de cada ranura y cada lista sin ligar (cada `jsonb_set` posterior encuentra a su padre). */
function preparacionInicial(def: CualquierDefinicion) {
  return {
    preparacion: { intentos: Object.fromEntries(ranurasDe(def).map(r => [claveDelIntento(r), 0])), ultimoError: null },
    // La v1 con sus dos claves de siempre, en su orden.
    hybridPublicationIds: Object.fromEntries((def.schemaVersion === 1 ? [...PLANES] : listasDe(def).map(l => l.clave)).map(c => [c, null])),
  }
}

/**
 * Las listas de una versión, por las claves con que nació su `hybridPublicationIds` (fijas desde que se creó: sólo cambian sus
 * valores). Se leen ANTES de los candados de producto para saber cuáles tomar, sin leer la definición: descartar sirve aunque esté
 * dañada. Sin claves (una fila que no existe), las de la v1.
 */
async function listasDeLaVersion(tx: Prisma.TransactionClient, versionId: string): Promise<ListaDeLaVersion[]> {
  const fila = await tx.planOfferVersion.findUnique({ where: { id: versionId }, select: { hybridPublicationIds: true } })
  const ids = fila?.hybridPublicationIds
  const claves = ids && typeof ids === 'object' && !Array.isArray(ids) ? Object.keys(ids) : []
  return listasDeLasClaves(claves.length ? claves : PLANES)
}

async function guardarPrecio(versionId: string, ranura: RanuraDeLaVersion, priceId: string): Promise<void> {
  const filas = await prisma.$executeRaw`
    UPDATE "PlanOfferVersion"
    SET "definition" = jsonb_set("definition", ${ranura.rutaDelPrecio}::text[], to_jsonb(${priceId}::text))
    WHERE "id" = ${versionId} AND "status" = 'PREPARING'`
  if (filas !== 1) throw desfasada({ versionId })
}

/** Sube el intento de la ranura SÓLO si sigue en `intento`: un rechazo viejo no lo sube otra vez. Cero filas no es error aquí. */
async function subirIntento(versionId: string, ranura: RanuraDeLaVersion, intento: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "PlanOfferVersion"
    SET "preparacion" = jsonb_set("preparacion", ${rutaDelIntento(ranura)}::text[], to_jsonb(${intento + 1}::int))
    WHERE "id" = ${versionId} AND "status" = 'PREPARING'
      AND ("preparacion"->'intentos'->>${claveDelIntento(ranura)})::int = ${intento}`
}

/** Escribe `preparacion.ultimoError` (o lo limpia con `null`) mientras la versión siga `PREPARING`; devuelve las filas tocadas. */
async function escribirUltimoError(versionId: string, error: UltimoError | null): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "PlanOfferVersion"
    SET "preparacion" = jsonb_set("preparacion", '{ultimoError}', ${JSON.stringify(error)}::jsonb)
    WHERE "id" = ${versionId} AND "status" = 'PREPARING'`
}

/** En la preparación (pasos 4 y 5): cero filas = ya no es la pendiente → 409 `PLAN_OFFER_STALE`. */
async function guardarUltimoError(versionId: string, error: UltimoError): Promise<void> {
  if ((await escribirUltimoError(versionId, error)) !== 1) throw desfasada({ versionId })
}

const hayUltimoError = (preparacion: Prisma.JsonValue) => ((preparacion as { ultimoError?: unknown } | null)?.ultimoError ?? null) !== null

/** El número de ESTA versión si ya se publicó y es la vigente: reintentarla es un éxito. La lee también la vista previa del asistente. */
export async function numeroSiEsLaVigente(versionId: string): Promise<number | null> {
  const version = await prisma.planOfferVersion.findUnique({ where: { id: versionId }, select: { status: true, number: true } })
  const puntero = await prisma.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { currentVersionId: true } })
  return version?.status === 'PUBLISHED' && puntero?.currentVersionId === versionId ? version.number : null
}

/**
 * Un doble clic: si la otra petición ya publicó ESTA versión y es la vigente, el `PLAN_OFFER_STALE` de ésta es un éxito (como el
 * doble clic de `finalizeListPublication`). Cualquier otro error, o la versión sin publicar, → `null` y el error sigue su curso.
 */
async function yaPublicada(versionId: string, error: unknown): Promise<{ number: number; versionId: string } | null> {
  if (!(error instanceof AppError && error.code === 'PLAN_OFFER_STALE')) return null
  const number = await numeroSiEsLaVigente(versionId)
  if (number === null) return null
  logger.info('[PlanOffer] la versión ya la publicó otra petición: se responde como éxito', { versionId, number })
  // La respuesta de esa otra petición pudo perderse antes de pedir el renombre: se pide aquí también (el job no corre dos a la vez).
  renombrarSinEsperar(versionId)
  return { number, versionId }
}

/**
 * Task 8: el nombre del producto de Stripe, siempre fuera de toda transacción y candado. Sin esperarlo: la respuesta no espera a
 * Stripe y, mientras converge, la puerta del checkout de «Tu plan» no abre con otro nombre. Si falla, el job lo reintenta cada minuto.
 */
function renombrarSinEsperar(versionId: string): void {
  void Promise.resolve()
    .then(() => planOfferRenameJob.runNow())
    .catch((error: unknown) =>
      logger.warn('[PlanOffer] el renombre inmediato en Stripe falló; el job lo reintenta', {
        versionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
}

// ---------------------------------------------------------------------------------------------------------------------
// Publicar, reintentar, descartar
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Publica exactamente esta `entrada` (precios SIN IVA) sobre la revisión que vio quien la confirmó: la clásica (Gratis, Pro y
 * Premium) o, A6, la de planes libres (`schemaVersion: 2`, todos los planes). Una clásica con una v2 vigente → 409
 * `EDITOR_DESACTUALIZADO`, también bajo el candado. Ver `prepararVersion` para lo que sigue después de crear la versión.
 */
export async function publicarVersion(
  entrada: unknown,
  expectedRevision: number,
  staffId: string,
): Promise<{ number: number; versionId: string }> {
  // La revisión rápida (con caché); la que manda es la de la transacción del candado, abajo.
  if (!(await planesEditablesPrendidos())) throw apagado()

  // 1. La entrada, que haya cambios, la revisión y que no haya otra pendiente.
  const esV2 = esEntradaV2(entrada)
  const vigente = await ofertaVigente()
  exigirPlanesLibres(esV2, vigente.definition)
  const armar = await leerEntrada(entrada, vigente.definition)
  const nueva = armar(vigente.definition)
  if (!cambiosEntre(vigente.definition, nueva).length)
    throw new BadRequestError('La oferta que mandaste es igual a la vigente: no hay nada que publicar.', 'PLAN_OFFER_UNCHANGED')
  const puntero = await prisma.planOfferPointer.findUnique({
    where: { id: PUNTERO_ID },
    select: { revision: true, pendingVersionId: true },
  })
  if ((puntero?.revision ?? 0) !== expectedRevision) throw desfasada()
  if (puntero?.pendingVersionId) throw hayPendiente(puntero.pendingVersionId)

  // 2. Bloqueos rápidos, sin crear nada.
  await exigirSinCampanas(prisma, vigente.definition, nueva)
  const rotas = await promocionesQueRompe(nueva)
  if (rotas.length)
    throw new ConflictError(
      'Hay promociones activas que costarían lo mismo o más que el precio mensual nuevo, o que renovarían por encima de él. Páusalas antes de publicar.',
      'HYBRID_LIST_BREAKS_PROMOTIONS',
      rotas,
    )

  // 3. La versión PREPARING y el puntero, bajo el candado de la oferta (sin Stripe).
  const versionId = await priceTransaction(async tx => {
    await tomarCandadoDeLaOferta(tx)
    if (!(await planesEditablesPrendidos({ sinCache: true, db: tx }))) throw apagado()
    const enTx = await tx.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { revision: true, pendingVersionId: true } })
    if ((enTx?.revision ?? 0) !== expectedRevision) throw desfasada()
    if (enTx?.pendingVersionId) throw hayPendiente(enTx.pendingVersionId)
    const base = await ofertaVigente(tx)
    exigirPlanesLibres(esV2, base.definition)
    exigirLugarParaOtraVersion(base.number + 1)
    // Una clásica sobre una v2 que se volvió vigente mientras esperaba el candado → 409 `EDITOR_DESACTUALIZADO` aquí.
    const definition = armar(base.definition)
    await exigirSinCampanas(tx, base.definition, definition)
    // 🔴 Los JSON nacen con todos sus objetos: cada `jsonb_set` posterior encuentra a su padre.
    const version = await tx.planOfferVersion.create({
      data: {
        status: 'PREPARING',
        definition: definition as unknown as Prisma.InputJsonValue,
        basedOnVersionId: base.versionId,
        ...preparacionInicial(definition),
        createdById: staffId,
      },
      select: { id: true },
    })
    const cas = await tx.planOfferPointer.updateMany({
      where: { id: PUNTERO_ID, revision: expectedRevision, pendingVersionId: null },
      data: { pendingVersionId: version.id, revision: { increment: 1 } },
    })
    if (cas.count !== 1) throw desfasada()
    await tx.activityLog.create({
      data: {
        staffId,
        action: 'PLAN_OFFER_PUBLISH_STARTED',
        entity: 'PlanOfferVersion',
        entityId: version.id,
        data: {
          desde: { versionId: base.versionId, number: base.number },
          cambios: cambiosEntre(base.definition, definition),
        } as unknown as Prisma.InputJsonValue,
      },
    })
    return version.id
  })
  logger.info('[PlanOffer] versión en preparación', { versionId, por: staffId })

  return prepararVersion(versionId, staffId)
}

/** Sólo se retoma o se descarta la publicación que está pendiente. */
export async function exigirPendiente(db: Pick<Prisma.TransactionClient, 'planOfferPointer'>, versionId: string): Promise<void> {
  const puntero = await db.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { pendingVersionId: true } })
  if (puntero?.pendingVersionId !== versionId) throw desfasada({ versionId })
}

/** Retoma una versión pendiente. Antes de cualquier llamada a Stripe: el interruptor y que siga siendo la pendiente. */
export async function reintentarPublicacion(versionId: string, staffId: string): Promise<{ number: number; versionId: string }> {
  try {
    await priceTransaction(async tx => {
      await tomarCandadoDeLaOferta(tx)
      if (!(await planesEditablesPrendidos({ sinCache: true, db: tx }))) throw apagado()
      await exigirPendiente(tx, versionId)
      const { definition } = await leerPendiente(tx, versionId)
      const vigente = await ofertaVigente(tx)
      exigirPlanesLibres(definition.schemaVersion === 2, vigente.definition)
      // Se creó antes de que se retirara de la venta una función que trae ella o la vigente: publicarla cambiaría lo que se vende
      // (founder, «A»: mientras la vigente traiga una retirada no sale nada).
      const retirada = problemaDeRetiradas(vigente.definition, 'vigente') ?? problemaDeRetiradas(definition, 'pendiente')
      if (retirada) throw new BadRequestError(retirada.message, 'PLAN_OFFER_INVALID', { issues: [retirada] })
    })
  } catch (error) {
    const hecho = await yaPublicada(versionId, error)
    if (hecho) return hecho
    throw error
  }
  return prepararVersion(versionId, staffId)
}

/**
 * Pasos 4 a 6, compartidos por publicar y reintentar: los precios que cambiaron, las dos listas híbridas y el movimiento.
 * Cada paso se puede repetir: lo que ya quedó guardado no se vuelve a pedir. Si otra petición publicó esta misma versión
 * mientras tanto, es un éxito (`yaPublicada`).
 */
async function prepararVersion(versionId: string, staffId: string): Promise<{ number: number; versionId: string }> {
  try {
    return await prepararVersionPasoAPaso(versionId, staffId)
  } catch (error) {
    const hecho = await yaPublicada(versionId, error)
    if (hecho) return hecho
    throw error
  }
}

async function prepararVersionPasoAPaso(versionId: string, staffId: string): Promise<{ number: number; versionId: string }> {
  const inicial = await leerPendiente(prisma, versionId)
  const base = inicial.basedOnVersionId ? (await ofertaPorId(inicial.basedOnVersionId)).definition : ofertaDeRespaldo()
  // La v1: las que cambian de precio contra su base, en su orden de siempre. La v2: las que todavía no tienen precio, en el orden
  // de los candados de sus listas.
  const def = inicial.definition
  const cambian = def.schemaVersion === 1 && base.schemaVersion === 1 ? new Set<string>(ranurasQueCambian(def, base)) : null
  const ranuras = ranurasDe(def).filter(r => (cambian ? cambian.has(r.ranura) : !precioDeLaRanura(def, r).stripePriceId))
  // Un paso que sale bien después de una falla anterior limpia `ultimoError` (una vez; cero filas aquí no importa: el siguiente
  // paso relee la fila y dice si ya no es la pendiente).
  let conErrorPrevio = hayUltimoError(inicial.preparacion)
  const salioBien = async () => {
    if (!conErrorPrevio) return
    await escribirUltimoError(versionId, null)
    conErrorPrevio = false
  }

  // 4. Los precios de Stripe que faltan, uno por ranura, fuera de toda transacción.
  const producto = await productoDeLaRanura(base, ranuras)
  for (const ranura of ranuras) {
    await prepararRanura(versionId, ranura, producto)
    await salioBien()
  }

  // 5. Las listas híbridas de sus planes, en el orden de sus candados (en la v1, PREMIUM y luego PRO).
  for (const lista of listasDe(inicial.definition)) {
    await prepararLista(versionId, lista, inicial.definition, staffId)
    await salioBien()
  }

  // 6. El movimiento.
  return moverPunteros(versionId, staffId)
}

/** El producto de Stripe de cada plan: la `Feature` activa `PLAN_PRO` / `PLAN_PREMIUM`. Sin él, 503 antes de tocar Stripe. */
async function productosDeLosPlanes(): Promise<Record<PlanPagado, string>> {
  const filas = await prisma.feature.findMany({
    where: { code: { in: PLANES.map(t => CODIGO_DEL_PLAN[t]) } },
    select: { code: true, active: true, stripeProductId: true },
    take: PLANES.length,
  })
  const de = (tier: PlanPagado) => {
    const fila = filas.find(f => f.code === CODIGO_DEL_PLAN[tier])
    if (!fila?.active || !fila.stripeProductId) {
      logger.error('🚨 planOfferPublisher: el plan no tiene un producto de Stripe activo — no se crean precios', { tier })
      throw new AppError(
        'Los planes no están disponibles por un problema nuestro de configuración. No se cobró nada.',
        503,
        true,
        'PLAN_NOT_CONFIGURED',
        { tier },
      )
    }
    return fila.stripeProductId
  }
  return { PRO: de('PRO'), PREMIUM: de('PREMIUM') }
}

type ProductoDeLaRanura = { productId: string | null; productoNuevo?: { name: string; planId: string } }
const esPlanPagado = (planId: string): planId is PlanPagado => planId === 'PRO' || planId === 'PREMIUM'

/**
 * El producto de Stripe de una ranura. Pro y Premium: el de su `Feature`, leído una vez ANTES de la primera ranura, como siempre (sin
 * él, 503 antes de tocar Stripe). Otro plan (A6): el de una ranura del mismo plan que ya tiene precio, en la fila releída o en la
 * versión base (se pregunta a Stripe por ese precio, fuera de toda transacción); si el plan todavía no tiene ninguno, Stripe lo crea
 * junto con este precio (`productoNuevo`).
 */
async function productoDeLaRanura(base: CualquierDefinicion, ranuras: RanuraDeLaVersion[]) {
  const productos = ranuras.some(r => esPlanPagado(r.planId)) ? await productosDeLosPlanes() : null
  return async (ranura: RanuraDeLaVersion, fila: FilaPendiente): Promise<ProductoDeLaRanura> => {
    if (productos && esPlanPagado(ranura.planId)) return { productId: productos[ranura.planId] }
    const conPrecio = [fila.definition, base]
      .map(d => planDe(aV2(d), ranura.planId))
      .flatMap(p => [p?.monthly?.stripePriceId, p?.annual?.stripePriceId])
      .find((id): id is string => !!id)
    if (conPrecio) return { productId: await productoDelPrecio(conPrecio, ranura.ranura) }
    const plan = planDePagoDe(fila.definition, ranura.planId)
    return {
      productId: null,
      productoNuevo: { name: plan.stripeProductName ?? nombreDelProductoEnStripe(plan.displayName), planId: ranura.planId },
    }
  }
}

async function prepararRanura(
  versionId: string,
  ranura: RanuraDeLaVersion,
  producto: (ranura: RanuraDeLaVersion, fila: FilaPendiente) => Promise<ProductoDeLaRanura>,
): Promise<void> {
  // Se relee la fila: otro reintento pudo guardar esta ranura o abrir otro intento mientras tanto.
  const fila = await leerPendiente(prisma, versionId)
  const precio = precioDeLaRanura(fila.definition, ranura)
  if (precio.stripePriceId) return
  const intento = intentoDe(fila.preparacion, ranura)
  let priceId: string
  try {
    ;({ priceId } = await asegurarPrecioDeLaRanura({
      versionId,
      ranura: ranura.ranura,
      grossCents: precio.grossCents,
      ...(await producto(ranura, fila)),
      intento,
    }))
  } catch (error) {
    // Una entrada mala (un Error simple) no se atrapa: sube tal cual.
    if (!(error instanceof ErrorDePreparacion)) throw error
    const causa = (error as { cause?: { message?: unknown; type?: unknown; requestId?: unknown } }).cause
    logger.warn('[PlanOffer] Stripe no preparó un precio de la versión', {
      versionId,
      ranura: ranura.ranura,
      intento,
      motivo: error.motivo,
      stripeCode: error.stripeCode,
      causa: causa ? { message: causa.message, type: causa.type, requestId: causa.requestId } : undefined,
    })
    // 🔴 Antes de responder: el siguiente reintento usa una llave de idempotencia nueva (sólo tras un rechazo definitivo).
    if (error.motivo === 'RECHAZADO') await subirIntento(versionId, ranura, intento)
    await guardarUltimoError(versionId, { etapa: 'PRECIO', ranura: ranura.ranura, motivo: error.motivo, at: new Date().toISOString() })
    throw errorDePreparacion(versionId, 'PRECIO', error.motivo, { ...ranura, nombre: nombreDelPlan(fila.definition, ranura.planId) })
  }
  await guardarPrecio(versionId, ranura, priceId)
}

async function prepararLista(versionId: string, lista: ListaDeLaVersion, definition: CualquierDefinicion, staffId: string): Promise<void> {
  try {
    // Task 12c: con las funciones de ESTA versión; si cambian, la lista se recompila (otra publicación, nunca se edita la publicada).
    await prepararListaDelPlan(
      lista.planId,
      datosDeLaLista(definition, lista),
      staffId,
      {
        ligada: async tx => {
          const puntero = await tx.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { pendingVersionId: true } })
          if (puntero?.pendingVersionId !== versionId) throw desfasada({ versionId })
          const fila = await tx.planOfferVersion.findUnique({
            where: { id: versionId },
            select: { status: true, hybridPublicationIds: true },
          })
          if (fila?.status !== 'PREPARING') throw desfasada({ versionId })
          return listaLigada(fila?.hybridPublicationIds ?? null, lista.clave)
        },
        ligar: async (tx, r) => {
          const filas = await tx.$executeRaw`
            UPDATE "PlanOfferVersion"
            SET "hybridPublicationIds" = jsonb_set("hybridPublicationIds", ${rutaDeLaLista(lista)}::text[], to_jsonb(${r.publicationId}::text))
            WHERE "id" = ${versionId} AND "status" = 'PREPARING'`
          if (filas !== 1) throw desfasada({ versionId })
        },
      },
      lista.interval,
    )
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'HYBRID_LIST_PREPARING')) throw error
    // La pendiente quedó ligada: el reintento vuelve a preparar esa misma publicación.
    await guardarUltimoError(versionId, { etapa: 'LISTA', ranura: null, motivo: 'INCIERTO', at: new Date().toISOString() })
    throw errorDePreparacion(versionId, 'LISTA', 'INCIERTO')
  }
}

type Ligada = { lista: ListaDeLaVersion; publicationId: string }

/** Cada lista de la versión está ligada, y la que no es la vigente de su lista ya trae sus ids de Stripe (si no, no se mueve nada). */
async function exigirListasPreparadas(
  tx: Prisma.TransactionClient,
  versionId: string,
  listas: ListaDeLaVersion[],
  hybridPublicationIds: Prisma.JsonValue,
): Promise<Ligada[]> {
  const ligadas = listas.map(lista => ({ lista, publicationId: listaLigada(hybridPublicationIds, lista.clave) }))
  if (ligadas.some(l => !l.publicationId)) throw errorDePreparacion(versionId, 'LISTA', 'INCIERTO')
  const llaves = listas.map(l => l.llave)
  const enVenta = await tx.hybridCampaign.findMany({
    where: { purpose: 'LIST', listProductKey: { in: llaves } },
    select: { listProductKey: true, currentPublicationId: true },
    take: llaves.length,
  })
  const porVender = ligadas
    .filter(l => enVenta.find(x => x.listProductKey === l.lista.llave)?.currentPublicationId !== l.publicationId)
    .map(l => l.publicationId as string)
  if (!porVender.length) return ligadas as Ligada[]
  const publicaciones = await tx.hybridOfferPublication.findMany({
    where: { id: { in: porVender } },
    select: { id: true, stripePriceId: true, stripeProductId: true },
    take: porVender.length,
  })
  const lista = (id: string) => publicaciones.find(p => p.id === id)
  if (porVender.some(id => !lista(id)?.stripePriceId || !lista(id)?.stripeProductId))
    throw errorDePreparacion(versionId, 'LISTA', 'INCIERTO')
  return ligadas as Ligada[]
}

/**
 * A6, sólo una v2: si cada lista sale en el catálogo (`listed`): las de un plan EN_VENTA sí; las de un plan OCULTO (se vende por su
 * liga) o RETIRADO, no. Sólo se tocan las que cambian. La v1 nunca lo toca (como hoy).
 */
async function marcarListadas(tx: Prisma.TransactionClient, def: CualquierDefinicion, listas: ListaDeLaVersion[]): Promise<void> {
  if (def.schemaVersion !== 2) return
  for (const listed of [true, false]) {
    const llaves = listas.filter(l => (planDeLaOferta(def, l.planId).estado === 'EN_VENTA') === listed).map(l => l.llave)
    if (llaves.length)
      await tx.hybridCampaign.updateMany({
        where: { purpose: 'LIST', listProductKey: { in: llaves }, listed: !listed },
        data: { listed, revision: { increment: 1 } },
      })
  }
}

/**
 * Paso 6. Si el movimiento se niega (apagado, desfasado, una lista sin preparar, una campaña o una promoción), la razón queda en
 * `ultimoError` DESPUÉS de que la transacción falló, sin ningún candado tomado; cero filas no importa (pudieron descartarla).
 */
async function moverPunteros(versionId: string, staffId: string): Promise<{ number: number; versionId: string }> {
  try {
    return await moverPunterosEnUnaTransaccion(versionId, staffId)
  } catch (error) {
    if (error instanceof AppError && error.code) {
      const etapa = (error.details as { etapa?: unknown } | undefined)?.etapa === 'LISTA' ? 'LISTA' : 'MOVIMIENTO'
      try {
        await escribirUltimoError(versionId, { etapa, ranura: null, motivo: error.code, at: new Date().toISOString() })
      } catch (escritura) {
        // La negativa del movimiento es lo que la persona tiene que ver; la nota es secundaria.
        logger.warn('[PlanOffer] no se pudo anotar por qué se negó el movimiento', {
          versionId,
          codigo: error.code,
          error: escritura instanceof Error ? escritura.message : String(escritura),
        })
      }
    }
    throw error
  }
}

/**
 * Codex b23 #8: el acceso lee a lo más {@link TOPE_DE_VERSIONES} versiones publicadas y pasar de ahí lo deja en 500. Se revisa al crear
 * la pendiente (antes de Stripe) y otra vez en la transacción que la numera, bajo el candado de la oferta.
 */
function exigirLugarParaOtraVersion(number: number): void {
  if (number <= TOPE_DE_VERSIONES) return
  throw new ConflictError(
    `La oferta ya tiene ${TOPE_DE_VERSIONES} versiones publicadas, el máximo. Pide a ingeniería que amplíe el límite antes de publicar otra.`,
    'PLAN_OFFER_VERSION_LIMIT',
  )
}

/** La oferta y TODAS las listas de la versión, juntas, en una transacción (todo o nada). Nada de Stripe aquí. */
async function moverPunterosEnUnaTransaccion(versionId: string, staffId: string): Promise<{ number: number; versionId: string }> {
  const hecho = await priceTransaction(async tx => {
    // 🔴 Orden fijo: el candado de la oferta y luego los de producto, ordenados (en la v1, PREMIUM y PRO).
    await tomarCandadoDeLaOferta(tx)
    const listas = await listasDeLaVersion(tx, versionId)
    await lockProducts(
      tx,
      listas.map(l => l.llave),
    )
    if (!(await planesEditablesPrendidos({ sinCache: true, db: tx }))) throw apagado()
    const fila = await leerPendiente(tx, versionId)
    const puntero = await tx.planOfferPointer.findUnique({
      where: { id: PUNTERO_ID },
      select: { currentVersionId: true, pendingVersionId: true },
    })
    if (puntero?.pendingVersionId !== versionId || (puntero?.currentVersionId ?? null) !== fila.basedOnVersionId)
      throw desfasada({ versionId })
    const vigente = await ofertaVigente(tx)
    exigirPlanesLibres(fila.definition.schemaVersion === 2, vigente.definition)
    await exigirSinCampanas(tx, vigente.definition, fila.definition)
    // Planes libres C2 (Astra 4, Fallo #10): la primera v2 estrena el registro de depósitos en ESTA transacción; con pedidos SPEI de
    // antes, 409 y nada se activa. Con la marca ya puesta no hace nada. B (founder, 20-dic): sólo con la transferencia prendida; si
    // no, la v2 se publica sin estreno y la dueña paga sólo con tarjeta.
    if (fila.definition.schemaVersion === 2 && TRANSFERENCIA_DEL_PLAN_LISTA) await estrenarRegistroDeDepositos(tx, staffId)
    const sinPrecio = ranurasDe(fila.definition).find(r => !precioDeLaRanura(fila.definition, r).stripePriceId)
    if (sinPrecio)
      throw errorDePreparacion(versionId, 'PRECIO', 'INCIERTO', { ...sinPrecio, nombre: nombreDelPlan(fila.definition, sinPrecio.planId) })
    const ligadas = await exigirListasPreparadas(tx, versionId, listas, fila.hybridPublicationIds)
    for (const { lista, publicationId } of ligadas) await finalizarListaDelPlanEn(tx, lista.planId, publicationId, staffId, lista.interval)
    await marcarListadas(tx, fila.definition, listas)

    const number = vigente.number + 1
    exigirLugarParaOtraVersion(number)
    const publicada = await tx.planOfferVersion.updateMany({
      where: { id: versionId, status: 'PREPARING' },
      data: { status: 'PUBLISHED', number, publishedAt: new Date(), publishedById: staffId },
    })
    if (publicada.count !== 1) throw desfasada({ versionId })
    if (fila.basedOnVersionId)
      await tx.planOfferVersion.updateMany({ where: { id: fila.basedOnVersionId, status: 'PUBLISHED' }, data: { status: 'SUPERSEDED' } })
    const movido = await tx.planOfferPointer.updateMany({
      where: { id: PUNTERO_ID, currentVersionId: fila.basedOnVersionId, pendingVersionId: versionId },
      data: { currentVersionId: versionId, pendingVersionId: null, revision: { increment: 1 } },
    })
    if (movido.count !== 1) throw desfasada({ versionId })
    await tx.activityLog.create({
      data: {
        staffId,
        action: 'PLAN_OFFER_PUBLISHED',
        entity: 'PlanOfferVersion',
        entityId: versionId,
        data: {
          desde: { versionId: vigente.versionId, number: vigente.number },
          hasta: { versionId, number },
          cambios: cambiosEntre(vigente.definition, fila.definition),
        } as unknown as Prisma.InputJsonValue,
      },
    })
    return { number, versionId }
  })
  // Después del commit: el acceso de este proceso ve la versión nueva en la siguiente lectura (los demás, en ≤30 s).
  olvidarRepartos()
  logger.info('[PlanOffer] versión publicada', { ...hecho, por: staffId })
  renombrarSinEsperar(versionId)
  return hecho
}

/**
 * Descarta la versión pendiente: queda `DISCARDED` (sin número), el puntero sin pendiente y sus listas híbridas pendientes
 * sueltas. No toca la vigente ni Stripe, y no pide el interruptor (es la salida de una publicación atorada).
 */
export async function descartarPublicacion(versionId: string, staffId: string): Promise<EstadoDeLaOferta | EstadoParcialDeLaOferta> {
  await priceTransaction(async tx => {
    await tomarCandadoDeLaOferta(tx)
    const listas = await listasDeLaVersion(tx, versionId)
    await lockProducts(
      tx,
      listas.map(l => l.llave),
    )
    // Después de los candados: lo que una preparación alcanzó a ligar ya está aquí.
    await exigirPendiente(tx, versionId)
    const fila = await tx.planOfferVersion.findUnique({ where: { id: versionId }, select: { hybridPublicationIds: true } })
    const descartada = await tx.planOfferVersion.updateMany({
      where: { id: versionId, status: 'PREPARING' },
      data: { status: 'DISCARDED', discardedAt: new Date(), discardedById: staffId },
    })
    if (descartada.count !== 1) throw desfasada({ versionId })
    const soltado = await tx.planOfferPointer.updateMany({
      where: { id: PUNTERO_ID, pendingVersionId: versionId },
      data: { pendingVersionId: null, revision: { increment: 1 } },
    })
    if (soltado.count !== 1) throw desfasada({ versionId })
    // Todas las listas que la versión alcanzó a ligar (en una v2, las de cada plan y periodo).
    for (const lista of listas) {
      const ligada = listaLigada(fila?.hybridPublicationIds ?? null, lista.clave)
      if (ligada) await soltarListaPendienteDelPlanEn(tx, lista.planId, ligada, lista.interval)
    }
    await tx.activityLog.create({
      data: {
        staffId,
        action: 'PLAN_OFFER_DISCARDED',
        entity: 'PlanOfferVersion',
        entityId: versionId,
        data: { versionId, hybridPublicationIds: fila?.hybridPublicationIds ?? null } as unknown as Prisma.InputJsonValue,
      },
    })
  })
  logger.info('[PlanOffer] versión descartada', { versionId, por: staffId })
  return (await estadoDespuesDeConfirmar('se descartó la versión', versionId)) ?? { revision: -1, pendiente: null, parcial: true }
}

/**
 * El estado completo de la oferta para responder después de una escritura YA confirmada (publicar, reintentar, descartar). No puede
 * fallar: si el estado no se puede leer, se avisa en el log y se responde el mínimo con la revisión del puntero
 * (`{ revision, pendiente: null, parcial: true }`); si tampoco ésa se puede leer (la base no contesta), `null`. La pantalla vuelve a
 * pedir el estado completo.
 */
export async function estadoDespuesDeConfirmar(
  accion: string,
  versionId: string,
): Promise<EstadoDeLaOferta | EstadoParcialDeLaOferta | null> {
  const mensaje = (error: unknown) => (error instanceof Error ? error.message : String(error))
  try {
    return await estadoDeLaOferta()
  } catch (error) {
    logger.warn(`[PlanOffer] ${accion}, pero no se pudo leer el estado de la oferta`, { versionId, error: mensaje(error) })
  }
  try {
    const puntero = await prisma.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { revision: true } })
    return { revision: puntero?.revision ?? 0, pendiente: null, parcial: true }
  } catch (error) {
    logger.warn(`[PlanOffer] ${accion}; tampoco se pudo leer la revisión de la oferta`, { versionId, error: mensaje(error) })
    return null
  }
}
