import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'

const VARIABLE = { 'avoqado-web-dashboard': 'AVQ_DASHBOARD_DIR', 'avoqado-tpv': 'AVQ_TPV_DIR' } as const
export type AppHermana = keyof typeof VARIABLE

/**
 * Dónde está otra app, o `null` si no está. Las apps viven junto a la carpeta PRINCIPAL del servidor, no junto a un worktree
 * (hz:125405d5:D2). `AVQ_DASHBOARD_DIR` y `AVQ_TPV_DIR` mandan: para comparar contra el worktree de la otra app.
 */
export function carpetaDeLaApp(app: AppHermana, raizDelServidor: string, env: NodeJS.ProcessEnv = process.env): string | null {
  let carpeta = env[VARIABLE[app]]
  if (!carpeta) {
    let principal = raizDelServidor
    try {
      const gitComun = execFileSync('git', ['-C', raizDelServidor, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      principal = path.dirname(gitComun)
    } catch {
      // sin git (una copia suelta): junto a esta carpeta
    }
    carpeta = path.join(principal, '..', app)
  }
  carpeta = path.resolve(carpeta)
  return fs.existsSync(carpeta) ? carpeta : null
}
