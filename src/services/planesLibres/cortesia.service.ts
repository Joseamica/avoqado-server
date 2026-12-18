/**
 * Planes libres, B6 (E9): las tres correcciones a mano del SUPERADMIN sobre los contratos locales — dar una cortesía, extender la
 * prueba y corregir un fin (también hacia atrás: la «cortesía negativa» de §7).
 *
 * Crear contra operar (Codex plan b1b r4 #8): `darCortesia` crea cobertura NUEVA y pide lo mismo que la prueba local
 * (`planesLibresAbiertos`: interruptor y una v2 vigente); `extenderPrueba` y `corregirFin` operan lo que ya existe y corren con el
 * interruptor como esté.
 *
 * Cada una, en UNA transacción (`cambiarElPlan`): obligaciones → lo que puede fallar → Stripe, si da cobertura (D8) → invitaciones →
 * seat-cap → el tope de antes → el escritor de B3
 * (que ya deja su propia auditoría y reescribe `Venue.planTier`) → la auditoría de esta acción con antes y después → el tope de
 * después. Si el tope baja, se recorta dentro con `ajustarEquipoEn`; si sube, nadie vuelve solo (rumbo B de hz:4f44541a:D13): la
 * dueña los regresa desde Equipo.
 */
import type { ContratoLocal, Prisma } from '@prisma/client'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { topeDeUsuarios, topeYContrato } from '@/services/access/seatCap.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ofertaVigente, tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { aV2, planDe } from '@/services/billing/planOfferV2'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { registrarAvisoDelDia } from './avisosDelPlan.service'
import { DEMO_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  marcarSeleccionUsada,
  moverFinDelContratoLocal,
  prepagoNoSeAlarga,
  seleccionPorAplicar,
} from './contratoLocal.service'
import {
  COBRO_EN_CURSO,
  cobroEnCursoSiVencio,
  intentarCandadoDeCancelarElPlan,
  MENSAJE_COBRO_EN_CURSO,
  planQueManda,
  tomarCandadoDeObligaciones,
  tomarCandadosDelPlan,
} from './planQueManda'
import { planesLibresAbiertos } from './pruebaLocal.service'
import { exigirQueStripeNoCobreUnPlan, TIMEOUT_CON_STRIPE_MS } from './sinPlanQueStripeCobre'

const DIA_MS = 86_400_000
const CORREGIBLES = ['PRUEBA', 'PREPAGO', 'CORTESIA']

export const MENSAJE_CORTESIA_APAGADA =
  'Los planes nuevos todavía no están prendidos. Publica una versión de planes libres antes de dar una cortesía.'

export type Tope = number | null
const baja = (antes: Tope, despues: Tope) => despues !== null && (antes === null || despues < antes)

/**
 * La transacción común: candado de obligaciones → `revisar` (lo que puede fallar: plan, fechas, revisión) → si da cobertura, la
 * revisión de Stripe (D8, parada 3 «A»: `exigirQueStripeNoCobreUnPlan`) → invitaciones y tope → tope de antes → `escribir` (contrato +
 * auditoría) → tope de después y recorte si bajó. Stripe va DESPUÉS de lo que puede fallar (Codex b1b r12 #7: un rechazo por una
 * pantalla vieja no le cierra a la dueña su liga de pago) y ANTES de cualquier fila.
 * C1: devuelve lo que decide `escribir` (r7 #11). `revisado.funcionesDelPlan` y `o.sinVencerCompras` pasan a la revisión de Stripe
 * (r13 #1, r7 #1); `o.conLaOferta` toma el candado de «Publicar» después de Stripe y antes de las filas (r8 #8), así lo que `escribir`
 * lee de la oferta no cambia hasta el commit. Si el tope baja, el recorte usa la selección del contrato que dio ese tope (r7 #10).
 */
export async function cambiarElPlan<R extends { daCobertura: boolean; funcionesDelPlan?: string[] }, T>(
  venueId: string,
  revisar: (tx: Prisma.TransactionClient) => Promise<R>,
  escribir: (
    tx: Prisma.TransactionClient,
    ahora: Date,
    topeAntes: Tope,
    revisado: R,
  ) => Promise<{ resultado: T; auditar: (topeDespues: Tope) => Promise<void> }>,
  o: { sinVencerCompras?: boolean; conLaOferta?: boolean } = {},
): Promise<T> {
  // F1: el lock_timeout de 15 s vence antes que este timeout; R5b: si las esperas suman el plazo (P2028), también 409 COBRO_EN_CURSO.
  const transaccion = prisma.$transaction(
    async tx => {
      await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
      // R1 + ola 2b: dar, extender o corregir un fin revive cobertura local; con «Terminar/Reactivar mi Pro» en curso (su candado,
      // sin esperar: no forma ciclo) → 409 y no se escribe nada.
      if (!(await intentarCandadoDeCancelarElPlan(tx, venueId))) throw new AppError(MENSAJE_COBRO_EN_CURSO, 409, true, COBRO_EN_CURSO)
      const revisado = await revisar(tx)
      if (revisado.daCobertura) {
        const conStripe = {
          ...(o.sinVencerCompras ? { sinVencerCompras: true } : {}),
          ...(revisado.funcionesDelPlan ? { funcionesDelPlan: revisado.funcionesDelPlan } : {}),
        }
        // Sin opciones, la misma llamada de B (una cortesía sigue venciendo ligas y se da con una suelta viva, a propósito).
        if (Object.keys(conStripe).length) await exigirQueStripeNoCobreUnPlan(tx, venueId, conStripe)
        else await exigirQueStripeNoCobreUnPlan(tx, venueId)
      }
      if (o.conLaOferta) await tomarCandadoDeLaOferta(tx)
      // El candado de obligaciones otra vez (ya es de esta transacción: no espera), y las filas.
      await tomarCandadosDelPlan(tx, venueId, { esperar: true })
      const ahora = new Date()
      const topeAntes = await topeDeUsuarios(venueId, ahora, tx)
      const { resultado, auditar } = await escribir(tx, ahora, topeAntes, revisado)
      const { cap: topeDespues, nuevo } = await topeYContrato(venueId, tx)
      await auditar(topeDespues)
      if (baja(topeAntes, topeDespues)) {
        const sel = await seleccionPorAplicar(tx, nuevo)
        await ajustarEquipoEn(tx, venueId, { cap: topeDespues, ...(sel ? { keepStaffVenueIds: sel.keep } : {}) })
        if (sel) await marcarSeleccionUsada(tx, sel.contratoId, new Date())
      }
      return resultado
    },
    { timeout: TIMEOUT_CON_STRIPE_MS },
  )
  return transaccion.catch(e => {
    throw cobroEnCursoSiVencio(e)
  })
}

/** Una CORTESIA de `planId` (de la vigente, en cualquier estado: también un plan oculto) desde ahora hasta `hasta`. */
export async function darCortesia(venueId: string, staffId: string, i: { planId: string; hasta: Date }): Promise<ContratoLocal> {
  if (!(i.hasta.getTime() > Date.now()))
    throw new BadRequestError('La fecha de fin de la cortesía debe ser en el futuro.', 'FECHA_INVALIDA')
  // C7 (Codex b1b r1 #7): con el interruptor apagado o sin v2, el 409 sale ANTES de abrir la transacción y de tomar candados; adentro
  // se vuelve a revisar con `tx` (la oferta pudo cambiar mientras esperaba).
  const apagada = () => new ConflictError(MENSAJE_CORTESIA_APAGADA, 'PLANES_LIBRES_APAGADO')
  if (!planesLibresAbiertos(await ofertaVigente())) throw apagada()
  const revisar = async (tx: Prisma.TransactionClient) => {
    const vigente = await ofertaVigente(tx)
    if (!planesLibresAbiertos(vigente)) throw apagada()
    const plan = planDe(aV2(vigente.definition), i.planId)
    if (!plan) throw new NotFoundError('Ese plan no está en la oferta vigente. Elige otro.', 'PLAN_NO_ENCONTRADO')
    if (plan.id === 'FREE') throw new BadRequestError('La cortesía es de un plan de pago. Elige otro plan.', 'PLAN_GRATIS')
    const negocio = await tx.venue.findUnique({ where: { id: venueId }, select: { status: true } })
    if (!negocio) throw new NotFoundError('No encontramos ese negocio.', 'VENUE_NOT_FOUND')
    // Un demo no tiene planes (ya tiene todo); la prueba local tampoco nace en un demo (`empezarPruebaLocal`). Así un demo en vivo
    // nunca guarda contratos locales que frenarían su limpieza.
    if (DEMO_VENUE_STATUSES.includes(negocio.status))
      throw new ConflictError('Este negocio está en modo demo. Conviértelo antes de darle una cortesía.', 'NEGOCIO_EN_DEMO')
    const viva = await tx.contratoLocal.findFirst({
      where: { venueId, tipo: 'CORTESIA', planId: plan.id, endedAt: null, endsAt: { gt: new Date() } },
      select: { id: true },
    })
    if (viva) throw new ConflictError('Este negocio ya tiene una cortesía de ese plan. Corrige su fecha de fin.', 'CORTESIA_VIGENTE')
    return { daCobertura: true, vigente, plan }
  }
  return cambiarElPlan(venueId, revisar, async (tx, ahora, topeAntes, { vigente, plan }) => {
    const ganador = await planQueManda(venueId, ahora, tx)
    const contrato = await crearContratoLocal(tx, {
      venueId,
      tipo: 'CORTESIA',
      planId: plan.id,
      ofertaNumero: vigente.number,
      featureCodes: plan.features,
      seatCap: plan.usuarios,
      startsAt: ahora,
      endsAt: i.hasta,
      creadoPorId: staffId,
    })
    const auditar = (topeDespues: Tope) =>
      writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: 'PLAN_LOCAL_CORTESIA',
        entity: 'ContratoLocal',
        entityId: contrato.id,
        data: {
          antes: { planId: ganador.planId, fuente: ganador.fuente, tope: topeAntes },
          despues: { planId: plan.id, hasta: i.hasta.toISOString(), tope: topeDespues },
        },
      })
    return { resultado: contrato, auditar }
  })
}

/** Mueve el fin de la PRUEBA del negocio `dias` (1..365) desde SU fin, aunque ya haya pasado. */
export async function extenderPrueba(venueId: string, staffId: string, i: { dias: number }): Promise<ContratoLocal> {
  if (!(Number.isInteger(i.dias) && i.dias >= 1 && i.dias <= 365))
    throw new BadRequestError('Los días a extender deben ser un número entero de 1 a 365.', 'DIAS_INVALIDOS')
  const revisar = async (tx: Prisma.TransactionClient) => {
    const prueba = await tx.contratoLocal.findFirst({ where: { venueId, tipo: 'PRUEBA' } })
    if (!prueba) throw new NotFoundError('Este negocio no tiene una prueba que extender.', 'SIN_PRUEBA')
    if (prueba.endedAt) throw new ConflictError('Esta prueba ya terminó. No se puede extender.', 'CONTRATO_TERMINADO')
    return { daCobertura: true, prueba }
  }
  return cambiarElPlan(venueId, revisar, async (tx, _ahora, topeAntes, { prueba }) => {
    const hasta = new Date(prueba.endsAt.getTime() + i.dias * DIA_MS)
    const contrato = await moverFinDelContratoLocal(tx, prueba.id, hasta, prueba.revision, staffId)
    const auditar = async (topeDespues: Tope) =>
      writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: 'PLAN_LOCAL_PRUEBA_EXTENDIDA',
        entity: 'ContratoLocal',
        entityId: prueba.id,
        data: {
          dias: i.dias,
          antes: { endsAt: prueba.endsAt.toISOString(), revision: prueba.revision, tope: topeAntes },
          despues: { endsAt: contrato.endsAt.toISOString(), revision: contrato.revision, tope: topeDespues },
        },
      })
    return { resultado: contrato, auditar }
  })
}

/**
 * Corrige el fin de una PRUEBA, un PREPAGO o una CORTESIA con CAS por `revision` (409 `CONTRATO_CAMBIO`). Hacia atrás también; en o
 * antes de su inicio, lo termina (B3). Un PREPAGO sólo se acorta (Codex C r5): alargarlo da 409 `PREPAGO_NO_SE_ALARGA` antes de Stripe.
 */
export async function corregirFin(
  contratoId: string,
  staffId: string,
  i: { hasta: Date; revision: number; motivo: string },
): Promise<ContratoLocal> {
  // `venueId` no cambia nunca: se lee antes para saber qué candados tomar; lo demás se vuelve a leer dentro.
  const fuera = await prisma.contratoLocal.findUnique({ where: { id: contratoId }, select: { venueId: true } })
  if (!fuera) throw new NotFoundError('No encontramos ese plan.', 'CONTRATO_NO_ENCONTRADO')
  const revisar = async (tx: Prisma.TransactionClient) => {
    const antes = await tx.contratoLocal.findUnique({ where: { id: contratoId } })
    if (!antes) throw new NotFoundError('No encontramos ese plan.', 'CONTRATO_NO_ENCONTRADO')
    if (!CORREGIBLES.includes(antes.tipo))
      throw new BadRequestError('Sólo se corrige el fin de una prueba, un prepago o una cortesía.', 'CONTRATO_NO_CORREGIBLE')
    // Codex b1b r12 #7: una pantalla vieja (otra revisión) se rechaza antes de hablar con Stripe; el CAS de abajo lo vuelve a exigir.
    if (antes.revision !== i.revision) throw new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO')
    // Codex b1b r13 #7: un contrato ya terminado no se corrige; se dice antes de Stripe, como el escritor.
    if (antes.endedAt) throw new ConflictError('Este plan ya terminó.', 'CONTRATO_TERMINADO')
    // Codex C r5: un PREPAGO no se alarga; se dice antes de Stripe, como el escritor (que lo vuelve a exigir).
    if (antes.tipo === 'PREPAGO' && i.hasta > antes.endsAt) throw prepagoNoSeAlarga()
    // Alargar una PRUEBA o una CORTESIA da más cobertura local (revisión de Stripe); acortar (la «cortesía negativa») siempre se puede.
    return { daCobertura: i.hasta > antes.endsAt, antes }
  }
  const corregido = await cambiarElPlan(fuera.venueId, revisar, async (tx, _ahora, topeAntes, { antes }) => {
    const contrato = await moverFinDelContratoLocal(tx, contratoId, i.hasta, i.revision, staffId)
    // Codex C r7 #3: el mismo fin no cambió nada (misma revisión): sin bitácora de una corrección que no hubo.
    const auditar = async (topeDespues: Tope) => {
      if (contrato.revision === i.revision) return
      await writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId: antes.venueId,
        action: 'PLAN_LOCAL_FIN_CORREGIDO',
        entity: 'ContratoLocal',
        entityId: contratoId,
        data: {
          motivo: i.motivo,
          tipo: antes.tipo,
          antes: { endsAt: antes.endsAt.toISOString(), revision: i.revision, tope: topeAntes },
          despues: {
            endsAt: contrato.endsAt.toISOString(),
            revision: contrato.revision,
            terminado: !!contrato.endedAt,
            // M1: si la corrección lo terminó (en o antes de su inicio), el fin guardado es el inicio: queda también lo que se pidió.
            ...(contrato.endedAt ? { pedido: i.hasta.toISOString() } : {}),
            tope: topeDespues,
          },
        },
      })
    }
    return { resultado: contrato, auditar }
  })
  // Codex b1d r5 #2: después del commit, el aviso del día con el fin nuevo (la pasada de la mañana ya corrió). Mejor esfuerzo: sólo
  // registra PENDIENTE (lo manda el reintento de 5 min) y un fallo no deshace la corrección.
  await registrarAvisoDelDia(fuera.venueId, new Date()).catch(error =>
    logger.error('Avisos del plan: no se registró el aviso del día tras corregir el fin', { venueId: fuera.venueId, contratoId, error }),
  )
  return corregido
}
