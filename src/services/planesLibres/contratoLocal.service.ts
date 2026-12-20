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
import { formatInTimeZone } from 'date-fns-tz'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { bajarLoAplicado } from '@/services/depositos/depositos.service'
import { zonaValida } from '@/utils/datetime'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'
import { registrarAvisoDelDia } from './avisosDelPlan.service'
import { GRACIA_DIAS, planQueManda, tierDeLasAppsViejas, type PlanQueManda } from './planQueManda'
import type { Cotizacion } from './pagoManual/cotizacion'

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
  /** C1 (r7 #10): «quién se queda» si el tope de este contrato recorta; se aplica una sola vez ({@link seleccionPorAplicar}). */
  keepStaffVenueIds?: string[]
}

/** El fin de las concesiones de un contrato: `endsAt` + GRACIA_DIAS; una PRORROGA, `endsAt` exacto (decisión 6, r4 #10). */
export function finDeLasConcesiones(c: Pick<ContratoLocal, 'tipo' | 'endsAt'>): Date {
  return c.tipo === 'PRORROGA' ? c.endsAt : new Date(c.endsAt.getTime() + GRACIA_DIAS * 86_400_000)
}

/** Codex C r5: el 409 de alargar un PREPAGO (lo lee el FOUNDER en el SUPERADMIN). Lo dicen `corregirFin`, antes de Stripe, y el escritor. */
export const prepagoNoSeAlarga = () =>
  new ConflictError('Un plan pagado no se alarga: para dar días de más, da una cortesía.', 'PREPAGO_NO_SE_ALARGA')

export async function crearContratoLocal(tx: Prisma.TransactionClient, c: NuevoContratoLocal): Promise<ContratoLocal> {
  if ((c.tipo === 'PRORROGA') !== !!c.prorrogaDe)
    throw new BadRequestError('Una prórroga necesita el contrato que prorroga, y sólo una prórroga lo lleva.', 'PRORROGA_SIN_ORIGEN')
  if (!(c.endsAt > c.startsAt)) throw new BadRequestError('El plan debe terminar después de empezar.', 'CONTRATO_SIN_PERIODO')
  if (c.seatCap !== null && !(Number.isInteger(c.seatCap) && c.seatCap >= 1))
    throw new BadRequestError('El tope de usuarios debe ser al menos 1.', 'CONTRATO_TOPE_INVALIDO')
  await exigirDiasLibres(tx, c.venueId, c.tipo, c.startsAt, c.endsAt)

  const ahora = new Date()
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
      ...(c.keepStaffVenueIds?.length ? { keepStaffVenueIds: c.keepStaffVenueIds } : {}),
      // Uno que ya empezó se sincroniza aquí mismo (abajo); uno futuro queda pendiente para el barrido (Codex b1d r4 #3).
      inicioProcesadoEn: c.startsAt <= ahora ? ahora : null,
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
  await recalcularElPlan(tx, c.venueId, ahora, { conContratoNuevo: true })
  return contrato
}

/**
 * Ola 6 (Codex b1d r6): lo que hace cada escritor del contrato al final, en SU transacción (bajo los candados de quien lo llama) y con UN
 * reloj leído después de tomarlos: el tier que leen las apps viejas y el aviso del día de lo que ahora vence (sólo lo registra; lo manda el
 * reintento de 5 min). Si cualquiera de los dos falla, la transacción entera se deshace. El barrido no pasa por aquí: escribe el tier una
 * vez por negocio y registra su PASO_A_GRATIS (`barrido.service`).
 */
async function recalcularElPlan(tx: Prisma.TransactionClient, venueId: string, ahora: Date, o: { conContratoNuevo?: boolean } = {}) {
  await sincronizarTierDelNegocio(tx, venueId, ahora, o)
  await registrarAvisoDelDia(venueId, ahora, tx)
}

/**
 * Cierra el contrato en `cuando` (terminal: nada lo reabre). De sus concesiones vivas, las que ya empezaron y terminaban después
 * se recortan a `cuando` (queda el historial); las que aún no empiezan (`startsAt >= cuando`) se revocan: el CHECK
 * `endsAt > startsAt` rechazaría el recorte y revertiría el cierre (r4 #11). Un contrato ya terminado no cambia.
 * `cuando` nunca es futuro: es el ahora de quien llama. Un `cuando` futuro bajaría el plan en el acto (`endedAt`) mientras sus
 * concesiones siguen abiertas hasta entonces; para terminar más adelante se mueve el fin ({@link moverFinDelContratoLocal}).
 * `porId`: quien lo termina (actor de la auditoría). `sinTier`: no vuelve a escribir `Venue.planTier` ni registra el aviso del día; sólo
 * el barrido, que escribe el tier una vez por negocio después de terminar los suyos (Codex b1d r4 #3). Una corrección a mano lo
 * sincroniza en el acto ({@link recalcularElPlan}).
 */
export async function terminarContratoLocal(
  tx: Prisma.TransactionClient,
  contratoId: string,
  cuando: Date,
  porId?: string | null,
  o: { sinTier?: boolean } = {},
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
  if (!o.sinTier) await recalcularElPlan(tx, contrato.venueId, new Date())
}

/**
 * Mueve el fin con CAS por `revision` (409 `CONTRATO_CAMBIO`) y exige `endedAt IS NULL` (r5 #8: 409 `CONTRATO_TERMINADO`, sin tocar
 * sus concesiones; así «Extender prueba» nunca reabre una recortada). Sube `revision` y mueve el fin de sus concesiones a
 * {@link finDeLasConcesiones}. Si el nuevo fin queda en o antes de su inicio, no lo mueve: lo termina ahora. `porId`: quien lo
 * mueve (actor de la auditoría).
 *
 * C6-2 (r11 #5): acortar un PREPAGO pagado por transferencia baja lo aplicado de su depósito en proporción a los días que quita
 * (`bajarLoAplicado`, el único escritor: un `SPEI_SOBRANTE` por corrección, Fallo #3), en esta misma transacción; su 409
 * `PAGO_CON_SOBRANTE_EN_CURSO` deshace el cambio del contrato. Uno nacido de un CAMBIO con crédito no se acorta (r12 #4).
 *
 * Codex C r5 (dirección, 17-dic): un PREPAGO sólo se acorta; alargarlo da 409 `PREPAGO_NO_SE_ALARGA` antes de escribir nada. Los días de
 * más se dan con una cortesía y el tiempo pagado de más llega con otro aviso: así un fin corregido nunca se encima con lo que Stripe ya
 * cobró.
 *
 * Codex C r6: acortar un PREPAGO lo regresa a la conciliación (`conciliadoEn` y su cursor en blanco, en la misma escritura del CAS; la
 * hora del último intento se queda, sólo ordena el turno). Su corte (fin + 120 días) se adelanta y podía quedar antes del último sello:
 * el contrato salía del turno sin leer una factura pagada después de ese sello por días que siguen pagados. La vuelta que estaba en
 * curso no sella: su CAS por `revision` ya no casa (`conciliarPrepagos.service`).
 *
 * Codex C r7 #3: el mismo fin no escribe nada (ni revisión, ni conciliación, ni concesiones, ni bitácora) y devuelve el contrato tal
 * cual, después de los 409 de terminado y de otra revisión. Si subiera la revisión, la siguiente falla de Stripe abriría otro «Falta
 * evidencia» por el mismo periodo.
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
  // Lo viejo antes que los días vendidos: quien trae otra revisión recarga (lo mismo que daría el CAS de abajo, que sigue mandando).
  if (antes.endedAt) throw new ConflictError('Este plan ya terminó.', 'CONTRATO_TERMINADO')
  if (antes.revision !== revisionEsperada) throw new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO')
  if (endsAt.getTime() === antes.endsAt.getTime()) return antes
  if (antes.tipo === 'PREPAGO' && endsAt > antes.endsAt) throw prepagoNoSeAlarga()
  const sinPeriodo = endsAt <= antes.startsAt
  // C6-2 (r11 #5, r12 #4): acortar un PREPAGO pagado por transferencia regresa a pendiente lo de los días que quita.
  const pagado = antes.tipo === 'PREPAGO' && endsAt < antes.endsAt ? await depositoDelPrepago(tx, contratoId) : null
  // C1 (r10 #4): sólo lo que se agrega (una PRUEBA o una CORTESIA; un PREPAGO ya se negó arriba); acortar deja el hueco y nunca revisa.
  if (endsAt > antes.endsAt) await exigirDiasLibres(tx, antes.venueId, antes.tipo, antes.endsAt, endsAt, contratoId)
  // Codex C r6: acortar un PREPAGO (también en o antes de su inicio, que lo termina) lo regresa a la conciliación.
  const reconciliar = antes.tipo === 'PREPAGO' && endsAt < antes.endsAt
  const escrito = await tx.contratoLocal.updateMany({
    where: { id: contratoId, revision: revisionEsperada, endedAt: null },
    data: {
      ...(sinPeriodo ? {} : { endsAt }),
      ...(reconciliar ? { conciliadoEn: null, conciliacionCursor: null } : {}),
      revision: { increment: 1 },
    },
  })
  if (!escrito.count) {
    const ahora = await tx.contratoLocal.findUnique({ where: { id: contratoId }, select: { endedAt: true } })
    if (ahora?.endedAt) throw new ConflictError('Este plan ya terminó.', 'CONTRATO_TERMINADO')
    throw new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO')
  }

  if (pagado) {
    // Hacia abajo, sobre lo que queda aplicado y el periodo de hoy; BigInt: centavos × milisegundos pasa de 2^53.
    const quitado = BigInt(antes.endsAt.getTime() - Math.max(endsAt.getTime(), antes.startsAt.getTime()))
    const baja = Number((BigInt(pagado.aplicadoCents) * quitado) / BigInt(antes.endsAt.getTime() - antes.startsAt.getTime()))
    if (baja > 0) await bajarLoAplicado(tx, pagado.id, { bajaCents: baja, staffId: porId ?? null, instante: new Date() })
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
    await recalcularElPlan(tx, antes.venueId, new Date())
  }
  const despues = await tx.contratoLocal.findUnique({ where: { id: contratoId } })
  return despues as ContratoLocal
}

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

/** «1-may» en la zona del negocio (lee su zona: sólo se llama para decir un rechazo). */
async function diaDelNegocio(tx: Prisma.TransactionClient, venueId: string, d: Date): Promise<string> {
  const negocio = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const [dia, mes] = formatInTimeZone(d, zonaValida(negocio?.timezone), 'd|M').split('|')
  return `${dia}-${MESES[Number(mes) - 1]}`
}

/**
 * C1 (r10 #4, 2.ª dirección de Astra): el tramo nuevo `[desde, hasta)` de una PRUEBA (al crearla o alargarla) o de un PREPAGO (al crearlo:
 * desde Codex C r5 no se alarga) no pisa otro PREPAGO vivo del negocio;
 * tocarse en el límite sí se puede. No revisa una CORTESIA (la cortesía deliberada sobre un prepago) ni una PRORROGA. Corre bajo los
 * candados de quien llama; si choca, 409 antes de escribir nada.
 */
async function exigirDiasLibres(
  tx: Prisma.TransactionClient,
  venueId: string,
  tipo: string,
  desde: Date,
  hasta: Date,
  excepto?: string,
): Promise<void> {
  if (tipo !== 'PRUEBA' && tipo !== 'PREPAGO') return
  const vendido = await tx.contratoLocal.findFirst({
    where: {
      venueId,
      tipo: 'PREPAGO',
      endedAt: null,
      startsAt: { lt: hasta },
      endsAt: { gt: desde },
      ...(excepto ? { id: { not: excepto } } : {}),
    },
    orderBy: { startsAt: 'asc' },
    select: { startsAt: true },
  })
  if (vendido)
    throw new ConflictError(`Ya hay un periodo pagado desde el ${await diaDelNegocio(tx, venueId, vendido.startsAt)}`, 'DIAS_YA_VENDIDOS')
}

/**
 * C1 (r14 #1, Astra 3): ¿un PREPAGO del negocio, sin terminar, vivo o futuro, trae alguna de `funciones` en un día pagado desde `desde`
 * (concesión no revocada, contrato con `endsAt > desde`)? Si sí, 409 `PLAN_ABSORBE_SUELTA`. Sólo lee: el candado lo toma quien la llama.
 * Sólo se llama con `Venue.conContratosNuevos` (sin la marca no hay prepagos).
 */
export async function exigirQueNingunPrepagoLaTraiga(
  db: Prisma.TransactionClient,
  venueId: string,
  funciones: string[],
  desde: Date,
): Promise<void> {
  if (!funciones.length) return
  const concesion = await db.capabilityGrant.findFirst({
    where: {
      venueId,
      featureCode: { in: funciones },
      revokedAt: null,
      localContract: { tipo: 'PREPAGO', endedAt: null, endsAt: { gt: desde } },
    },
    orderBy: { startsAt: 'asc' },
    select: { featureCode: true, startsAt: true, localContract: { select: { endsAt: true } } },
  })
  if (!concesion?.localContract) return
  const funcion = await db.feature.findUnique({ where: { code: concesion.featureCode }, select: { name: true } })
  const nombre = funcion?.name ?? concesion.featureCode
  const mensaje =
    concesion.startsAt > desde
      ? `Ya pagaste un plan que empieza el ${await diaDelNegocio(db, venueId, concesion.startsAt)} y trae ${nombre}`
      : `Ya pagaste un plan que trae ${nombre} hasta el ${await diaDelNegocio(db, venueId, concesion.localContract.endsAt)}`
  throw new ConflictError(mensaje, 'PLAN_ABSORBE_SUELTA')
}

/** Ola r8 (C): la marca de «su selección ya se aplicó» de una compra híbrida (un paso de su bitácora de Stripe, sin llamar a Stripe). */
export const SELECCION_USADA = 'SELECCION_USADA'

export type SeleccionPorAplicar =
  | { fuente: 'LOCAL'; contratoId: string; keep: string[] }
  | { fuente: 'HIBRIDO'; purchaseId: string; keep: string[] }

/**
 * Dirección b2-s2 r3 (Codex b2-s2 r4, r5 y r6): cuántos PAGOS lleva el negocio: sus prepagos (nacen al confirmarse el depósito) más las
 * facturas pagadas de sus suscripciones con plan (`HybridPaymentPeriod`, una fila por factura que nadie borra). Sólo sube: acortar un
 * prepago no lo baja y una compra sin pagar no lo sube. Las pruebas, cortesías, prórrogas y funciones sueltas no cuentan: no son un pago
 * de un plan. «Quién se queda» lo guarda al elegir y deja de valer si al recortar es mayor: ella pagó otra vez.
 */
export async function pagosDelNegocio(db: Prisma.TransactionClient, venueId: string): Promise<number> {
  const [prepagos, conPlan] = await Promise.all([
    db.contratoLocal.count({ where: { venueId, tipo: 'PREPAGO' } }),
    // ponytail: tope de 100 suscripciones con plan por negocio (hoy, una o dos); si algún día pasa, contar con SQL.
    db.hybridContract.findMany({
      where: { venueId, planId: { not: null } },
      select: { stripeSubscriptionId: true },
      distinct: ['stripeSubscriptionId'],
      take: 100,
    }),
  ])
  const subs = (conPlan ?? []).map(c => c.stripeSubscriptionId).filter((s): s is string => !!s)
  const periodos = subs.length ? await db.hybridPaymentPeriod.count({ where: { venueId, stripeSubscriptionId: { in: subs } } }) : 0
  return (prepagos ?? 0) + (periodos ?? 0)
}

/**
 * C1 (r7 #10, r9 #6): la selección del contrato YA leído (el que dio el tope): no vacía y sin usar. No vuelve a leer `planQueManda`:
 * así el recorte aplica la selección del contrato cuyo tope aplica, nunca la de otro. LOCAL: la del contrato.
 * Ola r8 (C, Codex coherencia r6 #1): un contrato v2 con tarjeta trae la de SU compra (`quote.input`): comprada bajo una cortesía sin
 * límite, la entrega no recortó y la elección esperaba al fin de la cortesía. Ola r9 (B y C, Codex r7): la lee también la entrega, y con
 * el interruptor apagado o prendido (sin contrato v2 no hay HIBRIDO). Ola r10 (D, revisión r9 Minor 3): sólo un contrato de ESE negocio.
 */
export async function seleccionPorAplicar(
  tx: Prisma.TransactionClient,
  venueId: string,
  nuevo: PlanQueManda | undefined,
): Promise<SeleccionPorAplicar | null> {
  if (!nuevo?.contratoId) return null
  if (nuevo.fuente === 'HIBRIDO') {
    const contrato = await tx.hybridContract.findFirst({
      where: { id: nuevo.contratoId, venueId },
      select: { purchaseId: true, purchase: { select: { quote: true } } },
    })
    const keep = (contrato?.purchase.quote as { input?: { keepStaffVenueIds?: unknown } } | null)?.input?.keepStaffVenueIds
    if (!contrato || !Array.isArray(keep) || !keep.length) return null
    const usada = await tx.hybridBillingOperation.findUnique({
      where: { purchaseId_step: { purchaseId: contrato.purchaseId, step: SELECCION_USADA } },
      select: { id: true },
    })
    return usada ? null : { fuente: 'HIBRIDO', purchaseId: contrato.purchaseId, keep: keep.map(String) }
  }
  if (nuevo.fuente !== 'LOCAL') return null
  const contrato = await tx.contratoLocal.findFirst({
    where: { id: nuevo.contratoId, venueId },
    select: { keepStaffVenueIds: true, seleccionUsadaEn: true },
  })
  if (!contrato?.keepStaffVenueIds?.length || contrato.seleccionUsadaEn) return null
  return { fuente: 'LOCAL', contratoId: nuevo.contratoId, keep: contrato.keepStaffVenueIds }
}

/**
 * Se aplica una sola vez: la primera fecha no se mueve. Nunca prende a nadie (D13): `ajustarEquipoEn` sólo conserva a quien sigue activo.
 * Ola r8 (C): la de una compra híbrida queda en su paso `SELECCION_USADA` (la primera fila se queda).
 */
export async function marcarSeleccionUsada(tx: Prisma.TransactionClient, sel: SeleccionPorAplicar, ahora: Date): Promise<void> {
  if (sel.fuente === 'LOCAL') {
    await tx.contratoLocal.updateMany({ where: { id: sel.contratoId, seleccionUsadaEn: null }, data: { seleccionUsadaEn: ahora } })
    return
  }
  const request = { keepStaffVenueIds: sel.keep, usadaEn: ahora.toISOString() }
  await tx.hybridBillingOperation.createMany({
    data: [
      {
        purchaseId: sel.purchaseId,
        step: SELECCION_USADA,
        request,
        requestHash: hybridHash(request),
        status: 'OBSERVED',
        resultHash: hybridHash(request),
      },
    ],
    skipDuplicates: true,
  })
}

/**
 * `Venue.planTier` (lo que leen las apps viejas), con {@link tierDeLasAppsViejas} (el mismo cálculo que el conciliador del tier, ola 9):
 * con un ganador LOCAL o HIBRIDO, `tierParaAppsViejas` de SUS funciones; con CLASICO o NINGUNO, el tier clásico de hoy. Nunca el máximo
 * de los dos (r4 #1): con el reparto editado, el tier de una fila clásica abriría en una app vieja una función que el contrato ganador no
 * trae.
 * `conContratoNuevo` (sólo al crear uno): pone `Venue.conContratosNuevos` en la MISMA escritura (D8, parada 6 «A»): desde ahí el plan
 * del negocio lee sus contratos nuevos. Devuelve el ganador que leyó (el job de las pruebas clásicas decide con él si avisa).
 */
export async function sincronizarTierDelNegocio(
  tx: Prisma.TransactionClient,
  venueId: string,
  ahora: Date,
  o: { conContratoNuevo?: boolean } = {},
): Promise<PlanQueManda> {
  // Olas 11 y 12: el lector es estricto; con una lectura incompleta lanza y la transacción del escritor no escribe nada a medias.
  const ganador = await planQueManda(venueId, ahora, tx)
  await tx.venue.update({
    where: { id: venueId },
    data: { planTier: tierDeLasAppsViejas(ganador), ...(o.conContratoNuevo ? { conContratosNuevos: true } : {}) },
  })
  return ganador
}

/**
 * El depósito `PLAN` del aviso que creó este PREPAGO (`IntentoDePago.contratoId`), o null (prueba, cortesía, prepago sin
 * transferencia). Uno nacido de un CAMBIO con crédito no se acorta (r12 #4): 409 `PREPAGO_CON_CREDITO`, antes de escribir.
 */
async function depositoDelPrepago(tx: Prisma.TransactionClient, contratoId: string): Promise<{ id: string; aplicadoCents: number } | null> {
  const aviso = await tx.intentoDePago.findUnique({
    where: { contratoId },
    select: { cotizacion: true, deposito: { select: { id: true, destino: true, aplicadoCents: true } } },
  })
  const deposito = aviso?.deposito
  if (!deposito || deposito.destino !== 'PLAN') return null
  if (((aviso.cotizacion as unknown as Cotizacion | null)?.cambio?.creditoCents ?? 0) > 0)
    throw new ConflictError('Este periodo se pagó en parte con el crédito de otro plan: no se puede acortar', 'PREPAGO_CON_CREDITO')
  return { id: deposito.id, aplicadoCents: deposito.aplicadoCents }
}
