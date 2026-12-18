/**
 * Planes libres D2 (E11): el barrido de los 3 días. Cuando la gracia de un plan local ya pasó (nunca antes), termina sus contratos
 * vencidos y, si ningún otro plan cubre al negocio, lo deja en Gratis (también `Venue.planTier`, para las apps viejas) con su auditoría
 * y el aviso «Tu negocio pasó a Gratis» PENDIENTE, que guarda el plan que mandaba justo antes del corte (Codex b1d r2 #2, r3 #2). El
 * correo no lo manda el barrido: sale por el reintento del trabajo (Codex b1d r1 #2, un Resend lento no frena el corte de los demás). Lo
 * corre la pasada de 5 min del vigilante (D3).
 *
 * También atiende los INICIOS (Codex b1d r4 #3): un contrato futuro cuyo `startsAt` ya llegó y nadie ha procesado
 * (`inicioProcesadoEn` nulo) se marca y el tier se vuelve a escribir, en la misma transacción y bajo los mismos candados. Sin eso, un
 * prepago que empieza tras un hueco de más de 3 días dejaba `Venue.planTier` en Gratis todo su periodo. Un inicio nunca es una baja: la
 * baja (Gratis + auditoría + aviso) sólo sigue a un vencimiento terminado. Ola 7 (Codex b1d r7 #2): al procesar un inicio también se
 * registra el «vence» del día que le toque (un periodo que empieza y termina hoy no lo tendría de nadie más). Lo que falla o encuentra el candado ocupado queda pendiente.
 * Ola 11 (Codex b1d r11 #2): lo mismo con una lectura incompleta del plan de AHORA (una versión que no se leyó): no corta ni escribe el
 * tier. Ola 12 (r12 #2): la del plan que terminó sólo da el nombre del aviso; si no sale completa, el texto genérico y el corte sigue.
 *
 * Decisiones (contexto del bloque D, 1, 3, 4 y 5): no busca CONFIRMANDO ni crea PRÓRROGAS (una confirmación en curso tiene los candados:
 * el barrido sale con CANDADO y vuelve en la siguiente pasada); no recorta el equipo (lo hace el vigilante 24 h después); «pasó a Gratis»
 * = tras terminar lo vencido, `planQueManda` dice NINGUNO (un Pro clásico o un híbrido vivo no pasan a Gratis).
 * Con el interruptor apagado no hay contratos locales: la pasada es una lectura vacía.
 */
import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { diaLocal, registrarAvisoDelDia } from './avisosDelPlan.service'
import { finDeLasConcesiones, sincronizarTierDelNegocio, terminarContratoLocal } from './contratoLocal.service'
import { GRACIA_DIAS, LecturaIncompletaError, planQueManda, TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadosDelPlan } from './planQueManda'

const DIA_MS = 86_400_000
const LOTE = 100
const PAGINAS_POR_PASADA = 20
/**
 * Contratos vencidos o con su inicio pendiente que se atienden por negocio en una vuelta.
 * ponytail: con más de 50 a la vez, la siguiente pasada atiende el resto y repite la auditoría y el aviso; hoy un negocio trae 1-3.
 */
const VENCIDOS_POR_NEGOCIO = 50

export interface ResultadoDelBarrido {
  revisados: number
  aGratis: string[]
  /** Negocios en los que se procesó un inicio y no hubo baja (sólo se corrigió el tier). */
  inicios: string[]
  pospuestos: { venueId: string; motivo: 'CANDADO' | 'LECTURA_INCOMPLETA' }[]
}

/**
 * Sin `endedAt` y: el fin de sus concesiones ya pasó (una PRORROGA en su `endsAt`; los demás, `endsAt` + GRACIA_DIAS) o su inicio ya
 * llegó y nadie lo ha procesado (índice parcial `ContratoLocal_inicioPendiente_idx`).
 */
const pendientes = (ahora: Date): Prisma.ContratoLocalWhereInput => ({
  endedAt: null,
  OR: [
    { tipo: 'PRORROGA', endsAt: { lte: ahora } },
    { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(ahora.getTime() - GRACIA_DIAS * DIA_MS) } },
    { inicioProcesadoEn: null, startsAt: { lte: ahora } },
  ],
})

/** Todas las páginas de negocios con algo pendiente (hasta 20 por pasada). Un negocio que falla no detiene a los demás. */
export async function barrerVencidos(ahora: Date): Promise<ResultadoDelBarrido> {
  const r: ResultadoDelBarrido = { revisados: 0, aGratis: [], inicios: [], pospuestos: [] }
  let despuesDe: string | null = null
  for (let pagina = 1; ; pagina++) {
    const where: Prisma.ContratoLocalWhereInput = { ...pendientes(ahora), ...(despuesDe ? { venueId: { gt: despuesDe } } : {}) }
    // Lectura de entrada con reintento (`.claude/rules/cron-jobs.md`): pura, segura de repetir.
    const grupos = await retry(() => prisma.contratoLocal.groupBy({ by: ['venueId'], where, orderBy: { venueId: 'asc' }, take: LOTE }), {
      retries: 2,
      initialDelay: 1500,
      shouldRetry: shouldRetryDbConnectionError,
      context: 'barrido-planes-libres.groupBy',
    })
    for (const { venueId } of grupos) {
      r.revisados += 1
      try {
        const resultado = await barrerNegocio(venueId, ahora)
        if (resultado === 'A_GRATIS') r.aGratis.push(venueId)
        else if (resultado === 'INICIO') r.inicios.push(venueId)
        else if (resultado === 'CANDADO' || resultado === 'LECTURA_INCOMPLETA') r.pospuestos.push({ venueId, motivo: resultado })
      } catch (error) {
        logger.error('Barrido de planes libres: negocio fallido (la siguiente pasada lo repite)', { venueId, error })
      }
    }
    if (grupos.length < LOTE) break
    if (pagina === PAGINAS_POR_PASADA) {
      logger.warn(`Barrido de planes libres: llegó al tope de ${PAGINAS_POR_PASADA} páginas; lo demás lo toma la siguiente pasada`, {
        revisados: r.revisados,
      })
      break
    }
    despuesDe = grupos[grupos.length - 1].venueId
  }
  if (r.aGratis.length || r.inicios.length || r.pospuestos.length) logger.info('Barrido de planes libres', r)
  return r
}

/**
 * UN negocio, en una transacción con los candados del plan sin esperar: termina sus contratos vencidos en el fin de sus concesiones,
 * marca sus inicios pendientes y escribe el tier UNA vez; si hubo un vencimiento y después no manda ningún plan, lo deja en Gratis con
 * su auditoría y registra el aviso PENDIENTE (el correo lo manda el reintento). Un solo reloj bajo el candado, el de este momento (o
 * `ahora`, si va adelante), elige lo pendiente y decide «qué manda ahora»: la pasada pudo empezar minutos antes, un plan que empezó
 * mientras tanto ya cubre al negocio (Codex b1d r1 #1), y otro contrato pegado que venció mientras tanto se cierra en esta misma vuelta,
 * con una sola auditoría y su `fin` (r2 #4).
 */
export async function barrerNegocio(
  venueId: string,
  ahora: Date,
): Promise<'A_GRATIS' | 'INICIO' | 'SIGUE' | 'CANDADO' | 'LECTURA_INCOMPLETA'> {
  return prisma
    .$transaction(
      async tx => {
        if (!(await tomarCandadosDelPlan(tx, venueId, { esperar: false }))) return 'CANDADO' as const
        const reloj = new Date(Math.max(ahora.getTime(), Date.now()))
        // Otra vez bajo el candado: otro barrido o una confirmación pudo cambiarlos desde la lectura de la pasada.
        const filas = await tx.contratoLocal.findMany({
          where: { venueId, ...pendientes(reloj) },
          select: { id: true, tipo: true, planId: true, startsAt: true, endsAt: true, inicioProcesadoEn: true },
          orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
          take: VENCIDOS_POR_NEGOCIO,
        })
        if (!filas.length) return 'SIGUE' as const
        const contratos = filas.filter(c => finDeLasConcesiones(c) <= reloj)
        const inicios = filas.filter(c => c.inicioProcesadoEn === null && c.startsAt <= reloj).map(c => c.id)
        let fin = new Date(0)
        let planId: string | null = null
        if (contratos.length) {
          let delUltimo: string | null = null
          for (const c of contratos) {
            const cuando = finDeLasConcesiones(c)
            if (cuando >= fin) {
              fin = cuando
              delUltimo = c.planId
            }
          }
          // El plan del aviso: el que MANDABA justo antes del corte, con la regla de rango de `planQueManda` (con dos que terminan juntos,
          // el de rango más alto; Codex b1d r3 #2). Se pregunta ANTES de terminarlos. Si no mandaba uno de estos contratos (no debería), el
          // del contrato que termina en `fin`; con varios, el último en este orden. Ola 12 (Codex b1d r12 #2): es sólo el NOMBRE del correo
          // y de la auditoría; si esa lectura (histórica) no sale completa, el texto genérico («Tu plan terminó», `planId` null) y el corte
          // sigue. Lo que decide, la cobertura de ahora (`cubierto` y el tier), sigue estricto.
          const mandaba = await planQueManda(venueId, new Date(fin.getTime() - 1), tx).catch(error => {
            if (!(error instanceof LecturaIncompletaError)) throw error
            logger.warn('Barrido de planes libres: no se pudo leer el plan que terminó; el aviso sale con el texto genérico', { venueId })
            return null
          })
          planId = !mandaba ? null : mandaba.fuente === 'LOCAL' || mandaba.fuente === 'HIBRIDO' ? mandaba.planId : delUltimo
          for (const c of contratos) await terminarContratoLocal(tx, c.id, finDeLasConcesiones(c), null, { sinTier: true })
        }
        if (inicios.length)
          await tx.contratoLocal.updateMany({ where: { id: { in: inicios }, inicioProcesadoEn: null }, data: { inicioProcesadoEn: reloj } })
        const cubierto = (await planQueManda(venueId, reloj, tx)).fuente !== 'NINGUNO'
        await sincronizarTierDelNegocio(tx, venueId, reloj)
        // Ola 7 (Codex b1d r7 #2): un periodo que empieza hoy pudo terminar hoy o mañana (un prepago de 21:00 a 23:00) y nadie registró su
        // «vence»: quien lo creó lo vio futuro y la pasada del día ya corrió. Se registra aquí, en esta transacción y con este reloj.
        if (inicios.length) await registrarAvisoDelDia(venueId, reloj, tx)
        // Una corrección del tier por un inicio nunca es una baja: sin vencimiento terminado no hay auditoría ni aviso.
        if (!contratos.length || cubierto) return inicios.length ? ('INICIO' as const) : ('SIGUE' as const)
        await writeLegacyActivityAuditTx(tx, {
          action: 'PLAN_PASO_A_GRATIS',
          entity: 'Venue',
          entityId: venueId,
          venueId,
          staffId: null,
          // `planId` null: no se pudo leer el plan que terminó (ola 12), el aviso dice «Tu plan».
          data: { contratos: contratos.map(c => c.id), fin: fin.toISOString(), planId },
        })
        // El aviso se registra PENDIENTE con el corte y el plan que terminó en él; lo manda el reintento del trabajo.
        const negocio = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
        const paraFecha = diaLocal(fin, zonaValida(negocio?.timezone))
        await tx.avisoDelPlan.createMany({ data: [{ venueId, tipo: 'PASO_A_GRATIS', paraFecha, planId }], skipDuplicates: true })
        return 'A_GRATIS' as const
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    .catch(error => {
      // Ola 11: una lectura incompleta del plan deshace la vuelta entera (nada cortado ni escrito); la siguiente pasada la repite.
      if (!(error instanceof LecturaIncompletaError)) throw error
      logger.warn('Barrido de planes libres: lectura incompleta del plan; el negocio queda para la siguiente pasada', { venueId })
      return 'LECTURA_INCOMPLETA' as const
    })
}
