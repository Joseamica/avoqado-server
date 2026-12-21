// Rojos que no son del PR (hz:a001a134:D13): el veredicto del CI a partir del JSON de Jest. Un error REAL del PR nunca sale verde.
import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'

const { decidir, leerResultado, firmaDe, MAX_ARCHIVOS_A_REPETIR } = require('../../../scripts/ci/rojos-ajenos.cjs')

const RAIZ = '/repo'
const MSG = 'Error: expect(received).toBe(expected)\n\nExpected: 3\nReceived: 2\n    at Object.<anonymous> (/repo/tests/a.test.ts:45:12)'
const caso = (fullName: string, status = 'passed', mensaje = MSG) => ({
  fullName,
  status,
  failureMessages: status === 'failed' ? [mensaje] : [],
})
const archivo = (ruta: string, casos: any[], extra: Record<string, unknown> = {}) => ({
  name: `${RAIZ}/${ruta}`,
  status: casos.some(c => c.status === 'failed') ? 'failed' : 'passed',
  message: casos.flatMap(c => c.failureMessages ?? []).join('\n'),
  assertionResults: casos,
  ...extra,
})
const TODO = (ruta: string) => `${ruta} › (todo el archivo)`
const salida = (...archivos: any[]) => ({ success: archivos.every(a => a.status === 'passed'), testResults: archivos })

const VERDE = salida(archivo('tests/a.test.ts', [caso('A › falla'), caso('A › pasa')]))
const ROJO_A = salida(archivo('tests/a.test.ts', [caso('A › falla', 'failed'), caso('A › pasa')]))
const FIRMA_A = firmaDe(MSG)
const una = (json: unknown, codigo = 1, grupo = 1) => [{ grupo, codigo, json }]
const otra = (json: unknown, codigo = json && (json as any).success === false ? 1 : 0) => ({ codigo, json })
const nadaQueRepetir = () => {
  throw new Error('no debió repetir')
}

describe('rojos ajenos: el veredicto', () => {
  it('todo verde → verde, sin repetir', () => {
    expect(decidir({ corridas: una(VERDE, 0), raiz: RAIZ, modo: 'pr', repetir: nadaQueRepetir })).toMatchObject({ verde: true, final: [] })
  })

  describe('lo que no cuadra se queda ROJO (Codex r1 #5)', () => {
    it.each([
      ['jest se cayó sin JSON', una(null, 134)],
      ['jest salió con 0 sin JSON', una(null, 0)],
      ['jest se interrumpió', una({ ...ROJO_A, wasInterrupted: true })],
      ['jest salió con 1 sin ningún caso fallido', una(VERDE, 1)],
      ['jest salió con 0 pero reporta fallos', una(ROJO_A, 0)],
    ])('%s', (_n, corridas) => {
      expect(decidir({ corridas, raiz: RAIZ, modo: 'pr', repetir: nadaQueRepetir }).verde).toBe(false)
    })
  })

  describe('al azar', () => {
    it('falla y PASA al repetirlo → verde, con el caso en alAzar; repite sólo ese archivo, con su grupo', () => {
      const repetidos: Array<[number, string[]]> = []
      const r = decidir({
        corridas: una(ROJO_A, 1, 2),
        raiz: RAIZ,
        modo: 'push',
        repetir: (g: number, a: string[]) => (repetidos.push([g, a]), otra(VERDE)),
      })
      expect(repetidos).toEqual([[2, ['tests/a.test.ts']]])
      expect(r).toMatchObject({ verde: true, alAzar: ['tests/a.test.ts › A › falla'], final: [] })
    })

    it('un error real: falla también al repetirlo → ROJO', () => {
      const r = decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => otra(ROJO_A) })
      expect(r.verde).toBe(false)
      expect(r.final).toContainEqual({ caso: 'tests/a.test.ts › A › falla', firma: FIRMA_A })
    })

    it('un caso que se SALTA en el segundo intento no cuenta como que pasó (Codex r1 #5 y #6)', () => {
      const saltado = salida(archivo('tests/a.test.ts', [caso('A › falla', 'pending'), caso('A › pasa')]))
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => otra(saltado) }).verde).toBe(false)
    })

    it('un fallo NUEVO en el segundo intento también cuenta como rojo', () => {
      const otro = salida(archivo('tests/a.test.ts', [caso('A › falla'), caso('A › otra', 'failed')]))
      const r = decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => otra(otro) })
      expect(r.verde).toBe(false)
      expect(r.final.map((f: any) => f.caso)).toContain('tests/a.test.ts › A › otra')
    })

    it('si el segundo intento se cae sin JSON, queda el rojo del primero', () => {
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => otra(null, 1) }).verde).toBe(false)
    })

    it(`con más de ${MAX_ARCHIVOS_A_REPETIR} archivos rojos no se repite nada: es del PR`, () => {
      const muchos = salida(
        ...Array.from({ length: MAX_ARCHIVOS_A_REPETIR + 1 }, (_, i) => archivo(`tests/${i}.test.ts`, [caso('x', 'failed')])),
      )
      expect(decidir({ corridas: una(muchos), raiz: RAIZ, modo: 'push', repetir: nadaQueRepetir }).verde).toBe(false)
    })

    it('en main (estricto) no se repite nada (Codex r1 #1)', () => {
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'estricto', repetir: nadaQueRepetir }).verde).toBe(false)
    })

    it('si el PR tocó ese archivo de prueba, su flaqueza es del PR → ROJO (Codex r1 #1)', () => {
      const r = decidir({
        corridas: una(ROJO_A),
        raiz: RAIZ,
        modo: 'pr',
        repetir: () => otra(VERDE),
        archivosDelPr: () => new Set(['tests/a.test.ts']),
      })
      expect(r.verde).toBe(false)
    })

    it('si no se sabe qué tocó el PR, no hay al azar en el PR', () => {
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'pr', repetir: () => otra(VERDE), archivosDelPr: () => null }).verde).toBe(
        false,
      )
    })

    it('en un PR que no tocó el archivo, sí', () => {
      const r = decidir({
        corridas: una(ROJO_A),
        raiz: RAIZ,
        modo: 'pr',
        repetir: () => otra(VERDE),
        archivosDelPr: () => new Set(['src/x.ts']),
      })
      expect(r.verde).toBe(true)
    })
  })

  describe('heredado de develop (sólo en un PR hacia develop)', () => {
    const develop = (fallidos: Array<[string, string]>) => () => ({
      corrida: 123,
      fallidos: new Map([...fallidos, ...fallidos.map(([c, f]): [string, string] => [TODO(c.split(' › ')[0]), f])]),
    })
    const base = { raiz: RAIZ, modo: 'pr', repetir: () => otra(ROJO_A), archivosDelPr: () => new Set(['src/x.ts']) }

    it('el mismo caso falló IGUAL (misma firma) en develop → verde, marcado como heredado', () => {
      const r = decidir({ ...base, corridas: una(ROJO_A), develop: develop([['tests/a.test.ts › A › falla', FIRMA_A]]) })
      expect(r).toMatchObject({ verde: true, heredado: ['tests/a.test.ts › A › falla'] })
    })

    it('el mismo caso falló DISTINTO en develop (otra firma) → ROJO (Codex r1 #4)', () => {
      const otra = firmaDe('Error: otra cosa\n    at Object.<anonymous> (/repo/tests/a.test.ts:80:3)')
      expect(decidir({ ...base, corridas: una(ROJO_A), develop: develop([['tests/a.test.ts › A › falla', otra]]) }).verde).toBe(false)
    })

    it('si sólo una parte ya fallaba en develop → ROJO', () => {
      const dos = salida(archivo('tests/a.test.ts', [caso('A › falla', 'failed'), caso('A › mía', 'failed')]))
      const r = decidir({
        ...base,
        corridas: una(dos),
        repetir: () => otra(dos),
        develop: develop([['tests/a.test.ts › A › falla', FIRMA_A]]),
      })
      expect(r.verde).toBe(false)
    })

    it('si el PR tocó la prueba, no es heredado → ROJO', () => {
      const r = decidir({
        ...base,
        archivosDelPr: () => new Set(['tests/a.test.ts']),
        corridas: una(ROJO_A),
        develop: develop([['tests/a.test.ts › A › falla', FIRMA_A]]),
      })
      expect(r.verde).toBe(false)
    })

    it('sin lista de develop del commit base (falta, otra corrida o no se pudo comprobar) → ROJO (Codex r1 #2 y #3)', () => {
      expect(decidir({ ...base, corridas: una(ROJO_A), develop: () => null }).verde).toBe(false)
    })

    it('en un push (develop o ci/) nunca hay heredado: develop se queda rojo', () => {
      const r = decidir({ ...base, modo: 'push', corridas: una(ROJO_A), develop: develop([['tests/a.test.ts › A › falla', FIRMA_A]]) })
      expect(r.verde).toBe(false)
    })
  })

  describe('lo que deja la duda en ROJO (Codex r2)', () => {
    const develop = () => ({ corrida: 1, fallidos: new Map([['tests/a.test.ts › A › falla', FIRMA_A]]) })
    const base = { raiz: RAIZ, modo: 'pr', archivosDelPr: () => new Set(['src/x.ts']), develop }

    it('dos casos con el MISMO nombre: no se sabe cuál pasó → ni al azar (#1)', () => {
      const gemelos = (s1: string, s2: string) => salida(archivo('tests/a.test.ts', [caso('A › falla', s1), caso('A › falla', s2)]))
      expect(decidir({ ...base, corridas: una(gemelos('failed', 'passed')), repetir: () => otra(gemelos('passed', 'failed')) }).verde).toBe(
        false,
      )
    })

    it('la repetición no corrió el archivo que se le pidió → ni al azar ni heredado (#3)', () => {
      const otroArchivo = salida(archivo('tests/b.test.ts', [caso('B › x')]))
      expect(decidir({ ...base, corridas: una(ROJO_A), repetir: () => otra(otroArchivo) }).verde).toBe(false)
    })

    it('la repetición salió con un código que no cuadra con su JSON → ni al azar ni heredado (#3)', () => {
      expect(decidir({ ...base, corridas: una(ROJO_A), repetir: () => otra(VERDE, 1) }).verde).toBe(false)
      expect(decidir({ ...base, corridas: una(ROJO_A), repetir: () => otra(ROJO_A, 0) }).verde).toBe(false)
    })

    it('la repetición se cayó y develop fallaba igual: aun así no es heredado (#3)', () => {
      expect(decidir({ ...base, corridas: una(ROJO_A), repetir: () => otra(null, 1) }).verde).toBe(false)
    })

    it('al repetir falló por OTRA causa: no se compara con develop (#4)', () => {
      const distinto = salida(
        archivo('tests/a.test.ts', [caso('A › falla', 'failed', 'Error: otra cosa\n    at x (/repo/tests/a.test.ts:9:1)')]),
      )
      expect(decidir({ ...base, corridas: una(ROJO_A), repetir: () => otra(distinto) }).verde).toBe(false)
    })

    it('un archivo que no llegó a correr nunca se exime, aunque develop fallara igual (#2)', () => {
      const noCorrio = salida(archivo('tests/a.test.ts', [], { status: 'failed', failureMessage: 'Cannot find module x' }))
      const dev = () => ({ corrida: 1, fallidos: new Map([['tests/a.test.ts › (el archivo no corrió)', firmaDe('Cannot find module x')]]) })
      expect(decidir({ ...base, corridas: una(noCorrio), repetir: () => otra(noCorrio), develop: dev }).verde).toBe(false)
    })

    it('un error extra fuera de las pruebas (afterAll) cambia el archivo: no es heredado (Codex r3 #4)', () => {
      const conAfterAll = salida(
        archivo('tests/a.test.ts', [caso('A › falla', 'failed')], { message: `${MSG}\n● afterAll › la base no cerró` }),
      )
      const dev = () => ({
        corrida: 1,
        fallidos: new Map([
          ['tests/a.test.ts › A › falla', FIRMA_A],
          [TODO('tests/a.test.ts'), FIRMA_A],
        ]),
      })
      expect(decidir({ ...base, corridas: una(conAfterAll), repetir: () => otra(conAfterAll), develop: dev }).verde).toBe(false)
    })

    it('un jest que terminó de forma anormal (134, 137) deja el rojo aunque su JSON traiga fallos (Codex r3 #4)', () => {
      expect(decidir({ ...base, modo: 'push', corridas: una(ROJO_A, 134), repetir: nadaQueRepetir }).verde).toBe(false)
      expect(decidir({ ...base, modo: 'push', corridas: una(ROJO_A), repetir: () => otra(VERDE, 137) }).verde).toBe(false)
    })

    it('las guardias de arquitectura nunca se eximen (#7)', () => {
      const guardia = salida(archivo('tests/unit/architecture/x.test.ts', [caso('G › y', 'failed')]))
      const guardiaVerde = salida(archivo('tests/unit/architecture/x.test.ts', [caso('G › y')]))
      expect(decidir({ ...base, modo: 'push', corridas: una(guardia), repetir: () => otra(guardiaVerde) }).verde).toBe(false)
    })

    it('si un grupo no se puede repetir, los demás grupos siguen su camino pero el rojo queda', () => {
      const r = decidir({
        ...base,
        modo: 'push',
        corridas: [
          { grupo: 1, codigo: 1, json: ROJO_A },
          { grupo: 2, codigo: 1, json: salida(archivo('tests/b.test.ts', [caso('B › x', 'failed')])) },
        ],
        repetir: (g: number) => (g === 1 ? otra(VERDE) : otra(null, 1)),
      })
      expect(r).toMatchObject({ verde: false, alAzar: ['tests/a.test.ts › A › falla'] })
    })
  })

  describe('la firma del fallo', () => {
    it('fechas, ids y la ruta de la máquina cambian entre corridas y la firma no', () => {
      expect(firmaDe('Error: venció 2026-12-20T10:00:00.000Z, orden cmabc0000000000000000000a\n  at x (/a/tests/b.test.ts:10:2)')).toBe(
        firmaDe('Error: venció 2026-12-21T11:30:00.123Z, orden cmzzz9999999999999999999z\n  at x (/b/tests/b.test.ts:10:7)'),
      )
      expect(firmaDe(MSG.replace('/repo/', '/home/runner/work/x/'))).toBe(FIRMA_A)
    })

    it('otro monto es otro error, aunque tenga 5 cifras (Codex r3 #3)', () => {
      const iva = (recibido: number) =>
        `Error: expect(received).toBe(expected)\nExpected: 16000\nReceived: ${recibido}\n at x (/repo/tests/iva.test.ts:9:1)`
      expect(firmaDe(iva(15000))).not.toBe(firmaDe(iva(30000)))
    })

    it('otro valor esperado o recibido es otro error (Codex r2 #2)', () => {
      expect(firmaDe(MSG.replace('Expected: 3', 'Expected: 7'))).not.toBe(FIRMA_A)
      expect(firmaDe(MSG.replace('Received: 2', 'Received: 4'))).not.toBe(FIRMA_A)
    })

    it('otra línea del archivo es otra firma', () => {
      expect(firmaDe(MSG.replace(':45:', ':46:'))).not.toBe(FIRMA_A)
    })

    it('un archivo que no corrió cuenta como su propio fallo', () => {
      const noCorrio = salida(archivo('tests/b.test.ts', [], { status: 'failed', failureMessage: 'Cannot find module x' }))
      expect([...leerResultado(noCorrio, RAIZ).fallidos.keys()]).toEqual(['tests/b.test.ts › (el archivo no corrió)'])
    })
  })
})

describe('rojos ajenos: el código de salida del paso (Codex r2 #6)', () => {
  const { spawnSync } = require('node:child_process')
  const os = require('node:os')
  const script = path.join(__dirname, '../../../scripts/ci/rojos-ajenos.cjs')
  const correr = (codigos: string, json: unknown, modo: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rojos-'))
    if (json) fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify(json))
    const env = { PATH: process.env.PATH, ROJOS_AJENOS_MODO: modo, GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'ci/x' }
    const r = spawnSync('node', [script, '--tipo', 't', '--dir', dir, '--codigos', codigos, '--repetir', 'false'], {
      env,
      encoding: 'utf8',
    })
    fs.rmSync(dir, { recursive: true, force: true })
    return r.status
  }

  it('si todos los jest salieron en 0, verde aunque falte el JSON o no se pueda clasificar', () => {
    expect(correr('0', null, 'sombra')).toBe(0)
    expect(correr('0', null, 'decide')).toBe(0)
  })

  it('en sombra, un jest en rojo deja el paso en rojo, como hoy', () => {
    expect(correr('1', ROJO_A, 'sombra')).toBe(1)
  })

  it('en decide, si la repetición no concluye, rojo', () => {
    expect(correr('1', ROJO_A, 'decide')).toBe(1)
  })
})

// Codex r1 #7 y #8: la preparación (migraciones, copias de la base) sigue estricta; sólo los jest dejan de cortar el paso, y el
// último comando del paso es el veredicto. Las guardias de la receta viven en architecture/deployProduccionCommitExacto.test.ts.
describe('rojos ajenos: el cableado del CI', () => {
  const workflow = parse(fs.readFileSync(path.join(__dirname, '../../../.github/workflows/ci-cd.yml'), 'utf8'))
  const pasos = [
    workflow.jobs['test-and-build'].steps.find((p: any) => String(p.run ?? '').includes('--selectProjects=integration')),
    workflow.jobs['unit-tests'].steps.find((p: any) => /jest tests\/unit /.test(String(p.run ?? ''))),
  ]

  it.each([0, 1])('paso %#: entre set +e y set -e sólo hay jest; después, el veredicto', i => {
    const run = String(pasos[i].run)
    const suelto = run.slice(run.indexOf('set +e'), run.indexOf('set -e'))
    expect(suelto).not.toMatch(/npm run|docker|psql|migrate|CREATE DATABASE/)
    const lineas = suelto
      .split('\n')
      .slice(1)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
    for (const l of lineas) expect(l).toMatch(/^(CI_DB_POR_PROCESO=1 |NODE_OPTIONS='[^']+' )?npx jest |^--|^c\d=\$\?$/)
    expect(run.slice(run.indexOf('set -e'))).toMatch(/node scripts\/ci\/rojos-ajenos\.cjs [^\n]*--codigos "\$c1 \$c2/)
    expect(pasos[i].env?.ROJOS_AJENOS_MODO).toMatch(/^(sombra|decide)$/)
  })

  it('la migración y las copias de la base van ANTES de set +e', () => {
    const run = String(pasos[0].run)
    expect(run.indexOf('migrate:deploy:bounded')).toBeLessThan(run.indexOf('set +e'))
    expect(run.indexOf('CREATE DATABASE')).toBeLessThan(run.indexOf('set +e'))
  })

  it('las copias de la repetición (_7, _8, _9) no pueden tumbar el paso; las de siempre (_1 a _4), sí (Codex r2 #6)', () => {
    const run = String(pasos[0].run)
    expect(run).toMatch(/for w in 1 2 3 4; do\n\s+docker exec [^\n]*\\\n\s+-c "CREATE DATABASE [^"]*"\n\s*done/)
    expect(run).toMatch(/for w in 7 8 9; do\n\s+docker exec [^\n]*\\\n\s+-c "CREATE DATABASE [^"]*" \|\|\n\s+echo /)
  })

  it('cada job sube su lista aunque el paso salga rojo, la reemplaza al relanzarse y nunca tumba el job', () => {
    for (const [job, nombre] of [
      ['test-and-build', 'rojos-integracion'],
      ['unit-tests', 'rojos-unitarias'],
    ]) {
      const sube = workflow.jobs[job].steps.find((p: any) => p.with?.name === nombre)
      expect(sube).toMatchObject({ if: 'always()', uses: 'actions/upload-artifact@v4' })
      expect(sube.with.overwrite).toBe(true)
      expect(sube['continue-on-error']).toBe(true) // sólo informa: no puede tumbar el job (Codex r2 #6)
    }
  })
})
