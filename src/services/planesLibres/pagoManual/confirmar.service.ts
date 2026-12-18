/**
 * Planes libres C6: resolver un aviso de pago por transferencia (SUPERADMIN): «Confirmar» (C6-1), «No llegó» y «Devolver» (C6-2).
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
 *
 * «No llegó» (§3) y «Devolver» (§4) van sin candados de plan. «No llegó» se niega mientras el NEGOCIO tenga un abono `SIN_APLICAR`
 * (ruling C: una sola consulta por `venueId`; el texto lo nombra). Un aviso devuelto pasa a DEVUELTO en `registrarSalida` (C2), con
 * la evidencia de todo lo pendiente.
 */
import type { DepositoRecibido, IntentoDePago, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import {
  abonoConOtroImporte,
  conCasoSiElImporteNoCuadra,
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
import { registrarAvisoDelDia } from '../avisosDelPlan.service'
import { crearContratoLocal, terminarContratoLocal } from '../contratoLocal.service'
import { cambiarElPlan, type Tope } from '../cortesia.service'
import {
  cobroEnCursoSiVencio,
  planQueManda,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadoDeObligaciones,
  type PlanQueManda,
} from '../planQueManda'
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
  FALTA_MOTIVO_DEVOLUCION: 'Escribe por qué se devuelve.',
} as const
const TOPE_DE_MARCADOS = 50
const INTENTOS_DE_FOLIO = 5

export interface Devolucion {
  revision: number
  deposito: DepositoCapturado
  /** Como al confirmar: los comprobantes del conjunto que son de este abono; los demás pasan a un aviso nuevo. */
  mismoAbono: string[]
  motivo: string
  /** Codex C r1 #2: lo que dice el estado de cuenta cuando ningún comprobante marcado trae lo capturado. */
  importeDelBanco?: { recibidoCents: number }
}

export interface Confirmacion {
  revision: number
  deposito: DepositoCapturado
  /** r8 #5: los comprobantes del aviso (o de un aviso LIGADO a él) que el founder marca «Es el mismo abono»; al menos uno. */
  mismoAbono: string[]
  aceptarDiferencia?: { cotizadoCents: number; recibidoCents: number; motivo: string }
  /** Codex C r1 #2: lo que dice el estado de cuenta cuando ningún comprobante marcado trae lo capturado. */
  importeDelBanco?: { recibidoCents: number }
}

const avisoResuelto = () => new ConflictError(TEXTOS.AVISO_RESUELTO, 'AVISO_RESUELTO')
const avisoCambio = () => new ConflictError(TEXTO_DE_AVISOS.AVISO_CAMBIO, 'AVISO_CAMBIO')
const cotizacionDe = (i: Pick<IntentoDePago, 'cotizacion'>) => (i.cotizacion ?? null) as unknown as Cotizacion | null
/** `mismoAbono` sin repetir, con al menos uno y a lo más 50 (400 antes de registrar nada). */
function marcadosDe(mismoAbono: string[] | undefined): string[] {
  const marcados = [...new Set(mismoAbono ?? [])]
  if (!marcados.length) throw new BadRequestError(TEXTOS.FALTA_MARCAR, 'FALTA_MARCAR_EL_ABONO')
  if (marcados.length > TOPE_DE_MARCADOS) throw new BadRequestError(TEXTOS.DEMASIADOS_MARCADOS, 'DEMASIADOS_COMPROBANTES')
  return marcados
}
/**
 * Los marcados son todos comprobantes del conjunto del aviso (r8 #5); si no, llegó o se movió uno: AVISO_CAMBIO. Devuelve el importe
 * que avisó la dueña en cada uno.
 */
async function exigirMarcados(tx: Tx, mismoAbono: string[], conjunto: string[]): Promise<number[]> {
  const marcados = await tx.comprobanteDePago.findMany({
    where: { id: { in: mismoAbono }, intentoId: { in: conjunto } },
    select: { id: true, montoCents: true },
    take: mismoAbono.length,
  })
  if (marcados.length !== mismoAbono.length) throw avisoCambio()
  return marcados.map(m => m.montoCents)
}
/**
 * Codex C r1 #2: lo capturado es lo que avisó la dueña en algún comprobante marcado, o el banco lo confirma (`importeDelBanco`). Si no,
 * 409 `IMPORTE_DISTINTO_AL_AVISO` antes de escribir: un dedo de más al capturar no se aplica ni se devuelve.
 */
function exigirImporteDelAviso(avisados: number[], capturadoCents: number, banco: { recibidoCents: number } | undefined): void {
  if (avisados.includes(capturadoCents) || banco?.recibidoCents === capturadoCents) return
  const distintos = [...new Set(avisados)].sort((a, b) => a - b)
  throw new ConflictError(
    `La dueña avisó ${distintos.map(pesos).join(' o ')} y capturaste ${pesos(capturadoCents)}: revisa el estado de cuenta. Si el banco dice ${pesos(capturadoCents)}, confírmalo`,
    'IMPORTE_DISTINTO_AL_AVISO',
    { avisadosCents: distintos, capturadoCents },
  )
}
const yaConfirmadoCon = (i: Pick<IntentoDePago, 'id' | 'estado'>, d: Pick<DepositoRecibido, 'destino' | 'intentoId'> | null) =>
  i.estado === 'CONFIRMADO' && d?.destino === 'PLAN' && d.intentoId === i.id

// ─── 1. Registrar el abono ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Toma la fila del aviso (la ordena con «No llegó», que toma la misma) y registra el abono si el aviso sigue AVISADO. Si ya está
 * resuelto con ESTE abono (respuesta perdida), lo devuelve igual; resuelto de otra forma, 409 `AVISO_RESUELTO` sin escribir. La misma
 * llave con otro importe es 409 `DEPOSITO_IMPORTE_DISTINTO` en los dos casos, y deja su caso `SPEI_IMPORTE_DISTINTO` (Codex C r1 #2).
 * Lo usa también «Devolver» (C6-2). Codex C r7 #2: antes del `AVISO_RESUELTO`, si ese abono ya tiene otro destino, su 409 con caso
 * (`tipo` es lo que se intenta: PLAN al confirmar, DEVOLUCION al devolver).
 */
export async function registrarElAbonoDelAviso(
  intentoId: string,
  staffId: string,
  d: DepositoNormalizado,
  tipo: 'PLAN' | 'DEVOLUCION' = 'PLAN',
): Promise<{ intento: IntentoDePago; abono: DepositoRecibido }> {
  return conCasoSiElImporteNoCuadra(() =>
    prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "IntentoDePago" WHERE "id" = ${intentoId} FOR UPDATE`
      const intento = await tx.intentoDePago.findUnique({ where: { id: intentoId } })
      if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
      if (intento.estado === 'AVISADO')
        return { intento, abono: await registrarAbono(tx, d, { venueId: intento.venueId, staffId, registradoEnIntentoId: intentoId }) }
      const abono = await tx.depositoRecibido.findUnique({
        where: { bancoEmisor_fechaOperacion_clave: { bancoEmisor: d.bancoEmisor, fechaOperacion: d.fechaOperacion, clave: d.clave } },
      })
      if (abono && abono.montoCents !== d.montoCents) throw abonoConOtroImporte(abono, d.montoCents)
      if (abono && abono.intentoId === intentoId) return { intento, abono }
      const porQue = abono && (await porQueNoSePuede(tx, abono.id, intento.venueId, { tipo, id: intentoId, venueId: intento.venueId }))
      if (porQue) throw porQue
      throw avisoResuelto()
    }),
  )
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
  const mismoAbono = marcadosDe(c.mismoAbono)
  const d = normalizarDeposito(c.deposito)

  const registrado = await registrarElAbonoDelAviso(intentoId, staffId, d, 'PLAN')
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
    // Primero el destino: un depósito ya usado o de otro negocio se dice tal cual (r14 #3), antes que el estado del aviso, el motivo
    // y el importe (Codex C r7 #2); la garantía es el CAS de `darDestino`. Codex C r4 #1: usado para OTRO destino, el 409 lleva su
    // caso (lo abre el envoltorio de abajo, ya revertida la transacción). Ajuste de r7: un depósito ya ligado a ESTE aviso (p. ej. en
    // devolución) lo dice el estado del aviso, como antes: AVISO_RESUELTO, sin caso.
    const porQue =
      abono.intentoId === intentoId ? null : await porQueNoSePuede(tx, abono.id, venueId, { tipo: 'PLAN', id: intentoId, venueId })
    if (porQue) throw porQue
    if (intento.estado !== 'AVISADO') throw avisoResuelto()
    if (intento.revision !== c.revision) throw avisoCambio()
    if (c.aceptarDiferencia && !c.aceptarDiferencia.motivo?.trim()) throw new BadRequestError(TEXTOS.FALTA_MOTIVO, 'FALTA_MOTIVO')
    const cot = cotizacionDe(intento)
    if (!cot || intento.importeCents === null) throw new ConflictError(TEXTOS.FALTA_ELECCION, 'FALTA_ELECCION')
    const conjunto = await intentosDelAviso(tx, intentoId)
    const avisados = await exigirMarcados(tx, mismoAbono, conjunto)
    // r10 #1: se aplica exactamente la revisión que se registró; una corrección entre medio (banco, fecha, clave o importe) se
    // coteja otra vez, nunca se aplica en silencio. Después de `porQueNoSePuede`: aplicado en otro lado dice eso, no «corrigieron».
    if (abono.revision !== registrado.abono.revision) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    exigirImporteDelAviso(avisados, abono.montoCents, c.importeDelBanco)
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
    // Codex b1e r1 #1: la tarjeta guardada para renovar OTRO plan ya no es lo que vence (como la entrega de un plan con tarjeta,
    // `entregarElCambioDePlan`); la de este mismo plan se recorre sola (R3, R21). Con un cambio, una ventana del banco que siga abierta
    // para el plan anterior tampoco guarda nada (R37).
    const reemplazados = await tx.cobroAlVencer.updateMany({
      where: { venueId, estado: { in: ['PENDIENTE', 'REVISAR'] }, planId: { not: cot.planId } },
      data: { estado: 'REEMPLAZADO', revision: { increment: 1 } },
    })
    if (reemplazados.count || cot.cambio)
      await tx.venue.update({ where: { id: venueId }, data: { revisionDeTarjeta: { increment: 1 } }, select: { revisionDeTarjeta: true } })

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
          ...(reemplazados.count ? { apuntesReemplazados: reemplazados.count } : {}),
          ...(c.importeDelBanco ? { importeDelBanco: c.importeDelBanco } : {}),
          ...(separado ? { avisoNuevo: separado } : {}),
        },
      })
    return { resultado: { intento: confirmado, yaEstaba: false }, auditar }
  }

  // Codex C r4 #1: si el depósito ya tiene otro destino, su caso se abre después del rollback (sin candados ni Stripe).
  const r = await conCasoSiElImporteNoCuadra(() =>
    cambiarElPlan(venueId, revisar, escribir, { sinVencerCompras: true, conLaOferta: true }).catch(e => {
      throw conElTextoDelFounder(e)
    }),
  )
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

// ─── 3. «No llegó» ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * El abono no aparece en el banco. Toma la fila del aviso (la misma que toma «Registrar el abono»: queda uno de los dos órdenes,
 * r9 #2) y hace el CAS a NO_LLEGO. Se niega si el NEGOCIO tiene un abono `SIN_APLICAR` (ruling C): llegó algo que todavía no se
 * resuelve, y el texto lo nombra para encontrarlo. Reenviarlo sobre un NO_LLEGO es `yaEstaba`. Después del commit, el correo.
 * Ola 6b: antes de la fila, el candado de obligaciones del negocio (el de todo escritor del plan; «Confirmar» lo toma también antes de
 * la fila, en `cambiarElPlan`): el aviso del día se registra con el plan que dejó confirmado cualquier otro escritor. Espera hasta 15 s
 * y la transacción hasta 30 s; vencer es 409 `COBRO_EN_CURSO`, como en los demás escritores.
 */
export async function marcarNoLlego(
  intentoId: string,
  staffId: string,
  c: { revision: number },
): Promise<{ intento: IntentoDePago; yaEstaba: boolean }> {
  if (!(await registroEstrenado())) throw new ConflictError(TEXTO.SIN_ESTRENO, 'REGISTRO_SIN_ESTRENO')
  // El negocio del aviso (nunca cambia), para tomar su candado antes de la fila.
  const delNegocio = await prisma.intentoDePago.findUnique({ where: { id: intentoId }, select: { venueId: true } })
  if (!delNegocio) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
  const transaccion = prisma.$transaction(
    async tx => {
      await tomarCandadoDeObligaciones(tx, delNegocio.venueId, { esperar: true })
      await tx.$queryRaw`SELECT "id" FROM "IntentoDePago" WHERE "id" = ${intentoId} FOR UPDATE`
      const intento = await tx.intentoDePago.findUnique({ where: { id: intentoId } })
      if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
      if (intento.estado === 'NO_LLEGO') return { intento, yaEstaba: true }
      if (intento.estado !== 'AVISADO') throw avisoResuelto()
      if (intento.revision !== c.revision) throw avisoCambio()
      const sinAplicar = await tx.depositoRecibido.findFirst({
        where: { venueId: intento.venueId, destino: 'SIN_APLICAR' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, fechaOperacion: true, montoCents: true, clave: true },
      })
      if (sinAplicar)
        throw new ConflictError(
          `Ya registraste un depósito de este negocio sin aplicar (${fechaCorta(sinAplicar.fechaOperacion, 'UTC')}, ${pesos(sinAplicar.montoCents)}, clave ${sinAplicar.clave}): confírmalo o devuélvelo`,
          'AVISO_CON_DEPOSITO',
          { depositoId: sinAplicar.id },
        )
      const ahora = new Date()
      const cerrado = await tx.intentoDePago.updateMany({
        where: { id: intentoId, revision: c.revision, estado: 'AVISADO' },
        data: { estado: 'NO_LLEGO', revision: { increment: 1 }, cerradoPorId: staffId, cerradoEn: ahora },
      })
      if (!cerrado.count) throw avisoCambio()
      await writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId: intento.venueId,
        action: 'PLAN_AVISO_NO_LLEGO',
        entity: 'IntentoDePago',
        entityId: intentoId,
        data: { folio: intento.folio, motivo: intento.motivo, revision: c.revision + 1 },
      })
      // Codex b1d r5 #2 y r6 #3: sin el aviso de pago, el «tu plan vence» vuelve a aplicar aunque la pasada del día ya corrió. Se registra
      // PENDIENTE aquí, en la misma transacción y con su reloj (lo manda el reintento de 5 min): si falla, «No llegó» no se confirma.
      await registrarAvisoDelDia(intento.venueId, ahora, tx)
      return { intento: await tx.intentoDePago.findUniqueOrThrow({ where: { id: intentoId } }), yaEstaba: false }
    },
    { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
  )
  const r = await transaccion.catch(e => {
    throw cobroEnCursoSiVencio(e)
  })
  if (!r.yaEstaba) await avisarNoLlego(r.intento)
  return r
}

// ─── 4. «Devolver» ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * El dinero sí llegó y se regresa (r7 #7). Registra el abono en ESTE aviso (§1) y, en una transacción sin candados de plan: CAS a
 * EN_DEVOLUCION y `darDestino` DEVOLUCION (C2: lo reserva, cierra su `SPEI_SIN_APLICAR`, abre `SPEI_DEVOLUCION` y lo deja tomado por
 * quien devuelve). Sin la cuenta de Avoqado, el abono queda registrado (el dinero llegó: familia A) y `darDestino` da 503 dentro de la
 * transacción, que no escribe nada más: el aviso sigue AVISADO y el abono SIN_APLICAR, con su caso a las 24 h (r13 #3). La dueña ve
 * «Importe en revisión» (C4) y el correo sale hasta que `registrarSalida` lo cierra con la evidencia (DEVUELTO).
 * Ola 6c: sin el aviso AVISADO el «tu plan vence» vuelve a aplicar (como con «No llegó»). La transacción toma primero el candado de
 * obligaciones del negocio (antes de cualquier fila; hasta 30 s, vencer es 409 `COBRO_EN_CURSO`) y registra el aviso del día con
 * el reloj del CAS. El 409 con caso pasa intacto: `conCasoSiElImporteNoCuadra` lo abre después del rollback, como antes.
 */
export async function devolverAviso(
  intentoId: string,
  staffId: string,
  c: Devolucion,
): Promise<{ intento: IntentoDePago; deposito: DepositoRecibido; yaEstaba: boolean }> {
  if (!(await registroEstrenado())) throw new ConflictError(TEXTO.SIN_ESTRENO, 'REGISTRO_SIN_ESTRENO')
  const mismoAbono = marcadosDe(c.mismoAbono)
  const motivo = c.motivo?.trim()
  const d = normalizarDeposito(c.deposito)

  const devueltoCon = (i: Pick<IntentoDePago, 'id' | 'estado'>, a: Pick<DepositoRecibido, 'destino' | 'intentoId'>) =>
    (i.estado === 'EN_DEVOLUCION' || i.estado === 'DEVUELTO') && a.destino === 'DEVOLUCION' && a.intentoId === i.id
  const registrado = await registrarElAbonoDelAviso(intentoId, staffId, d, 'DEVOLUCION')
  if (devueltoCon(registrado.intento, registrado.abono)) return { intento: registrado.intento, deposito: registrado.abono, yaEstaba: true }
  const venueId = registrado.intento.venueId

  // Codex C r4 #1: si el depósito ya tiene otro destino, su caso se abre después del rollback.
  return conCasoSiElImporteNoCuadra(() =>
    prisma
      .$transaction(
        async tx => {
          await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
          const intento = await tx.intentoDePago.findUniqueOrThrow({ where: { id: intentoId } })
          const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: registrado.abono.id } })
          if (devueltoCon(intento, abono)) return { intento, deposito: abono, yaEstaba: true }
          // Codex C r7 #2: primero el destino, después el estado del aviso y el motivo (como «Confirmar» y `darDestino`). Ya ligado a
          // ESTE aviso (p. ej. confirmado), lo dice el estado del aviso, como antes: AVISO_RESUELTO, sin caso (ajuste de r7).
          const porQue =
            abono.intentoId === intentoId
              ? null
              : await porQueNoSePuede(tx, abono.id, venueId, { tipo: 'DEVOLUCION', id: intentoId, venueId })
          if (porQue) throw porQue
          if (intento.estado !== 'AVISADO') throw avisoResuelto()
          if (intento.revision !== c.revision) throw avisoCambio()
          if (!motivo) throw new BadRequestError(TEXTOS.FALTA_MOTIVO_DEVOLUCION, 'MOTIVO_REQUERIDO')
          const conjunto = await intentosDelAviso(tx, intentoId)
          const avisados = await exigirMarcados(tx, mismoAbono, conjunto)
          if (abono.revision !== registrado.abono.revision) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
          exigirImporteDelAviso(avisados, abono.montoCents, c.importeDelBanco)

          const ahora = new Date()
          const cerrado = await tx.intentoDePago.updateMany({
            where: { id: intentoId, revision: c.revision, estado: 'AVISADO' },
            data: { estado: 'EN_DEVOLUCION', revision: { increment: 1 }, cerradoPorId: staffId, cerradoEn: ahora },
          })
          if (!cerrado.count) throw avisoCambio()
          const reservado = await darDestino(
            tx,
            abono.id,
            registrado.abono.revision,
            { venueId, staffId },
            { destino: 'DEVOLUCION', motivo, intentoId },
          )
          const separado = await separarLosOtrosComprobantes(tx, intento, conjunto, mismoAbono, staffId)
          await writeLegacyActivityAuditTx(tx, {
            staffId,
            venueId,
            action: 'PLAN_PAGO_MANUAL_EN_DEVOLUCION',
            entity: 'IntentoDePago',
            entityId: intentoId,
            data: {
              folio: intento.folio,
              motivo: intento.motivo,
              motivoDeLaDevolucion: motivo,
              deposito: {
                id: reservado.id,
                bancoEmisor: reservado.bancoEmisor,
                fechaOperacion: reservado.fechaOperacion.toISOString().slice(0, 10),
                clave: reservado.clave,
                montoCents: reservado.montoCents,
              },
              ...(c.importeDelBanco ? { importeDelBanco: c.importeDelBanco } : {}),
              ...(separado ? { avisoNuevo: separado } : {}),
            },
          })
          await registrarAvisoDelDia(venueId, ahora, tx)
          return { intento: await tx.intentoDePago.findUniqueOrThrow({ where: { id: intentoId } }), deposito: reservado, yaEstaba: false }
        },
        { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
      )
      .catch(e => {
        throw cobroEnCursoSiVencio(e)
      }),
  )
}

// ─── 5. Los correos ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** «No llegó», después del commit. Si falla, sólo el log: el aviso ya quedó NO_LLEGO y «Tu plan» lo muestra. */
async function avisarNoLlego(intento: IntentoDePago): Promise<void> {
  const ctx = { venueId: intento.venueId, intentoId: intento.id, folio: intento.folio }
  try {
    const [destino, venue] = await Promise.all([
      resolvePlanNotificationTarget(intento.venueId),
      prisma.venue.findUnique({ where: { id: intento.venueId }, select: { slug: true } }),
    ])
    if (!destino.email) {
      logger.warn('planes libres: no hay a quién mandarle el correo de «No llegó»', ctx)
      return
    }
    const salio = await emailService.sendPagoNoLlegoEmail(destino.email, {
      venueName: destino.venueName,
      billingUrl: billingPageUrl(venue?.slug),
      idempotencyKey: `no-llego-${intento.id}`,
    })
    if (!salio) logger.warn('planes libres: no salió el correo de «No llegó» (el aviso ya quedó)', ctx)
  } catch (e) {
    logger.error('planes libres: no salió el correo de «No llegó» (el aviso ya quedó)', {
      ...ctx,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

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
