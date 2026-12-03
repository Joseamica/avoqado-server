import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'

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
  perform: (saved: P, idempotencyKey: string) => Promise<T>,
  recover: (providerId: string | null) => Promise<T | null>,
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
    if (operation.providerId || Date.now() - operation.createdAt.getTime() >= 23 * 3600000) throw unknownResult()
    const observed = await perform(operation.request as P, `hybrid:${operation.id}`)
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
 * Stripe guarda una llave de idempotencia al menos 24 h y `recordedStripeWrite` sólo crea con ella las primeras 23 h; la hora de
 * más cubre las llamadas en vuelo. Pasada esta ventana, una operación anotada que no dejó nada en Stripe ya no puede crear nada.
 */
export const VENTANA_DE_LA_LLAVE_MS = 24 * 3600000

/** Las suscripciones de Stripe de este intento (por su `hybridPurchaseId`), revisando todas las del cliente. */
export async function suscripcionesDelIntento(customerId: string, purchaseId: string): Promise<string[]> {
  const matches: string[] = []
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
    matches.push(...page.data.filter(sub => sub.metadata?.hybridPurchaseId === purchaseId).map(sub => sub.id))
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
  return (await suscripcionesDelIntento(customerId, purchaseId)).length === 0
}
