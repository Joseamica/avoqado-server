import { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { runAvisoAltasAMedias } from '../services/superadmin/altasAMedias.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

const TIMEZONE = 'America/Mexico_City'

/**
 * Planes editables B3: el aviso interno de cada mañana con quienes se registraron ayer y no terminaron el alta. Cada 15 minutos todo
 * el día: el servicio aparta y manda de 8:00 a 11:59 de CDMX, y a cualquier hora termina lo que un proceso muerto o un fallo de
 * Resend dejó a medias (`runAvisoAltasAMedias`). Sólo trabaja en el servicio de producción o, fuera de él, con
 * `ALTAS_A_MEDIAS_SANDBOX=true` y su buzón de prueba: sin eso la vuelta termina al instante sin leer nada.
 *
 * 🔴 La lectura de conexión con reintento de `.claude/rules/cron-jobs.md` vive en el servicio, alrededor de la primera lectura de la
 * vuelta, que es pura. El envío y las marcas nunca se reintentan a ciegas: un reintento pasa por el renglón apartado y su llave.
 */
export class AltasAMediasJob {
  private job: CronJob | null = null
  private isRunning = false

  constructor() {
    // 🔴 `scheduleJob`, no `new CronJob`: cada línea de log de una vuelta lleva el nombre de la tarea y su correlationId.
    this.job = scheduleJob(
      'altas-a-medias',
      DATABASE_JOB_SCHEDULES.altasAMedias,
      async () => {
        await this.run()
      },
      null,
      false,
      TIMEZONE,
    )
  }

  start(): void {
    this.job?.start()
  }

  stop(): void {
    this.job?.stop()
  }

  async run(): Promise<void> {
    // El renglón apartado ya impide un doble envío; esto sólo le ahorra el trabajo a una vuelta que se encima con la anterior.
    if (this.isRunning) return
    this.isRunning = true
    try {
      await runAvisoAltasAMedias(new Date())
    } catch (err) {
      // Última red: una vuelta nunca tumba el proceso. Lo apartado queda en su renglón y la vuelta siguiente lo retoma.
      logger.error('[altas-a-medias] El aviso de las altas a medias falló', { err })
    } finally {
      this.isRunning = false
    }
  }
}

export const altasAMediasJob = new AltasAMediasJob()
