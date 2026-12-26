import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { carpetaDeLaApp } from '../../../scripts/lib/appsHermanas'

/** hz:125405d5:D2: desde un worktree la auditoría de permisos no encontraba las apps, contaba 0 y decía que todo estaba bien. */
describe('carpetaDeLaApp', () => {
  let taller: string
  const server = () => path.join(taller, 'avoqado-server')
  const git = (...args: string[]) => execFileSync('git', ['-C', server(), ...args], { stdio: 'pipe' })

  beforeAll(() => {
    taller = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apps-hermanas-')))
    fs.mkdirSync(server())
    fs.mkdirSync(path.join(taller, 'avoqado-tpv'))
    git('init', '-q')
    git('-c', 'user.name=prueba', '-c', 'user.email=prueba@example.test', 'commit', '-q', '--allow-empty', '-m', 'x')
    git('worktree', 'add', '-q', '.worktrees/tema')
    git('worktree', 'add', '-q', path.join(taller, 'fuera', 'otro'))
  })
  afterAll(() => fs.rmSync(taller, { recursive: true, force: true }))

  it.each([
    ['la carpeta principal', () => server()],
    ['un worktree dentro del repo', () => path.join(server(), '.worktrees/tema')],
    ['un worktree en otra carpeta', () => path.join(taller, 'fuera/otro')],
  ])('desde %s encuentra la app junto a la carpeta principal', (_, desde) => {
    expect(carpetaDeLaApp('avoqado-tpv', desde(), {})).toBe(path.join(taller, 'avoqado-tpv'))
  })

  it('si la app no está, lo dice (null) en vez de dar una carpeta que no existe', () => {
    expect(carpetaDeLaApp('avoqado-web-dashboard', server(), {})).toBeNull()
  })

  it('AVQ_<APP>_DIR manda: sirve para comparar contra el worktree de la otra app; si no existe, tampoco se inventa', () => {
    const otra = path.join(taller, 'fuera')
    expect(carpetaDeLaApp('avoqado-tpv', server(), { AVQ_TPV_DIR: otra })).toBe(otra)
    expect(carpetaDeLaApp('avoqado-tpv', server(), { AVQ_TPV_DIR: path.join(taller, 'no-existe') })).toBeNull()
  })
})
