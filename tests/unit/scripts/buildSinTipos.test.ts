import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parse } from 'yaml'

// El build de producción ya no revisa tipos (tsc pedía >7 GB y Render tiene 8 GiB, 20-nov-2026). Estas pruebas cuidan
// las dos cosas que lo hacen seguro: que emita lo mismo que tsc emitiría, y que el CI siga revisando los tipos antes.
const raizRepo = path.resolve(__dirname, '../../..')
const script = path.join(raizRepo, 'scripts/build-sin-tipos.cjs')

describe('build de producción sin revisión de tipos (scripts/build-sin-tipos.cjs)', () => {
  it('emite lo del include, lo importado por ruta relativa desde fuera y copia los .json importados', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-sin-tipos-'))
    const escribir = (rel: string, texto: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), texto)
    }
    escribir(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          outDir: 'out',
          rootDir: '.',
          module: 'commonjs',
          target: 'es2020',
          resolveJsonModule: true,
          esModuleInterop: true,
        },
        include: ['src/**/*.ts'],
      }),
    )
    escribir(
      'src/a.ts',
      "import { b } from '../fuera/b'\nimport datos from './d.json'\nexport type T = { x: number }\nexport const a = b + datos.n\n",
    )
    escribir('fuera/b.ts', 'export const b: number = 1\n')
    escribir('src/d.json', '{ "n": 2 }')

    execFileSync('node', [script, path.join(dir, 'tsconfig.json')], { cwd: dir })

    expect(fs.existsSync(path.join(dir, 'out/src/a.js'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'out/fuera/b.js'))).toBe(true)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'out/src/d.json'), 'utf8'))).toEqual({ n: 2 })
    expect(require(path.join(dir, 'out/src/a.js')).a).toBe(3)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('un error de sintaxis detiene el build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-sin-tipos-'))
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { outDir: 'out', rootDir: '.' }, include: ['src/**/*.ts'] }),
    )
    fs.writeFileSync(path.join(dir, 'src/roto.ts'), 'export const = ;\n')
    expect(() => execFileSync('node', [script, path.join(dir, 'tsconfig.json')], { cwd: dir, stdio: 'pipe' })).toThrow()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('--comparar: igual sale 0; un .js distinto, uno de más o uno faltante sale 1; un .json con otra sangría es igual', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-sin-tipos-'))
    const poner = (rel: string, texto: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), texto)
    }
    const comparar = () => {
      try {
        execFileSync('node', [script, '--comparar', path.join(dir, 'tsc'), path.join(dir, 'nuevo')], { stdio: 'pipe' })
        return 0
      } catch (e) {
        return (e as { status: number }).status
      }
    }
    poner('tsc/a.js', 'exports.a = 1\n')
    poner('nuevo/a.js', 'exports.a = 1\n')
    poner('tsc/d.json', '{\n    "n": 2\n}')
    poner('nuevo/d.json', '{ "n": 2 }')
    expect(comparar()).toBe(0)
    poner('nuevo/a.js', 'exports.a = require("./enum").X\n') // const enum que tsc sí sustituía
    expect(comparar()).toBe(1)
    poner('nuevo/a.js', 'exports.a = 1\n')
    poner('tsc/fuera/b.js', 'exports.b = 1\n') // lo que tsc emitía por un alias y el script no
    expect(comparar()).toBe(1)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('🔴 el build de npm usa este script y el CI revisa los tipos y compara con tsc ANTES de desplegar', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(raizRepo, 'package.json'), 'utf8'))
    expect(pkg.scripts.build).toContain('node scripts/build-sin-tipos.cjs tsconfig.build.json')
    const ci = fs.readFileSync(path.join(raizRepo, '.github/workflows/ci-cd.yml'), 'utf8')
    const tipos = ci.indexOf('run: npm run typecheck:integracion')
    const build = ci.indexOf('run: npm run build')
    const comparar = ci.indexOf('node scripts/build-sin-tipos.cjs --comparar /tmp/dist-tsc /tmp/dist-sin-tipos')
    expect(tipos).toBeGreaterThan(-1)
    expect(build).toBeGreaterThan(tipos)
    expect(comparar).toBeGreaterThan(build)
    // El deploy espera al job que lleva esos pasos.
    expect(ci).toMatch(/needs: \[test-and-build, unit-tests\]/)
  })

  // hz:77bc0e80:D58 y D62 — el chequeo completo ya no cabe en un proceso y va en partes. Se compara la LISTA REAL de archivos que
  // TypeScript revisa en cada parte (no las carpetas escritas): juntas = tsconfig.json, cada prueba en UNA sola parte (no se
  // revisa dos veces) y lo de fuera de tests/ (src, prisma, scripts) en TODAS (sus tipos globales, como `express.d.ts`).
  it('🔴 `npm run typecheck` corre sus partes y entre todas revisan exactamente los archivos de tsconfig.json', () => {
    const ts = require('typescript') as typeof import('typescript')
    const archivos = (archivo: string): string[] => {
      const leido = ts.readConfigFile(path.join(raizRepo, archivo), ts.sys.readFile)
      expect(leido.error).toBeUndefined()
      const cfg = ts.parseJsonConfigFileContent(leido.config, ts.sys, raizRepo)
      return cfg.fileNames.map(f => path.relative(raizRepo, f))
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(raizRepo, 'package.json'), 'utf8'))
    // `npm run typecheck` (avq-verify, pre-deploy-check.sh, fly-deploy.yml) = los dos grupos; el CI corre cada grupo en un job.
    expect(pkg.scripts.typecheck).toBe('npm run typecheck:integracion && npm run typecheck:unitarias')
    const ci = parse(fs.readFileSync(path.join(raizRepo, '.github/workflows/ci-cd.yml'), 'utf8'))
    const corre = (job: string) => ci.jobs[job].steps.map((p: Record<string, unknown>) => String(p.run ?? ''))
    expect(corre('test-and-build')).toContain('npm run typecheck:integracion')
    expect(corre('unit-tests')).toContain('npm run typecheck:unitarias')
    expect(ci.jobs['deploy-production'].needs).toEqual(expect.arrayContaining(['test-and-build', 'unit-tests']))
    const grupos = [pkg.scripts['typecheck:integracion'], pkg.scripts['typecheck:unitarias']].map(String)
    const partes = grupos.flatMap(g => [...g.matchAll(/NODE_OPTIONS='--max-old-space-size=(\d+)' tsc --noEmit --diagnostics -p (\S+)/g)])
    expect(partes.length).toBeGreaterThanOrEqual(4)
    // Cada parte corre en su propio proceso, una tras otra (`&&`), con el mismo tope de memoria y su «Memory used» en el log.
    expect(grupos.flatMap(g => g.split(' && '))).toHaveLength(partes.length)
    for (const [, tope, archivo] of partes) {
      expect(tope).toBe('14336')
      const cfg = JSON.parse(fs.readFileSync(path.join(raizRepo, archivo), 'utf8'))
      // Las mismas reglas que tsconfig.json: una parte sólo elige QUÉ archivos, nunca cómo se revisan.
      expect(cfg.extends).toBe('./tsconfig.json')
      expect(Object.keys(cfg.compilerOptions).sort()).toEqual(['incremental', 'tsBuildInfoFile'])
    }
    const todos = archivos('tsconfig.json')
    expect(todos.length).toBeGreaterThan(1000)
    const porParte = partes.map(([, , archivo]) => new Set(archivos(archivo)))
    const veces = new Map<string, number>()
    for (const parte of porParte) for (const f of parte) veces.set(f, (veces.get(f) ?? 0) + 1)
    // Juntas, ni uno de más ni uno de menos.
    expect([...veces.keys()].sort()).toEqual([...todos].sort())
    const deTests = (f: string) => f.startsWith('tests/')
    expect(todos.filter(f => deTests(f) && veces.get(f) !== 1)).toEqual([])
    expect(todos.filter(f => !deTests(f) && veces.get(f) !== porParte.length)).toEqual([])
  })
})
