/**
 * Planes libres D2 (E11): el barrido de los 3 días. Cuando la gracia de un plan local ya pasó (nunca antes), termina sus contratos
 * vencidos y, si ningún otro plan cubre al negocio, lo deja en Gratis (también `Venue.planTier`, para las apps viejas) con su auditoría;
 * después del commit pide el correo «Tu negocio pasó a Gratis». Lo corre la pasada de 5 min del vigilante (D3).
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
import { diaLocal, mandarAviso } from './avisosDelPlan.service'
import { finDeLasConcesiones, sincronizarTierDelNegocio, terminarContratoLocal } from './contratoLocal.service'
import { GRACIA_DIAS, planQueManda, TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadosDelPlan } from './planQueManda'

const DIA_MS = 86_400_000
const LOTE = 100
const PAGINAS_POR_PASADA = 20
/**
 * Contratos vencidos que se cierran por negocio en una vuelta.
 * ponytail: con más de 50 a la vez, la siguiente pasada cierra el resto y repite la auditoría y el aviso; hoy un negocio trae 1-3.
 */
const VENCIDOS_POR_NEGOCIO = 50

export interface ResultadoDelBarrido {
  revisados: number
  aGratis: string[]
  pospuestos: { venueId: string; motivo: 'CANDADO' }[]
}

/** Sin `endedAt` y con el fin de sus concesiones ya pasado: una PRORROGA en su `endsAt`; los demás, `endsAt` + GRACIA_DIAS. */
const vencidos = (ahora: Date): Prisma.ContratoLocalWhereInput => ({
  endedAt: null,
  OR: [
    { tipo: 'PRORROGA', endsAt: { lte: ahora } },
    { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(ahora.getTime() - GRACIA_DIAS * DIA_MS) } },
  ],
})

/** Todas las páginas de negocios con contratos vencidos (hasta 20 por pasada). Un negocio que falla no detiene a los demás. */
export async function barrerVencidos(ahora: Date): Promise<ResultadoDelBarrido> {
  const r: ResultadoDelBarrido = { revisados: 0, aGratis: [], pospuestos: [] }
  let despuesDe: string | null = null
  for (let pagina = 1; ; pagina++) {
    const where: Prisma.ContratoLocalWhereInput = { ...vencidos(ahora), ...(despuesDe ? { venueId: { gt: despuesDe } } : {}) }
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
        else if (resultado === 'CANDADO') r.pospuestos.push({ venueId, motivo: 'CANDADO' })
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
  if (r.aGratis.length || r.pospuestos.length) logger.info('Barrido de planes libres', r)
  return r
}

/**
 * UN negocio, en una transacción con los candados del plan sin esperar: termina sus contratos vencidos en el fin de sus concesiones y,
 * si después no manda ningún plan, lo deja en Gratis con su auditoría y registra el aviso PENDIENTE. El correo sale después del commit y
 * nunca tumba el barrido.
 */
export async function barrerNegocio(venueId: string, ahora: Date): Promise<'A_GRATIS' | 'SIGUE' | 'CANDADO'> {
  const corte = await prisma.$transaction(
    async tx => {
      if (!(await tomarCandadosDelPlan(tx, venueId, { esperar: false }))) return 'CANDADO' as const
      // Otra vez bajo el candado: otro barrido o una confirmación pudo cambiarlos desde la lectura de la pasada.
      const contratos = await tx.contratoLocal.findMany({
        where: { venueId, ...vencidos(ahora) },
        select: { id: true, tipo: true, endsAt: true },
        orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
        take: VENCIDOS_POR_NEGOCIO,
      })
      if (!contratos.length) return 'SIGUE' as const
      let fin = new Date(0)
      for (const c of contratos) {
        const cuando = finDeLasConcesiones(c)
        await terminarContratoLocal(tx, c.id, cuando)
        if (cuando > fin) fin = cuando
      }
      if ((await planQueManda(venueId, ahora, tx)).fuente !== 'NINGUNO') return 'SIGUE' as const
      // `terminarContratoLocal` ya lo escribió con su propio reloj; con el de la pasada queda en Gratis para las apps viejas.
      await sincronizarTierDelNegocio(tx, venueId, ahora)
      await writeLegacyActivityAuditTx(tx, {
        action: 'PLAN_PASO_A_GRATIS',
        entity: 'Venue',
        entityId: venueId,
        venueId,
        staffId: null,
        data: { contratos: contratos.map(c => c.id), fin: fin.toISOString() },
      })
      // El aviso se registra PENDIENTE con el corte: si el envío de después truena antes de registrarlo, el reintento lo encuentra.
      const negocio = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const paraFecha = diaLocal(fin, zonaValida(negocio?.timezone))
      await tx.avisoDelPlan.createMany({ data: [{ venueId, tipo: 'PASO_A_GRATIS', paraFecha }], skipDuplicates: true })
      return paraFecha
    },
    { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
  )
  if (!(corte instanceof Date)) return corte

  try {
    await mandarAviso(venueId, 'PASO_A_GRATIS', corte, undefined, ahora)
  } catch (error) {
    // El corte ya quedó: el aviso sigue PENDIENTE y lo retoma `reintentarAvisosPendientes`.
    logger.warn('Barrido de planes libres: el correo «pasó a Gratis» no salió; se reintenta después', { venueId, error })
  }
  return 'A_GRATIS'
}
