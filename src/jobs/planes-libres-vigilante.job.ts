import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { mandarAvisosDelDia, reintentarAvisosPendientes } from '../services/planesLibres/avisosDelPlan.service'
import { barrerVencidos } from '../services/planesLibres/barrido.service'
import { conciliarTiers, type ResultadoDelConciliador } from '../services/planesLibres/conciliadorDelTier.service'
import { pasadaDelVigilante, type ResultadoDelVigilante } from '../services/planesLibres/vigilante.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

type CronHandle = Pick<CronJob, 'start' | 'stop'>

/**
 * Planes libres: el trabajo de cada 5 min y el de los avisos del día. Lo que hace cada pieza está en su servicio; aquí sólo los horarios,
 * el orden y que dos vueltas del mismo horario no se encimen. Corre siempre, con el interruptor apagado también: sin contratos locales
 * las lecturas salen vacías.
 *
 * - Cada 5 min (`runNow`): el barrido de los 3 días (D2) → el vigilante del equipo (D8), y al final se lanza, SIN esperarlo, el
 *   reintento de correos pendientes (D4; ahí sale también «pasó a Gratis», que el barrido sólo deja PENDIENTE). Así un Resend lento no
 *   frena el corte ni el vigilante de la siguiente vuelta (Codex b1d r1 #2). El reintento tiene su propia guarda: dos no se enciman. El
 *   barrido y el reintento, cada uno en su try/catch; el vigilante, como antes: su error sale (el horario lo registra), igual que su
 *   resultado. Ola 9: también se lanza, sin esperarlo y con su propia guarda, el conciliador del tier (deja `Venue.planTier` igual al
 *   plan que manda en TODOS los negocios marcados); va aparte del barrido y del recorte del equipo, y su error sólo se registra.
 * - Cada hora de 9 a 20 (`runAvisos`): los avisos del día (D4), con su propia guarda.
 */
export class PlanesLibresVigilanteJob {
  private readonly cron: CronHandle
  private readonly cronAvisos: CronHandle
  private corriendo = false
  private corriendoAvisos = false
  private reintentando = false
  private conciliando = false

  constructor(deps: { cron?: CronHandle; cronAvisos?: CronHandle } = {}) {
    this.cron =
      deps.cron ??
      scheduleJob(
        'planes-libres-vigilante',
        DATABASE_JOB_SCHEDULES.planesLibresVigilante,
        () => {
          void this.runNow().catch(error => logger.error('Vigilante de planes libres falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
    this.cronAvisos =
      deps.cronAvisos ??
      scheduleJob(
        'planes-libres-avisos',
        DATABASE_JOB_SCHEDULES.planesLibresAvisos,
        () => {
          void this.runAvisos().catch(error => logger.error('Avisos del plan libre fallaron', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    this.cronAvisos.start()
    logger.info('Vigilante de planes libres iniciado')
  }

  stop(): void {
    this.cron.stop()
    this.cronAvisos.stop()
  }

  /** Devuelve lo del vigilante, o `null` si otra vuelta sigue corriendo (dos barridos a la vez no se encimen). */
  async runNow(): Promise<ResultadoDelVigilante | null> {
    if (this.corriendo) return null
    this.corriendo = true
    try {
      await this.paso('el barrido de contratos vencidos', async () => {
        const r = await barrerVencidos(new Date())
        if (r.aGratis.length > 0 || r.pospuestos.length > 0) {
          logger.info('Planes libres: el barrido cerró contratos vencidos', {
            revisados: r.revisados,
            aGratis: r.aGratis,
            pospuestos: r.pospuestos,
          })
        }
      })
      return await pasadaDelVigilante()
    } finally {
      this.corriendo = false
      void this.reintentar()
      void this.conciliar()
    }
  }

  /** El conciliador del tier (ola 9); `null` si el anterior sigue en pie o falló (el error se registra, nunca sale). */
  async conciliar(): Promise<ResultadoDelConciliador | null> {
    if (this.conciliando) return null
    this.conciliando = true
    let r: ResultadoDelConciliador | null = null
    try {
      await this.paso('el conciliador del tier', async () => {
        r = await conciliarTiers(new Date())
      })
    } finally {
      this.conciliando = false
    }
    return r
  }

  /** Los correos pendientes, fuera de la vuelta: nadie lo espera y, si el anterior sigue en pie, no lanza otro. */
  private async reintentar(): Promise<void> {
    if (this.reintentando) return
    this.reintentando = true
    try {
      await this.paso('el reintento de avisos pendientes', async () => {
        const mandados = await reintentarAvisosPendientes(new Date())
        if (mandados > 0) logger.info('Planes libres: avisos pendientes enviados', { mandados })
      })
    } finally {
      this.reintentando = false
    }
  }

  /** Los avisos del día; `null` si la corrida anterior sigue en pie. Un error sale para que el horario lo registre. */
  async runAvisos(): Promise<{ enviados: number } | null> {
    if (this.corriendoAvisos) return null
    this.corriendoAvisos = true
    try {
      const r = await mandarAvisosDelDia(new Date())
      if (r.enviados > 0) logger.info('Planes libres: avisos del día enviados', { enviados: r.enviados })
      return r
    } finally {
      this.corriendoAvisos = false
    }
  }

  private async paso(nombre: string, hacer: () => Promise<void>): Promise<void> {
    try {
      await hacer()
    } catch (error) {
      logger.error(`Planes libres: falló ${nombre}`, { error })
    }
  }
}

export const planesLibresVigilanteJob = new PlanesLibresVigilanteJob()
