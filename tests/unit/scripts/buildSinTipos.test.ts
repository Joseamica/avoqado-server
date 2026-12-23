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
    const build = ci.indexOf('run: npm run build')
    // Este tsc (el 5.8, con la config del build) también revisa los tipos de src y prisma: un error ahí deja rojo el paso.
    const tsc = ci.indexOf("NODE_OPTIONS='--max-old-space-size=12288' npx tsc -p tsconfig.build.json --outDir /tmp/dist-tsc")
    const comparar = ci.indexOf('node scripts/build-sin-tipos.cjs --comparar /tmp/dist-tsc /tmp/dist-sin-tipos')
    expect(build).toBeGreaterThan(-1)
    expect(tsc).toBeGreaterThan(build)
    expect(comparar).toBeGreaterThan(tsc)
    // El deploy espera al job que lleva esos pasos y al de unitarias, que revisa los tipos de todo (la prueba de abajo).
    expect(ci).toMatch(/needs: \[test-and-build, unit-tests\]/)
  })

  // Desde el 23-dic los tipos los revisa TypeScript 7 (founder, 23-dic; hz:a001a134:D6), en partes que van una tras otra: de una
  // pasada pide 12.7 GB y el runner de GitHub tiene 16.
  it('🔴 `npm run typecheck` (TypeScript 7) revisa los archivos de tsconfig.json, con sus mismas reglas, y frena el CI', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(raizRepo, 'package.json'), 'utf8'))
    // Versión exacta y un hilo (con los 4 de fábrica pide 18 GB). Sólo partes unidas con `&&`: nada que se trague el error (`|| true`).
    const partes = String(pkg.scripts.typecheck)
      .split(' && ')
      .map(
        orden =>
          /^npx -y -p typescript@7\.\d+\.\d+ tsc -p (\S+) --checkers 1 --diagnostics$/.exec(orden)?.[1] ?? `no es una parte: ${orden}`,
      )

    const ci = parse(fs.readFileSync(path.join(raizRepo, '.github/workflows/ci-cd.yml'), 'utf8'))
    const job = ci.jobs['unit-tests']
    const paso = job.steps.find((p: Record<string, unknown>) => p.run === 'npm run typecheck')
    expect(paso).toBeDefined()
    for (const x of [job, paso]) expect(x['continue-on-error'] ?? false).toBe(false)
    expect(paso.if).toBeUndefined()
    expect(ci.jobs['deploy-production'].needs).toEqual(expect.arrayContaining(['test-and-build', 'unit-tests']))

    // La lista REAL de archivos y las reglas, no las carpetas escritas. Sólo cambia cómo se resuelven los módulos y que no emite.
    const ts = require('typescript') as typeof import('typescript')
    const leer = (archivo: string) => {
      const leido = ts.readConfigFile(path.join(raizRepo, archivo), ts.sys.readFile)
      expect(leido.error).toBeUndefined()
      const archivos = ts.parseJsonConfigFileContent(leido.config, ts.sys, raizRepo).fileNames.map(f => path.relative(raizRepo, f))
      const reglas = { ...leido.config.compilerOptions }
      const DISTINTAS = ['baseUrl', 'incremental', 'moduleResolution', 'noEmit', 'outDir', 'paths', 'rootDir', 'tsBuildInfoFile']
      for (const k of [...DISTINTAS, 'typeRoots', 'types']) delete reglas[k]
      return { archivos: archivos.sort(), reglas }
    }
    const oficial = leer('tsconfig.json')
    expect(oficial.archivos.length).toBeGreaterThan(1000)
    expect(leer('tsconfig.ts7.json')).toEqual(oficial)

    // Cada parte sólo elige QUÉ archivos; juntas revisan todos, y ninguna prueba dos veces.
    const veces = new Map<string, number>()
    for (const parte of partes) {
      const { archivos, reglas } = leer(parte)
      expect(ts.readConfigFile(path.join(raizRepo, parte), ts.sys.readFile).config.extends).toBe('./tsconfig.ts7.json')
      expect(reglas).toEqual({})
      for (const f of archivos) veces.set(f, (veces.get(f) ?? 0) + 1)
    }
    expect([...veces.keys()].sort()).toEqual(oficial.archivos)
    expect([...veces].filter(([f, n]) => f.startsWith('tests/') && n !== 1)).toEqual([])
  })
})
