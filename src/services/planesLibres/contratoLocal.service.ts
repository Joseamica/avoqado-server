/**
 * Planes libres (B3): el ÚNICO escritor de los contratos locales (prueba, prepago, cortesía y prórroga) y de sus concesiones.
 * Diseño: «Planes libres» §3.2 (gracia), decisión 6 (prórroga sin gracia), Codex plan b1b r4 #1/#10/#11 y r5 #8.
 *
 * Se llama DENTRO de una transacción que ya tomó `tomarCandadosDelPlan` (B2); quien llama decide qué candados y en qué orden.
 * Cada escritura deja su auditoría en la misma transacción y vuelve a escribir `Venue.planTier` (lo que leen las apps viejas).
 * «Quién se queda» (`ajustarEquipoEn`, `errorDeSeleccion`) vive con el resto del equipo en `seatReconciliation.service.ts` y se
 * exporta también desde aquí. Nadie vuelve solo cuando el tope sube (rumbo B de hz:4f44541a:D13, 13-dic): la dueña los regresa.
 */
import type { ContratoLocal, Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { aPlanTierDeVenue, tierParaAppsViejas } from '@/services/billing/planOfferV2'
import { GRACIA_DIAS, planQueManda } from './planQueManda'

export { ajustarEquipoEn, errorDeSeleccion } from '@/services/dashboard/seatReconciliation.service'

export type TipoDeContratoLocal = 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA'

export interface NuevoContratoLocal {
  venueId: string
  tipo: TipoDeContratoLocal
  planId: string
  ofertaNumero: number
  featureCodes: string[]
  /** null = sin límite. */
  seatCap: number | null
  startsAt: Date
  endsAt: Date
  /** Obligatorio con PRORROGA, prohibido con los demás (r4 #10). */
  prorrogaDe?: string
  clientKey?: string
  creadoPorId?: string | null
}

/** El fin de las concesiones de un contrato: `endsAt` + GRACIA_DIAS; una PRORROGA, `endsAt` exacto (decisión 6, r4 #10). */
export function finDeLasConcesiones(c: Pick<ContratoLocal, 'tipo' | 'endsAt'>): Date {
  return c.tipo === 'PRORROGA' ? c.endsAt : new Date(c.endsAt.getTime() + GRACIA_DIAS * 86_400_000)
}

export async function crearContratoLocal(tx: Prisma.TransactionClient, c: NuevoContratoLocal): Promise<ContratoLocal> {
  if ((c.tipo === 'PRORROGA') !== !!c.prorrogaDe)
    throw new BadRequestError('Una prórroga necesita el contrato que prorroga, y sólo una prórroga lo lleva.', 'PRORROGA_SIN_ORIGEN')
  if (!(c.endsAt > c.startsAt)) throw new BadRequestError('El plan debe terminar después de empezar.', 'CONTRATO_SIN_PERIODO')
  if (c.seatCap !== null && !(Number.isInteger(c.seatCap) && c.seatCap >= 1))
    throw new BadRequestError('El tope de usuarios debe ser al menos 1.', 'CONTRATO_TOPE_INVALIDO')

  const contrato = await tx.contratoLocal.create({
    data: {
      venueId: c.venueId,
      tipo: c.tipo,
      prorrogaDe: c.prorrogaDe ?? null,
      planId: c.planId,
      ofertaNumero: c.ofertaNumero,
      featureCodes: c.featureCodes,
      seatCap: c.seatCap,
      startsAt: c.startsAt,
      endsAt: c.endsAt,
      clientKey: c.clientKey ?? null,
      creadoPorId: c.creadoPorId ?? null,
    },
  })
  const codigos = [...new Set(c.featureCodes)]
  if (codigos.length)
    await tx.capabilityGrant.createMany({
      data: codigos.map(featureCode => ({
        venueId: c.venueId,
        featureCode,
        sourceId: `local:${contrato.id}`,
        localContractId: contrato.id,
        startsAt: c.startsAt,
        endsAt: finDeLasConcesiones(contrato),
      })),
    })
  await writeLegacyActivityAuditTx(tx, {
    staffId: c.creadoPorId ?? null,
    venueId: c.venueId,
    action: 'PLAN_LOCAL_CREADO',
    entity: 'ContratoLocal',
    entityId: contrato.id,
    data: {
      tipo: c.tipo,
      planId: c.planId,
      ofertaNumero: c.ofertaNumero,
      featureCodes: codigos,
      seatCap: c.seatCap,
      startsAt: c.startsAt.toISOString(),
      endsAt: c.endsAt.toISOString(),
      ...(c.prorrogaDe ? { prorrogaDe: c.prorrogaDe } : {}),
    },
  })
  await sincronizarTierDelNegocio(tx, c.venueId, new Date(), { conContratoNuevo: true })
  return contrato
}

/**
 * Cierra el contrato en `cuando` (terminal: nada lo reabre). De sus concesiones vivas, las que ya empezaron y terminaban después
 * se recortan a `cuando` (queda el historial); las que aún no empiezan (`startsAt >= cuando`) se revocan: el CHECK
 * `endsAt > startsAt` rechazaría el recorte y revertiría el cierre (r4 #11). Un contrato ya terminado no cambia.
 * `cuando` nunca es futuro: es el ahora de quien llama. Un `cuando` futuro bajaría el plan en el acto (`endedAt`) mientras sus
 * concesiones siguen abiertas hasta entonces; para terminar más adelante se mueve el fin ({@link moverFinDelContratoLocal}).
 * `porId`: quien lo termina (actor de la auditoría).
 */
export async function terminarContratoLocal(
  tx: Prisma.TransactionClient,
  contratoId: string,
  cuando: Date,
  porId?: string | null,
): Promise<void> {
  const contrato = await tx.contratoLocal.findUnique({ where: { id: contratoId } })
  if (!contrato) throw new NotFoundError('No encontramos ese plan.', 'CONTRATO_NO_ENCONTRADO')
  const cerrado = await tx.contratoLocal.updateMany({ where: { id: contratoId, endedAt: null }, data: { endedAt: cuando } })
  if (!cerrado.count) return

  const vivas = { localContractId: contratoId, revokedAt: null }
  const recortadas = await tx.capabilityGrant.updateMany({
    where: { ...vivas, startsAt: { lt: cuando }, endsAt: { gt: cuando } },
    data: { endsAt: cuando },
  })
  const revocadas = await tx.capabilityGrant.updateMany({ where: { ...vivas, startsAt: { gte: cuando } }, data: { revokedAt: cuando } })
  await writeLegacyActivityAuditTx(tx, {
    staffId: porId ?? null,
    venueId: contrato.venueId,
    action: 'PLAN_LOCAL_TERMINADO',
    entity: 'ContratoLocal',
    entityId: contratoId,
    data: { tipo: contrato.tipo, cuando: cuando.toISOString(), recortadas: recortadas.count, revocadas: revocadas.count },
  })
  await sincronizarTierDelNegocio(tx, contrato.venueId, new Date())
}

/**
 * Mueve el fin con CAS por `revision` (409 `CONTRATO_CAMBIO`) y exige `endedAt IS NULL` (r5 #8: 409 `CONTRATO_TERMINADO`, sin tocar
 * sus concesiones; así «Extender prueba» nunca reabre una recortada). Sube `revision` y mueve el fin de sus concesiones a
 * {@link finDeLasConcesiones}. Si el nuevo fin queda en o antes de su inicio, no lo mueve: lo termina ahora. `porId`: quien lo
 * mueve (actor de la auditoría).
 */
export async function moverFinDelContratoLocal(
  tx: Prisma.TransactionClient,
  contratoId: string,
  endsAt: Date,
  revisionEsperada: number,
  porId?: string | null,
): Promise<ContratoLocal> {
  const antes = await tx.contratoLocal.findUnique({ where: { id: contratoId } })
  if (!antes) throw new NotFoundError('No encontramos ese plan.', 'CONTRATO_NO_ENCONTRADO')
  const sinPeriodo = endsAt <= antes.startsAt
  const escrito = await tx.contratoLocal.updateMany({
    where: { id: contratoId, revision: revisionEsperada, endedAt: null },
    data: sinPeriodo ? { revision: { increment: 1 } } : { endsAt, revision: { increment: 1 } },
  })
  if (!escrito.count) {
    const ahora = await tx.contratoLocal.findUnique({ where: { id: contratoId }, select: { endedAt: true } })
    if (ahora?.endedAt) throw new ConflictError('Este plan ya terminó.', 'CONTRATO_TERMINADO')
    throw new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO')
  }

  if (sinPeriodo) {
    await terminarContratoLocal(tx, contratoId, new Date(), porId)
  } else {
    await tx.capabilityGrant.updateMany({
      where: { localContractId: contratoId, revokedAt: null },
      data: { endsAt: finDeLasConcesiones({ tipo: antes.tipo, endsAt }) },
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId: porId ?? null,
      venueId: antes.venueId,
      action: 'PLAN_LOCAL_FIN_MOVIDO',
      entity: 'ContratoLocal',
      entityId: contratoId,
      data: { antes: antes.endsAt.toISOString(), despues: endsAt.toISOString(), revision: revisionEsperada + 1 },
    })
    await sincronizarTierDelNegocio(tx, antes.venueId, new Date())
  }
  const despues = await tx.contratoLocal.findUnique({ where: { id: contratoId } })
  return despues as ContratoLocal
}

/**
 * `Venue.planTier` (lo que leen las apps viejas): con un ganador LOCAL o HIBRIDO, `tierParaAppsViejas` de SUS funciones; con
 * CLASICO o NINGUNO, el tier clásico de hoy (el `baseTier` de B2). Nunca el máximo de los dos (r4 #1): con el reparto editado,
 * el tier de una fila clásica abriría en una app vieja una función que el contrato ganador no trae.
 * `conContratoNuevo` (sólo al crear uno): pone `Venue.conContratosNuevos` en la MISMA escritura (D8, parada 6 «A»): desde ahí el plan
 * del negocio lee sus contratos nuevos.
 */
export async function sincronizarTierDelNegocio(
  tx: Prisma.TransactionClient,
  venueId: string,
  ahora: Date,
  o: { conContratoNuevo?: boolean } = {},
): Promise<void> {
  const ganador = await planQueManda(venueId, ahora, tx)
  const nuevo = (ganador.fuente === 'LOCAL' || ganador.fuente === 'HIBRIDO') && ganador.featureCodes
  const tier = nuevo ? tierParaAppsViejas(ganador.featureCodes as string[]) : ganador.baseTier
  await tx.venue.update({
    where: { id: venueId },
    data: { planTier: aPlanTierDeVenue(tier), ...(o.conContratoNuevo ? { conContratosNuevos: true } : {}) },
  })
}
