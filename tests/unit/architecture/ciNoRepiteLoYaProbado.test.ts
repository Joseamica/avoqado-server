import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'

// El push a develop no repite el CI que el PR ya pasó con el MISMO contenido (hz:8095744c:D7, 27-dic-2026). Lo peligroso es
// saltarse algo que no se probó, así que se corre el paso de verdad contra un `gh` de mentira. Y nunca se salta fuera de develop.

const RAIZ = path.resolve(__dirname, '../../..')
const workflow = parse(fs.readFileSync(path.join(RAIZ, '.github/workflows/ci-cd.yml'), 'utf8'))
const revisa = workflow.jobs.repetido
const paso = revisa.steps[0]
const PRUEBAS = ['test-and-build', 'unit-tests', 'api-tests']

const SHA = 'a'.repeat(40)
const RAMA = 'b'.repeat(40)
const UNION = 'c'.repeat(40)
const NOMBRES: string[] = PRUEBAS.map(p => workflow.jobs[p].name)

type Caso = {
  arbol?: string
  base?: string
  fork?: boolean
  artefactos?: string[]
  directo?: boolean
  cae?: string
  /** Lo que cambia de cada trabajo de pruebas del PR: cómo terminó y hace cuántas horas. */
  trabajos?: Record<string, { conclusion?: string; horas?: number }>
}

/** Las respuestas de GitHub, por ruta; el `gh` de mentira les aplica el mismo --jq con jq. */
function corre(c: Caso = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-sin-repetir-'))
  try {
    const repo = 'x/y'
    const commit = (arbol: string, base: string) => ({ tree: { sha: arbol }, parents: [{ sha: base }, { sha: RAMA }] })
    const hace = (horas: number) => new Date(Date.now() - horas * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z')
    const corrida = { id: 7, repository: { full_name: repo }, head_repository: { full_name: c.fork ? 'otro/y' : repo } }
    const respuestas: Record<string, unknown> = {
      [`git/commits/${SHA}`]: c.directo ? { tree: { sha: 'arbol-1' }, parents: [{ sha: 'develop-1' }] } : commit('arbol-1', 'develop-1'),
      [`git/commits/${UNION}`]: commit(c.arbol ?? 'arbol-1', c.base ?? 'develop-1'),
      corridas: { workflow_runs: [corrida] },
      artefactos: { artifacts: (c.artefactos ?? ['rojos-unitarias', `build-files-${UNION}`]).map(name => ({ name })) },
      trabajos: {
        jobs: [
          ...NOMBRES.map(name => ({
            name,
            conclusion: c.trabajos?.[name]?.conclusion ?? 'success',
            completed_at: hace(c.trabajos?.[name]?.horas ?? 1),
          })),
          { name: '👀 PR Preview & Quality Report', conclusion: 'success', completed_at: hace(0) },
          { name: '🏭 Deploy to Production', conclusion: 'skipped', completed_at: hace(0) },
        ],
      },
    }
    fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(respuestas))
    fs.writeFileSync(
      path.join(dir, 'gh'),
      `#!/usr/bin/env bash
ruta="\${2#repos/x/y/}"
case "$ruta" in
  git/commits/*) llave="$ruta" ;;
  *event=pull_request*status=success*head_sha=${RAMA}*) llave=corridas ;;
  */artifacts*) llave=artefactos ;;
  */jobs*) llave=trabajos ;;
  *) echo "ruta inesperada: $ruta" >&2; exit 1 ;;
esac
[ "$llave" = "${c.cae ?? 'nada'}" ] && { echo "HTTP 502" >&2; exit 1; }
jq --arg k "$llave" '.[$k]' "${dir}/r.json" | jq -r "$4"
`,
      { mode: 0o755 },
    )
    const salida = path.join(dir, 'salida')
    fs.writeFileSync(salida, '')
    // Que truene es una respuesta válida: el paso trae continue-on-error y sin liga se prueba todo.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', paso.run], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: repo,
        GITHUB_SHA: SHA,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_OUTPUT: salida,
      },
      encoding: 'utf8',
    })
    // Sólo truena donde el caso lo pide; así un error del script no pasa por «ante la duda».
    expect([r.status, r.stderr]).toEqual(c.cae ? [1, expect.stringContaining('HTTP 502')] : [0, ''])
    return fs.readFileSync(salida, 'utf8').trim()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('CI: el push a develop no repite lo que ya salió en verde', () => {
  const [CONSTRUIR, UNITARIAS, API] = NOMBRES

  it('el PR probó exactamente esta unión y todo salió en verde: no se repite', () => {
    expect(corre()).toBe('verde=https://github.com/x/y/actions/runs/7')
  })

  it.each<[string, Caso]>([
    ['el PR probó otro contenido', { arbol: 'arbol-2' }],
    ['develop se movió, o el PR iba hacia otra rama', { base: 'main-1' }],
    ['alguien subió directo a develop', { directo: true }],
    ['una de sus pruebas es de hace más de un día, aunque lo demás se haya repetido hoy', { trabajos: { [UNITARIAS]: { horas: 25 } } }],
    ['sus pruebas se habían saltado', { trabajos: { [CONSTRUIR]: { conclusion: 'skipped' }, [UNITARIAS]: { conclusion: 'skipped' } } }],
    ['una prueba informativa salió en rojo', { trabajos: { [API]: { conclusion: 'failure' } } }],
    ['el PR viene de una copia ajena del repo', { fork: true }],
    ['el PR no dejó dicho qué unión probó', { artefactos: ['rojos-unitarias'] }],
    ['GitHub no contesta el commit', { cae: `git/commits/${SHA}` }],
    ['GitHub no contesta la unión que probó el PR', { cae: `git/commits/${UNION}` }],
    ['GitHub no contesta las corridas del PR', { cae: 'corridas' }],
    ['GitHub no contesta los artefactos', { cae: 'artefactos' }],
    ['GitHub no contesta los trabajos', { cae: 'trabajos' }],
  ])('ante la duda, se prueba todo: %s', (_, caso) => {
    expect(corre(caso)).toBe('')
  })

  it('sólo se busca en un push a develop y en su primer intento: PR, main, carriles y «Re-run» prueban todo', () => {
    const js = String(paso.if)
      .replace(/github\.event_name/g, 'c.evento')
      .replace(/github\.run_attempt/g, 'c.intento')
      .replace(/github\.ref/g, 'c.ref')
      .replace(/==/g, '===')
    const busca = (evento: string, ref: string, intento = 1) => new Function('c', `return (${js})`)({ evento, ref, intento })
    expect(busca('push', 'refs/heads/develop')).toBe(true)
    expect(busca('push', 'refs/heads/develop', 2)).toBe(false)
    expect(busca('push', 'refs/heads/main')).toBe(false)
    expect(busca('push', 'refs/heads/ci/algo')).toBe(false)
    expect(busca('pull_request', 'refs/pull/7/merge')).toBe(false)
    expect(busca('workflow_dispatch', 'refs/heads/main')).toBe(false)
  })

  it('el trabajo que busca corre siempre: si se saltara, GitHub se saltaría también el despliegue', () => {
    expect(revisa.if).toBeUndefined()
    expect(paso['continue-on-error']).toBe(true)
  })

  it('las pruebas sólo se saltan con una liga a la corrida verde; si la búsqueda se cae, corren', () => {
    for (const nombre of PRUEBAS) {
      const trabajo = workflow.jobs[nombre]
      expect(trabajo.needs).toBe('repetido')
      expect(trabajo.if).toBe("${{ !cancelled() && needs.repetido.outputs.verde == '' }}")
    }
  })

  // Con «rojos ajenos» en `decide`, un PR puede salir verde con un rojo heredado de develop. Saltarse la corrida de develop lo
  // enseñaría verde, y con develop en verde se publica. Antes de prenderlo, que esta búsqueda descarte esas corridas.
  it('«rojos ajenos» sigue en sombra', () => {
    const modos = PRUEBAS.flatMap(n => workflow.jobs[n].steps).flatMap((p: any) => p.env?.ROJOS_AJENOS_MODO ?? [])
    expect(modos).toEqual(['sombra', 'sombra'])
  })
})
