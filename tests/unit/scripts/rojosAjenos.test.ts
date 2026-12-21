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
  assertionResults: casos,
  ...extra,
})
const salida = (...archivos: any[]) => ({ success: archivos.every(a => a.status === 'passed'), testResults: archivos })

const VERDE = salida(archivo('tests/a.test.ts', [caso('A › falla'), caso('A › pasa')]))
const ROJO_A = salida(archivo('tests/a.test.ts', [caso('A › falla', 'failed'), caso('A › pasa')]))
const FIRMA_A = firmaDe(MSG)
const una = (json: unknown, codigo = 1, grupo = 1) => [{ grupo, codigo, json }]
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
        repetir: (g: number, a: string[]) => (repetidos.push([g, a]), VERDE),
      })
      expect(repetidos).toEqual([[2, ['tests/a.test.ts']]])
      expect(r).toMatchObject({ verde: true, alAzar: ['tests/a.test.ts › A › falla'], final: [] })
    })

    it('un error real: falla también al repetirlo → ROJO', () => {
      const r = decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => ROJO_A })
      expect(r).toMatchObject({ verde: false, final: [{ caso: 'tests/a.test.ts › A › falla', firma: FIRMA_A }] })
    })

    it('un caso que se SALTA en el segundo intento no cuenta como que pasó (Codex r1 #5 y #6)', () => {
      const saltado = salida(archivo('tests/a.test.ts', [caso('A › falla', 'pending'), caso('A › pasa')]))
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => saltado }).verde).toBe(false)
    })

    it('un fallo NUEVO en el segundo intento también cuenta como rojo', () => {
      const otro = salida(archivo('tests/a.test.ts', [caso('A › falla'), caso('A › otra', 'failed')]))
      const r = decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => otro })
      expect(r.verde).toBe(false)
      expect(r.final.map((f: any) => f.caso)).toEqual(['tests/a.test.ts › A › otra'])
    })

    it('si el segundo intento se cae sin JSON, queda el rojo del primero', () => {
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'push', repetir: () => null }).verde).toBe(false)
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
        repetir: () => VERDE,
        archivosDelPr: new Set(['tests/a.test.ts']),
      })
      expect(r.verde).toBe(false)
    })

    it('si no se sabe qué tocó el PR, no hay al azar en el PR', () => {
      expect(decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'pr', repetir: () => VERDE, archivosDelPr: null }).verde).toBe(false)
    })

    it('en un PR que no tocó el archivo, sí', () => {
      const r = decidir({ corridas: una(ROJO_A), raiz: RAIZ, modo: 'pr', repetir: () => VERDE, archivosDelPr: new Set(['src/x.ts']) })
      expect(r.verde).toBe(true)
    })
  })

  describe('heredado de develop (sólo en un PR hacia develop)', () => {
    const develop = (fallidos: Array<[string, string]>) => () => ({ corrida: 123, fallidos: new Map(fallidos) })
    const base = { raiz: RAIZ, modo: 'pr', repetir: () => ROJO_A, archivosDelPr: new Set(['src/x.ts']) }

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
      const r = decidir({ ...base, corridas: una(dos), repetir: () => dos, develop: develop([['tests/a.test.ts › A › falla', FIRMA_A]]) })
      expect(r.verde).toBe(false)
    })

    it('si el PR tocó la prueba, no es heredado → ROJO', () => {
      const r = decidir({
        ...base,
        archivosDelPr: new Set(['tests/a.test.ts']),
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

  describe('la firma del fallo', () => {
    it('los números y la ruta de la máquina cambian entre corridas y la firma no', () => {
      expect(firmaDe('Error: expected 1700000000 to be < 1699999999\n  at Object.<anonymous> (/a/tests/b.test.ts:10:2)')).toBe(
        firmaDe('Error: expected 1800000000 to be < 1799999999\n  at Object.<anonymous> (/b/tests/b.test.ts:10:7)'),
      )
      expect(firmaDe(MSG.replace('/repo/', '/home/runner/work/x/').replace('Expected: 3', 'Expected: 7'))).toBe(FIRMA_A)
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

  it('cada job sube su lista aunque el paso salga rojo, y la reemplaza al relanzarse', () => {
    for (const [job, nombre] of [
      ['test-and-build', 'rojos-integracion'],
      ['unit-tests', 'rojos-unitarias'],
    ]) {
      const sube = workflow.jobs[job].steps.find((p: any) => p.with?.name === nombre)
      expect(sube).toMatchObject({ if: 'always()', uses: 'actions/upload-artifact@v4' })
      expect(sube.with.overwrite).toBe(true)
    }
  })
})
