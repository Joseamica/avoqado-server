/**
 * Planes libres C6-1: «Confirmar» un aviso de pago por transferencia (SUPERADMIN). «No llegó» y «Devolver» son de C6-2.
 *
 * 1. `registrarElAbonoDelAviso` (r9, familia A): en su propia transacción corta, sin candados de plan, toma la fila del aviso y registra
 *    el abono (C2). Desde ahí el abono existe aunque aplicar falle: cualquier 409 de abajo lo deja `SIN_APLICAR`, con su caso a las 24 h.
 * 2. `confirmarIntento` aplica en UNA transacción (`cambiarElPlan`, C1): `revisar` (lo que puede fallar, antes de Stripe) → Stripe con
 *    las ligas vivas y las funciones del plan → candado de la oferta → `escribir`: CAS del aviso, `darDestino` PLAN (C2, el único escritor
 *    del destino), los comprobantes que no son de este abono a un aviso nuevo, y el PREPAGO.
 * 3. Después del commit, «Confirmamos tu pago» a la dueña con «pagado hasta» = `finPagado` (fallo #4).
 *
 * Los comprobantes sobrantes cambian de aviso; los depósitos no (fallo de C6 «opción C»): `registradoEnIntentoId` sigue diciendo dónde
 * se capturó cada abono, y un abono sin aplicar sigue con su caso. Al confirmar el aviso nuevo con los datos de ese abono, el registro lo
 * encuentra por su llave y lo reusa.
 */
import type { DepositoRecibido, IntentoDePago, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import {
  darDestino,
  fechaCorta,
  normalizarDeposito,
  pesos,
  porQueNoSePuede,
  registrarAbono,
  registroEstrenado,
  TEXTO,
  type DepositoCapturado,
  type DepositoNormalizado,
} from '@/services/depositos/depositos.service'
import emailService from '@/services/email.service'
import { billingPageUrl } from '@/utils/dashboardLinks'
import prisma from '@/utils/prismaClient'
import { crearContratoLocal, terminarContratoLocal } from '../contratoLocal.service'
import { cambiarElPlan, type Tope } from '../cortesia.service'
import { planQueManda, type PlanQueManda } from '../planQueManda'
import { intentosDelAviso, TEXTO_DE_AVISOS } from './avisosDePago.service'
import { coberturaDe, errorDePagoFuturo, finPagado, otroPrepagoVivo, type Cotizacion } from './cotizacion'
import { folioNuevo, MENSAJE_CONFIRMAR_CON_TARJETA } from './intentos.service'

type Tx = Prisma.TransactionClient

/** Fallo #8: vive en C4 (intentos.service) y se re-exporta; nunca se redefine. */
export { MENSAJE_CONFIRMAR_CON_TARJETA }
/** r13 #1: `<función>` se cambia por el nombre de cada función (Feature.name) que Stripe cobra aparte. */
export const MENSAJE_CONFIRMAR_CON_SUELTA =
  'Este negocio paga <función> aparte con tarjeta y este plan la incluye. Cuando la quite y termine lo que ya pagó de ella, podrás confirmar; si no, devuelve la transferencia.'

const TEXTOS = {
  AVISO_RESUELTO: 'Este aviso ya se resolvió',
  FALTA_MARCAR: 'Marca qué comprobante es de este abono',
  DEMASIADOS_MARCADOS: 'Marca a lo más 50 comprobantes',
  FALTA_MOTIVO: 'Escribe por qué aceptas la diferencia',
  FALTA_ELECCION: 'Elige qué aplicar antes de confirmar',
  FECHAS_CAMBIARON: 'Cambiaron las fechas de tu plan: vuelve a cotizar',
} as const
const TOPE_DE_MARCADOS = 50
const INTENTOS_DE_FOLIO = 5

export interface Confirmacion {
  revision: number
  deposito: DepositoCapturado
  /** r8 #5: los comprobantes del aviso (o de un aviso LIGADO a él) que el founder marca «Es el mismo abono»; al menos uno. */
  mismoAbono: string[]
  aceptarDiferencia?: { cotizadoCents: number; recibidoCents: number; motivo: string }
}

const avisoResuelto = () => new ConflictError(TEXTOS.AVISO_RESUELTO, 'AVISO_RESUELTO')
const avisoCambio = () => new ConflictError(TEXTO_DE_AVISOS.AVISO_CAMBIO, 'AVISO_CAMBIO')
const cotizacionDe = (i: Pick<IntentoDePago, 'cotizacion'>) => (i.cotizacion ?? null) as unknown as Cotizacion | null
const yaConfirmadoCon = (i: Pick<IntentoDePago, 'id' | 'estado'>, d: Pick<DepositoRecibido, 'destino' | 'intentoId'> | null) =>
  i.estado === 'CONFIRMADO' && d?.destino === 'PLAN' && d.intentoId === i.id

// ─── 1. Registrar el abono ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Toma la fila del aviso (la ordena con «No llegó», que toma la misma) y registra el abono si el aviso sigue AVISADO. Si ya está
 * resuelto con ESTE abono (respuesta perdida), lo devuelve igual; resuelto de otra forma, 409 `AVISO_RESUELTO` sin escribir. La misma
 * llave con otro importe es 409 `DEPOSITO_IMPORTE_DISTINTO` en los dos casos. Lo usa también «Devolver» (C6-2).
 */
export async function registrarElAbonoDelAviso(
  intentoId: string,
  staffId: string,
  d: DepositoNormalizado,
): Promise<{ intento: IntentoDePago; abono: DepositoRecibido }> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "IntentoDePago" WHERE "id" = ${intentoId} FOR UPDATE`
    const intento = await tx.intentoDePago.findUnique({ where: { id: intentoId } })
    if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
    if (intento.estado === 'AVISADO')
      return { intento, abono: await registrarAbono(tx, d, { venueId: intento.venueId, staffId, registradoEnIntentoId: intentoId }) }
    const abono = await tx.depositoRecibido.findUnique({
      where: { bancoEmisor_fechaOperacion_clave: { bancoEmisor: d.bancoEmisor, fechaOperacion: d.fechaOperacion, clave: d.clave } },
    })
    if (abono && abono.montoCents !== d.montoCents) throw new ConflictError(TEXTO.IMPORTE_DISTINTO, 'DEPOSITO_IMPORTE_DISTINTO')
    if (abono && abono.intentoId === intentoId) return { intento, abono }
    throw avisoResuelto()
  })
}

// ─── 2. Confirmar ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type Revisado =
  | { daCobertura: false; yaEstaba: true; intento: IntentoDePago }
  | {
      daCobertura: true
      funcionesDelPlan: string[]
      yaEstaba: false
      intento: IntentoDePago
      cot: Cotizacion
      importeCents: number
      abono: DepositoRecibido
      conjunto: string[]
    }

export async function confirmarIntento(
  intentoId: string,
  staffId: string,
  c: Confirmacion,
): Promise<{ intento: IntentoDePago; yaEstaba: boolean }> {
  if (!(await registroEstrenado())) throw new ConflictError(TEXTO.SIN_ESTRENO, 'REGISTRO_SIN_ESTRENO')
  const mismoAbono = [...new Set(c.mismoAbono ?? [])]
  if (!mismoAbono.length) throw new BadRequestError(TEXTOS.FALTA_MARCAR, 'FALTA_MARCAR_EL_ABONO')
  if (mismoAbono.length > TOPE_DE_MARCADOS) throw new BadRequestError(TEXTOS.DEMASIADOS_MARCADOS, 'DEMASIADOS_COMPROBANTES')
  if (c.aceptarDiferencia && !c.aceptarDiferencia.motivo?.trim()) throw new BadRequestError(TEXTOS.FALTA_MOTIVO, 'FALTA_MOTIVO')
  const d = normalizarDeposito(c.deposito)

  const registrado = await registrarElAbonoDelAviso(intentoId, staffId, d)
  // Respuesta perdida o doble clic ya resuelto: sin candados, sin Stripe y sin correo.
  if (yaConfirmadoCon(registrado.intento, registrado.abono)) return { intento: registrado.intento, yaEstaba: true }
  const venueId = registrado.intento.venueId
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true, timezone: true } })
  const tz = venue?.timezone

  const revisar = async (tx: Tx): Promise<Revisado> => {
    const intento = await tx.intentoDePago.findUniqueOrThrow({ where: { id: intentoId } })
    const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: registrado.abono.id } })
    // Dos «Confirmar» a la vez: el segundo llega aquí con el primero ya en la base.
    if (yaConfirmadoCon(intento, abono)) return { daCobertura: false, yaEstaba: true, intento }
    if (intento.estado !== 'AVISADO') throw avisoResuelto()
    if (intento.revision !== c.revision) throw avisoCambio()
    const cot = cotizacionDe(intento)
    if (!cot || intento.importeCents === null) throw new ConflictError(TEXTOS.FALTA_ELECCION, 'FALTA_ELECCION')
    const conjunto = await intentosDelAviso(tx, intentoId)
    const marcados = await tx.comprobanteDePago.findMany({
      where: { id: { in: mismoAbono }, intentoId: { in: conjunto } },
      select: { id: true },
      take: mismoAbono.length,
    })
    if (marcados.length !== mismoAbono.length) throw avisoCambio()
    // Antes que el importe: un depósito ya usado o de otro negocio se dice tal cual (r14 #3); la garantía es el CAS de `darDestino`.
    const porQue = await porQueNoSePuede(tx, abono.id, venueId)
    if (porQue) throw porQue
    // r10 #1: se aplica exactamente la revisión que se registró; una corrección entre medio (banco, fecha, clave o importe) se
    // coteja otra vez, nunca se aplica en silencio. Después de `porQueNoSePuede`: aplicado en otro lado dice eso, no «corrigieron».
    if (abono.revision !== registrado.abono.revision) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    exigirImporte(abono.montoCents, intento.importeCents, c.aceptarDiferencia)
    if (cot.cambio) await revisarCambio(tx, venueId, cot, new Date(), tz)
    return {
      daCobertura: true,
      funcionesDelPlan: cot.featureCodes,
      yaEstaba: false,
      intento,
      cot,
      importeCents: intento.importeCents,
      abono,
      conjunto,
    }
  }

  const escribir = async (
    tx: Tx,
    ahora: Date,
    topeAntes: Tope,
    r: Revisado,
  ): Promise<{ resultado: { intento: IntentoDePago; yaEstaba: boolean }; auditar: (topeDespues: Tope) => Promise<void> }> => {
    if (r.yaEstaba) return { resultado: { intento: r.intento, yaEstaba: true }, auditar: async () => undefined }
    const { intento, cot, importeCents, abono } = r
    // Bajo los candados (r8 #8): una publicación o «Corregir fin» ya no pueden cambiar quién manda hasta el commit.
    if (cot.cambio) await revisarCambio(tx, venueId, cot, ahora, tz)
    const cerrado = await tx.intentoDePago.updateMany({
      where: { id: intentoId, revision: c.revision, estado: 'AVISADO' },
      data: { estado: 'CONFIRMADO', revision: { increment: 1 }, cerradoPorId: staffId, cerradoEn: ahora },
    })
    if (!cerrado.count) throw avisoCambio()

    const diferencia = abono.montoCents !== importeCents
    const aplicado = await darDestino(
      tx,
      abono.id,
      registrado.abono.revision,
      { venueId, staffId },
      {
        destino: 'PLAN',
        intentoId,
        aplicadoCents: Math.min(abono.montoCents, importeCents),
        ...(diferencia ? { motivoDiferencia: c.aceptarDiferencia!.motivo.trim() } : {}),
      },
    )
    // El CAS del aviso ya frenó a «Ya te pagué» y a «Ligar»: el conjunto que vio `revisar` es el de ahora.
    const separado = await separarLosOtrosComprobantes(tx, intento, r.conjunto, mismoAbono, staffId)

    let inicio = ahora
    if (cot.cambio) await terminarContratoLocal(tx, cot.cambio.origenContratoId, ahora, staffId)
    else {
      // r9 #5: renovar antes de tiempo empieza donde termina lo pagado, leído bajo el candado (nunca pisa días ya dados, R34).
      const fin = await finPagado(tx, venueId)
      if (fin && fin > ahora) inicio = fin
    }
    const periodo = coberturaDe(cot, inicio)
    const contrato = await crearContratoLocal(tx, {
      venueId,
      tipo: 'PREPAGO',
      planId: cot.planId,
      ofertaNumero: cot.ofertaNumero,
      featureCodes: cot.featureCodes,
      seatCap: cot.seatCap,
      ...periodo,
      clientKey: `transferencia:${intentoId}`,
      creadoPorId: staffId,
      keepStaffVenueIds: intento.keepStaffVenueIds,
    })
    const confirmado = await tx.intentoDePago.update({ where: { id: intentoId }, data: { contratoId: contrato.id } })

    const auditar = async (topeDespues: Tope) =>
      writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: 'PLAN_PAGO_MANUAL_CONFIRMADO',
        entity: 'IntentoDePago',
        entityId: intentoId,
        data: {
          folio: intento.folio,
          motivo: cot.motivo,
          deposito: {
            id: aplicado.id,
            bancoEmisor: aplicado.bancoEmisor,
            fechaOperacion: aplicado.fechaOperacion.toISOString().slice(0, 10),
            clave: aplicado.clave,
            montoCents: aplicado.montoCents,
            aplicadoCents: aplicado.aplicadoCents,
            ...(diferencia ? { motivoDiferencia: c.aceptarDiferencia!.motivo.trim() } : {}),
          },
          cotizacion: {
            planId: cot.planId,
            opcion: cot.opcion,
            ofertaNumero: cot.ofertaNumero,
            importeCents,
            cambio: cot.cambio,
            cotizadaEn: cot.cotizadaEn,
          },
          contrato: { id: contrato.id, startsAt: periodo.startsAt.toISOString(), endsAt: periodo.endsAt.toISOString() },
          tope: { antes: topeAntes, despues: topeDespues },
          ...(separado ? { avisoNuevo: separado } : {}),
        },
      })
    return { resultado: { intento: confirmado, yaEstaba: false }, auditar }
  }

  const r = await cambiarElPlan(venueId, revisar, escribir, { sinVencerCompras: true, conLaOferta: true }).catch(e => {
    throw conElTextoDelFounder(e)
  })
  if (!r.yaEstaba) await avisarALaDuena(r.intento, cotizacionDe(r.intento)?.planName ?? '', venue)
  return r
}

/** Importe exacto, o la diferencia aceptada con los dos importes exactos (el motivo ya se exigió). */
function exigirImporte(montoCents: number, importeCents: number, a: Confirmacion['aceptarDiferencia']): void {
  if (montoCents === importeCents) return
  if (a && a.cotizadoCents === importeCents && a.recibidoCents === montoCents) return
  throw new ConflictError(
    `El depósito es de ${pesos(montoCents)} y se cotizaron ${pesos(importeCents)}: acepta la diferencia o devuélvelo`,
    'IMPORTE_NO_CUADRA',
    { cotizadoCents: importeCents, recibidoCents: montoCents },
  )
}

/** CAMBIO (R11, R15, r9 #4, r12 #3): el origen sigue mandando y vivo, sin otro prepago vivo y con la revisión que se cotizó. */
async function revisarCambio(tx: Tx, venueId: string, cot: Cotizacion, ahora: Date, tz: string | null | undefined): Promise<void> {
  const cambio = cot.cambio!
  const manda = await planQueManda(venueId, ahora, tx)
  const origen = await tx.contratoLocal.findUnique({
    where: { id: cambio.origenContratoId },
    select: { id: true, revision: true, endedAt: true },
  })
  if (manda.contratoId !== cambio.origenContratoId || !origen || origen.endedAt)
    throw await origenCambio(tx, manda, origen?.endedAt ?? ahora, tz)
  const otro = await otroPrepagoVivo(tx, venueId, origen.id, ahora)
  if (otro) throw errorDePagoFuturo(otro, tz)
  if (origen.revision !== cambio.origenRevision) throw new ConflictError(TEXTOS.FECHAS_CAMBIARON, 'CAMBIO_FECHAS_CAMBIARON')
}

/** «Ya se le aplicó Pro el 5-ene»: lo que manda ahora y desde cuándo. */
async function origenCambio(tx: Tx, manda: PlanQueManda, siNo: Date, tz: string | null | undefined): Promise<ConflictError> {
  let desde: Date | null = null
  if (manda.contratoId && manda.fuente === 'LOCAL')
    desde = (await tx.contratoLocal.findUnique({ where: { id: manda.contratoId }, select: { startsAt: true } }))?.startsAt ?? null
  else if (manda.contratoId && manda.fuente === 'HIBRIDO')
    desde = (await tx.hybridContract.findUnique({ where: { id: manda.contratoId }, select: { startsAt: true } }))?.startsAt ?? null
  return new ConflictError(`Ya se le aplicó ${manda.planName} el ${fechaCorta(desde ?? siNo, tz)}`, 'CAMBIO_ORIGEN_CAMBIO', {
    planId: manda.planId,
    contratoId: manda.contratoId,
  })
}

/**
 * r8 #5: los comprobantes del conjunto que no son de este abono pasan a un aviso nuevo SIN_INSTRUCCION en AVISADO (cambia su
 * `intentoId`), así ninguno queda sin un aviso abierto. Los depósitos no se mueven (fallo C).
 */
async function separarLosOtrosComprobantes(
  tx: Tx,
  intento: IntentoDePago,
  conjunto: string[],
  mismoAbono: string[],
  staffId: string,
): Promise<{ id: string; folio: string; comprobantes: number } | null> {
  const donde = { intentoId: { in: conjunto }, id: { notIn: mismoAbono } }
  if (!(await tx.comprobanteDePago.count({ where: donde }))) return null
  const nuevo = await tx.intentoDePago.create({
    data: {
      venueId: intento.venueId,
      folio: await folioLibre(tx),
      motivo: 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      creadoPorId: intento.creadoPorId,
    },
  })
  const { count } = await tx.comprobanteDePago.updateMany({ where: donde, data: { intentoId: nuevo.id } })
  await writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId: intento.venueId,
    action: 'PLAN_AVISO_SEPARADO',
    entity: 'IntentoDePago',
    entityId: nuevo.id,
    data: { folio: nuevo.folio, desdeIntentoId: intento.id, desdeFolio: intento.folio, comprobantes: count },
  })
  return { id: nuevo.id, folio: nuevo.folio, comprobantes: count }
}

/** Un P2002 abortaría la transacción del dinero: se pregunta antes. ponytail: una carrera con el mismo folio (1 en ~10⁹) da 500. */
async function folioLibre(tx: Tx): Promise<string> {
  for (let i = 0; i < INTENTOS_DE_FOLIO; i++) {
    const folio = folioNuevo()
    if (!(await tx.intentoDePago.findUnique({ where: { folio }, select: { id: true } }))) return folio
  }
  throw new Error('planes libres: no hubo un folio libre en 5 intentos')
}

/** Stripe habla a la dueña; aquí el founder lee lo suyo (fallo #2: sólo se cambia el texto, el código sigue). */
function conElTextoDelFounder(e: unknown): unknown {
  if (!(e instanceof AppError)) return e
  if (e.code === 'PLAN_CLASICO_CON_TARJETA') return new ConflictError(MENSAJE_CONFIRMAR_CON_TARJETA, e.code, e.details)
  if (e.code === 'PLAN_ABSORBE_SUELTA') {
    const nombres = (e.details as { nombres?: string[] } | undefined)?.nombres ?? []
    return new ConflictError(MENSAJE_CONFIRMAR_CON_SUELTA.replace('<función>', nombres.join(', ')), e.code, e.details)
  }
  return e
}

// ─── 3. El correo ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Después del commit. Si falla, sólo el log: «Tu plan» ya lo muestra. */
async function avisarALaDuena(
  intento: IntentoDePago,
  planName: string,
  venue: { slug: string; timezone: string | null } | null,
): Promise<void> {
  const ctx = { venueId: intento.venueId, intentoId: intento.id, folio: intento.folio }
  try {
    const [destino, fin] = await Promise.all([resolvePlanNotificationTarget(intento.venueId), finPagado(prisma, intento.venueId)])
    if (!destino.email || !fin) {
      logger.warn('planes libres: no hay a quién o qué decirle en el correo de pago confirmado', { ...ctx, conCorreo: !!destino.email })
      return
    }
    const salio = await emailService.sendPagoConfirmadoEmail(destino.email, {
      venueName: destino.venueName,
      planName,
      pagadoHasta: fechaCorta(fin, venue?.timezone),
      billingUrl: billingPageUrl(venue?.slug),
      idempotencyKey: `confirmado-${intento.id}`,
    })
    if (!salio) logger.warn('planes libres: no salió el correo de pago confirmado (el pago ya quedó)', ctx)
  } catch (e) {
    logger.error('planes libres: no salió el correo de pago confirmado (el pago ya quedó)', {
      ...ctx,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}
