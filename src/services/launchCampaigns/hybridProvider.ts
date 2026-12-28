import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import logger from '@/config/logger'

export function hybridHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, child) =>
    child && typeof child === 'object' && !Array.isArray(child)
      ? Object.fromEntries(
          Object.keys(child)
            .sort()
            .map(key => [key, child[key]]),
        )
      : child,
  )
  return createHash('sha256').update(canonical).digest('hex')
}

const unknownResult = () =>
  new ConflictError(
    'Aún no pudimos confirmar el resultado en Stripe. Conservamos el mismo intento; no vuelvas a comprar.',
    'HYBRID_PROVIDER_UNKNOWN',
  )

/** Callers certify customer, metadata and amounts in perform/recover before returning a provider object. */
export async function recordedStripeWrite<P extends object, T extends { id: string }>(
  purchaseId: string,
  step: string,
  request: P,
  perform: (saved: P, idempotencyKey: string, limite: number) => Promise<T>,
  recover: (providerId: string | null) => Promise<T | null>,
  // Una que no crea nada (cancelar): repetirla no duplica, así que no se rinde al pasar la ventana.
  sinVentana = false,
): Promise<T> {
  const requestHash = hybridHash(request)
  const operation = await prisma.hybridBillingOperation.upsert({
    where: { purchaseId_step: { purchaseId, step } },
    create: { purchaseId, step, request: JSON.parse(JSON.stringify(request)) as Prisma.InputJsonValue, requestHash },
    update: {},
  })
  if (operation.requestHash !== requestHash)
    throw new ConflictError('La solicitud cambió respecto del intento guardado.', 'HYBRID_REQUEST_CHANGED')
  try {
    const recovered = await recover(operation.providerId)
    if (recovered) {
      await prisma.hybridBillingOperation.update({
        where: { id: operation.id },
        data: { status: 'OBSERVED', providerId: recovered.id, lastIssue: null },
      })
      return recovered
    }
    // Stripe retains keys for at least 24 hours. A one-hour margin also covers slow calls and clock skew.
    const limite = operation.createdAt.getTime() + VENTANA_PARA_CREAR_MS
    if (operation.providerId || (!sinVentana && Date.now() >= limite)) throw unknownResult()
    const observed = await perform(operation.request as P, `hybrid:${operation.id}`, limite)
    await prisma.hybridBillingOperation.update({
      where: { id: operation.id },
      data: { status: 'OBSERVED', providerId: observed.id, lastIssue: null },
    })
    return observed
  } catch (error) {
    // Never store bearer links, provider response bodies or credentials in the journal.
    await prisma.hybridBillingOperation.update({
      where: { id: operation.id },
      data: { status: 'UNKNOWN', lastIssue: 'STRIPE_RESULT_UNCONFIRMED' },
    })
    throw Object.assign(unknownResult(), { cause: error })
  }
}

/**
 * Ola r7 (A, Codex b1e r5 #1): una operación cuyo resultado ya se observó en Stripe y que no llama a nada (el `CANCEL_AT_CUT` de una
 * suscripción que Stripe ya canceló), escrita con la tx de quien la observa: nace junto con lo que protege. Si ya estaba (otro paso la
 * anotó, o quedó en UNKNOWN), pasa a OBSERVED; con otra solicitud guardada no la toca.
 */
export async function anotarObservada(
  tx: Prisma.TransactionClient,
  purchaseId: string,
  step: string,
  request: object,
  providerId: string,
): Promise<void> {
  const requestHash = hybridHash(request)
  const creada = await tx.hybridBillingOperation.createMany({
    data: [
      {
        purchaseId,
        step,
        request: JSON.parse(JSON.stringify(request)) as Prisma.InputJsonValue,
        requestHash,
        status: 'OBSERVED',
        providerId,
      },
    ],
    skipDuplicates: true,
  })
  const movida = await tx.hybridBillingOperation.updateMany({
    where: {
      purchaseId,
      step,
      requestHash,
      OR: [{ status: { not: 'OBSERVED' } }, { providerId: { not: providerId } }, { providerId: null }],
    },
    data: { status: 'OBSERVED', providerId, lastIssue: null },
  })
  // Ola r7 (ronda 1, M5): con otra solicitud guardada no se toca, pero queda a la vista.
  if (creada.count || movida.count) return
  const guardada = await tx.hybridBillingOperation.findUnique({
    where: { purchaseId_step: { purchaseId, step } },
    select: { requestHash: true },
  })
  if (guardada && guardada.requestHash !== requestHash)
    logger.warn('Compra híbrida: la operación observada ya tiene otra solicitud guardada; no se toca', { purchaseId, step, providerId })
}

/** Una baja («Quitar tarjeta») que Avoqado empezó en Stripe y no terminó. Su paso dice su contrato y su revisión: con eso se retoma. */
export const bajaAMedias = (db: Prisma.TransactionClient, purchaseId: string) =>
  db.hybridBillingOperation.findFirst({
    where: {
      purchaseId,
      resultHash: null,
      OR: [{ step: { startsWith: 'SCHEDULE_CONFIGURE:' } }, { step: { startsWith: 'SCHEDULE_CANCEL_CREATE:' } }],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { step: true },
  })

/**
 * Stripe guarda una llave de idempotencia al menos 24 h. `recordedStripeWrite` sólo escribe con ella las primeras 23 h, y quien
 * llama vuelve a mirar `limite` justo antes del POST (Codex r1 #1: la revisión previa puede tardar). La hora de más cubre la
 * llamada en vuelo (15 s, sin reintentos): pasadas 24 h, una operación anotada que no dejó nada en Stripe ya no puede crear nada.
 */
const VENTANA_PARA_CREAR_MS = 23 * 3600000
export const VENTANA_DE_LA_LLAVE_MS = 24 * 3600000

/**
 * Las suscripciones del cliente que son de este intento: las que traen su `hybridPurchaseId` y, con `desde`, también cualquiera
 * creada mientras su llave podía escribir (de `desde` a 24 h después), aunque le hayan cambiado la marca en Stripe (Codex r1 #2).
 */
export async function suscripcionesDelIntento(customerId: string, purchaseId: string, desde?: Date): Promise<string[]> {
  const matches: string[] = []
  const enLaVentana = (ms: number) => !!desde && ms >= desde.getTime() && ms <= desde.getTime() + VENTANA_DE_LA_LLAVE_MS + 120000
  let after: string | undefined
  let count = 0
  const deadline = Date.now() + 45000
  do {
    if (Date.now() > deadline) throw new ConflictError('No pudimos revisar los intentos previos a tiempo.')
    const page = await stripe.subscriptions.list(
      { customer: customerId, status: 'all', limit: 100, ...(after ? { starting_after: after } : {}) },
      STRIPE_DENTRO_DEL_CANDADO,
    )
    count += page.data.length
    matches.push(
      ...page.data.filter(sub => sub.metadata?.hybridPurchaseId === purchaseId || enLaVentana(sub.created * 1000)).map(sub => sub.id),
    )
    if (count > 1000 || matches.length > 1) throw new ConflictError('El intento requiere revisión antes de continuar.')
    after = page.has_more ? page.data.at(-1)?.id : undefined
    if (page.has_more && !after) throw new ConflictError('No pudimos revisar todos los intentos anteriores.')
  } while (after)
  return matches
}

/**
 * Task 24 (Codex b23 r4 #1): una operación anotada sin id de Stripe, pasada su ventana, y sin ninguna suscripción del intento en
 * Stripe: nunca se cobró ni se podrá cobrar, así que el intento puede vencerse y liberar su lugar de campaña.
 */
export async function operacionSinNadaEnStripe(
  customerId: string | null,
  purchaseId: string,
  operation: { providerId: string | null; createdAt: Date } | null,
): Promise<boolean> {
  if (!customerId || !operation || operation.providerId) return false
  if (!(operation.createdAt <= new Date(Date.now() - VENTANA_DE_LA_LLAVE_MS))) return false
  // Desde 5 s antes de anotarla (Stripe fecha en segundos y los relojes no son idénticos), para no confundir un plan contratado
  // justo antes (Codex r2 #2). Cualquier duda (Stripe no contesta, más de una, más de 1000) deja todo como estaba: no se libera
  // nada y el dueño ve el aviso de siempre (Codex r1 #3).
  try {
    return (await suscripcionesDelIntento(customerId, purchaseId, new Date(operation.createdAt.getTime() - 5000))).length === 0
  } catch {
    return false
  }
}
