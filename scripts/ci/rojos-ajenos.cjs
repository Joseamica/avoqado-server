#!/usr/bin/env node
// Rojos que no son del PR (hz:a001a134:D13). Decide el resultado de los pasos de pruebas del CI a partir del JSON de Jest:
//  - al azar: lo que falló se repite UNA vez, en serie y en las condiciones de su grupo (10 archivos o menos). Un caso que PASA al
//    segundo intento no frena (se avisa). Nunca en `main`, ni en las guardias de arquitectura, ni si el PR tocó ese archivo.
//  - heredado (sólo en un PR hacia develop): si cada caso que sigue fallando falló IGUAL las dos veces (mismo caso, mismo mensaje y
//    misma línea) y también en la corrida de develop del commit base EXACTO del PR, no frena (se avisa).
// Cualquier duda (un jest sin JSON o interrumpido, un código de salida que no cuadra, un caso con nombre repetido, una repetición
// que no concluyó o no corrió un archivo, un artefacto que no se puede comprobar) deja el ROJO. Si todo pasó, el paso es verde
// siempre. Con ROJOS_AJENOS_MODO=sombra (la primera semana) sólo se calcula y se anota: el paso sale exactamente como hoy.
// Diseño y revisiones de Codex: docs/audit del workspace, 2026-12-15-ci-mas-rapido/rojos-ajenos/.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const MAX_ARCHIVOS_A_REPETIR = 10
const DEL_ARCHIVO = '(todo el archivo)'
const NUNCA_SE_EXIME = /^tests\/unit\/architecture\// // las guardias son deterministas: si fallan, es del código

/**
 * Identidad del fallo: el mensaje COMPLETO sin la pila (con sus números: «esperaba 16000, recibió 30000» no es «… 15000»), más el
 * archivo:línea de la prueba donde truena. Sólo se igualan fechas ISO e ids (cuid/uuid), que cambian en cada corrida.
 */
function firmaDe(mensaje = '') {
  const lineas = String(mensaje)
    .replace(/\x1b\[[0-9;]*m/g, '') // eslint-disable-line no-control-regex
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  const sitio = lineas.map(l => l.match(/^at .*?([^\s/(]+\.test\.ts:\d+):\d+\)?$/)?.[1]).find(Boolean) || ''
  const texto = lineas
    .filter(l => !l.startsWith('at '))
    .join(' | ')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<fecha>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\bc[a-z0-9]{24}\b/g, '<id>')
  return `${createHash('sha256').update(texto).digest('hex')} @ ${sitio}`
}

/** Lo que dice un JSON de Jest: casos que fallaron (con su firma), que pasaron, los que nunca se eximen y qué archivos corrieron. */
function leerResultado(json, raiz) {
  const r = { valido: false, fallidos: new Map(), pasados: new Set(), dudosos: new Set(), archivos: new Set() }
  if (!json || !Array.isArray(json.testResults) || json.wasInterrupted) return r
  r.valido = true
  for (const archivo of json.testResults) {
    const ruta = path.relative(raiz, archivo.name).split(path.sep).join('/')
    r.archivos.add(ruta)
    const veces = new Map()
    for (const a of archivo.assertionResults || []) veces.set(a.fullName, (veces.get(a.fullName) || 0) + 1)
    let fallaronCasos = false
    for (const a of archivo.assertionResults || []) {
      const caso = `${ruta} › ${a.fullName}`
      if (veces.get(a.fullName) > 1 || NUNCA_SE_EXIME.test(ruta)) r.dudosos.add(caso) // nombre repetido: no se sabe cuál pasó
      if (a.status === 'failed') {
        fallaronCasos = true
        if (!r.fallidos.has(caso)) r.fallidos.set(caso, firmaDe((a.failureMessages || []).join('\n')))
      } else if (a.status === 'passed') r.pasados.add(caso)
    }
    if (archivo.status === 'failed' && !fallaronCasos) {
      const caso = `${ruta} › (el archivo no corrió)`
      r.fallidos.set(caso, firmaDe(archivo.failureMessage || archivo.message))
      r.dudosos.add(caso)
    } else if (archivo.status === 'failed') {
      // El archivo entero también es un caso: un error fuera de las pruebas (afterAll, una promesa suelta) cambia su mensaje.
      r.fallidos.set(`${ruta} › ${DEL_ARCHIVO}`, firmaDe(archivo.failureMessage || archivo.message))
    } else if (archivo.status === 'passed') r.pasados.add(`${ruta} › ${DEL_ARCHIVO}`)
  }
  if (json.success === false && r.fallidos.size === 0) {
    r.fallidos.set('(jest) › success=false sin un archivo que falle', '')
    r.dudosos.add('(jest) › success=false sin un archivo que falle')
  }
  return r
}

const archivoDe = caso => caso.split(' › ')[0]
const deCasos = casos => casos.filter(c => !c.endsWith(` › ${DEL_ARCHIVO}`)).sort()
const lista = mapa =>
  [...mapa].map(([caso, f]) => ({ caso, firma: f.eximible ? f.firma : null })).sort((a, b) => a.caso.localeCompare(b.caso))

/**
 * El veredicto, sin efectos.
 * - `corridas`: [{ grupo, codigo, json }], un jest por grupo (cada grupo se repite con sus propias condiciones).
 * - `modo`: 'pr' (PR hacia develop) · 'push' (develop o carril ci/: repite, nunca heredado) · 'estricto' (main y lo demás).
 * - `repetir(grupo, archivos)` → { codigo, json } del segundo intento. `archivosDelPr()` → Set de rutas del commit probado, o null.
 * - `develop()` → { corrida, fallidos: Map caso → firma|null } de la corrida del commit base exacto, o null.
 */
function decidir({ corridas, raiz, modo, repetir, archivosDelPr = () => null, develop = () => null }) {
  const fallidos = new Map() // caso → { firma, grupo, eximible }
  for (const { grupo, codigo, json } of corridas) {
    const r = leerResultado(json, raiz)
    if (!r.valido)
      return {
        verde: false,
        motivo: `jest (grupo ${grupo}) no dejó un resultado completo (se cayó, se interrumpió o no arrancó)`,
        final: null,
      }
    if (codigo !== 0 && codigo !== 1)
      return { verde: false, motivo: `jest (grupo ${grupo}) terminó de forma anormal (código ${codigo})`, final: null }
    if (codigo !== 0 && r.fallidos.size === 0)
      return { verde: false, motivo: `jest (grupo ${grupo}) salió con ${codigo} sin ningún caso fallido`, final: null }
    if (codigo === 0 && r.fallidos.size > 0)
      return { verde: false, motivo: `jest (grupo ${grupo}) salió con 0 pero reporta fallos`, final: null }
    for (const [caso, firma] of r.fallidos) if (!fallidos.has(caso)) fallidos.set(caso, { firma, grupo, eximible: !r.dudosos.has(caso) })
  }
  if (fallidos.size === 0) return { verde: true, motivo: 'todo pasó', final: [], alAzar: [] }
  if (modo === 'estricto') return { verde: false, motivo: 'falló (en esta rama no se repite nada)', final: lista(fallidos), alAzar: [] }

  let delPr
  const tocadoPorElPr = caso => {
    if (modo !== 'pr') return false
    if (delPr === undefined) delPr = archivosDelPr()
    return delPr === null || delPr.has(archivoDe(caso))
  }
  const final = new Map(fallidos)
  const alAzar = []
  const archivos = [...new Set([...fallidos.keys()].map(archivoDe))]
  if (archivos.length <= MAX_ARCHIVOS_A_REPETIR && [...fallidos.values()].every(f => f.eximible)) {
    for (const grupo of [...new Set([...fallidos.values()].map(f => f.grupo))]) {
      const deGrupo = [...fallidos].filter(([, f]) => f.grupo === grupo)
      const pedidos = [...new Set(deGrupo.map(([c]) => archivoDe(c)))]
      const otra = repetir(grupo, pedidos)
      const segundo = leerResultado(otra && otra.json, raiz)
      const concluyo =
        segundo.valido &&
        pedidos.every(a => segundo.archivos.has(a)) &&
        [0, 1].includes(otra.codigo) &&
        (otra.codigo === 0) === (segundo.fallidos.size === 0)
      if (!concluyo) {
        // La repetición no concluyó (o no corrió todos los archivos): nada de este grupo se exime, ni al azar ni heredado.
        for (const [caso, f] of deGrupo) final.set(caso, { ...f, eximible: false })
        continue
      }
      for (const [caso, f] of deGrupo) {
        if (segundo.pasados.has(caso) && !segundo.dudosos.has(caso) && !tocadoPorElPr(caso)) {
          // Al azar sólo si el caso CORRIÓ y PASÓ (uno que se salta no prueba nada) y el PR no tocó su archivo.
          final.delete(caso)
          alAzar.push(caso)
        } else if (segundo.fallidos.has(caso)) {
          // Volvió a fallar: sólo se compara con develop si falló IGUAL las dos veces.
          final.set(caso, { ...f, eximible: f.eximible && !segundo.dudosos.has(caso) && segundo.fallidos.get(caso) === f.firma })
        } else {
          final.set(caso, { ...f, eximible: false }) // ni pasó ni falló: se saltó o desapareció
        }
      }
      for (const [caso, firma] of segundo.fallidos) {
        if (!fallidos.has(caso)) final.set(caso, { firma, grupo, eximible: false }) // falla nueva del segundo intento: cuenta y no se exime
      }
    }
  } else {
    for (const [caso, f] of final) final.set(caso, { ...f, eximible: false }) // sin repetir no hay segunda evidencia
  }
  if (final.size === 0) return { verde: true, motivo: 'al azar: pasó al segundo intento', final: [], alAzar: deCasos(alAzar) }

  if (modo === 'pr' && [...final.values()].every(f => f.eximible)) {
    const dev = develop()
    const heredado = ([caso, f]) => dev && !tocadoPorElPr(caso) && dev.fallidos.has(caso) && dev.fallidos.get(caso) === f.firma
    if (dev && [...final].every(heredado)) {
      return {
        verde: true,
        motivo: `rojo heredado de develop (corrida ${dev.corrida}): no es tuyo`,
        final: lista(final),
        alAzar: deCasos(alAzar),
        heredado: deCasos([...final.keys()]),
      }
    }
  }
  return { verde: false, motivo: 'falla también al repetirla', final: lista(final), alAzar: deCasos(alAzar) }
}

// ---- Efectos (sólo en el CI) ----

function leerJson(archivo) {
  try {
    return JSON.parse(fs.readFileSync(archivo, 'utf8'))
  } catch {
    return null
  }
}

function gh(args, opciones = {}) {
  const r = spawnSync('gh', args, { encoding: opciones.binario ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? r.stdout : null
}

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' })

/** El commit base del PR: el primer padre del commit de unión que GitHub probó. null si HEAD no es una unión. */
function baseDelPr() {
  const r = git('cat-file', '-p', 'HEAD')
  const padres = r.status === 0 ? [...r.stdout.matchAll(/^parent ([0-9a-f]{40})$/gm)].map(m => m[1]) : []
  return padres.length === 2 ? padres[0] : null
}

/** Las rutas que cambia el commit de unión probado contra su base: exactamente lo que trae el PR en ESTA corrida. */
function archivosDelCommitProbado() {
  const base = baseDelPr()
  if (!base) return null
  const hayBase =
    git('cat-file', '-e', `${base}^{commit}`).status === 0 || git('fetch', '-q', '--no-tags', '--depth=1', 'origin', base).status === 0
  if (!hayBase) return null
  const r = git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD') // -z: rutas tal cual, sin comillas ni escapes
  return r.status === 0 ? new Set(r.stdout.split('\0').filter(Boolean)) : null
}

/** La lista final de la corrida de develop (push) del commit `sha`, comprobada de punta a punta; null ante cualquier duda. */
function listaDeDevelop({ repo, flujo, tipo, sha, dir, rama = 'develop' }) {
  if (!repo || !flujo || !sha) return null
  const corridas = JSON.parse(
    gh([
      'api',
      `repos/${repo}/actions/workflows/${flujo}/runs?branch=${encodeURIComponent(rama)}&event=push&head_sha=${sha}&per_page=20`,
    ]) || '{}',
  )
  const terminadas = (corridas.workflow_runs || []).filter(
    r => r.head_sha === sha && r.head_branch === rama && r.status === 'completed' && ['success', 'failure'].includes(r.conclusion),
  )
  if (terminadas.length !== 1) return null // ninguna, o varias del mismo commit: no se adivina
  const corrida = terminadas[0]
  const artefactos = (
    JSON.parse(gh(['api', `repos/${repo}/actions/runs/${corrida.id}/artifacts?name=rojos-${tipo}`]) || '{}').artifacts || []
  ).filter(a => !a.expired && a.name === `rojos-${tipo}`)
  if (artefactos.length !== 1) return null
  const zip = gh(['api', artefactos[0].archive_download_url], { binario: true })
  if (!zip) return null
  const zipPath = path.join(dir, 'develop.zip')
  fs.writeFileSync(zipPath, zip)
  const r = spawnSync('unzip', ['-p', zipPath, 'rojos.json'], { encoding: 'utf8' })
  let d = null
  try {
    d = r.status === 0 ? JSON.parse(r.stdout) : null
  } catch {
    d = null
  }
  const ok =
    d &&
    d.version === 3 &&
    d.completo === true &&
    Array.isArray(d.final) &&
    d.repo === repo &&
    d.rama === rama &&
    d.evento === 'push' &&
    d.tipo === tipo &&
    d.sha === sha &&
    d.corrida === corrida.id &&
    d.intento === corrida.run_attempt
  if (!ok) return null
  return { corrida: corrida.id, fallidos: new Map(d.final.map(f => [f.caso, f.firma])) }
}

function argumento(nombre) {
  const i = process.argv.indexOf(`--${nombre}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

function modoDeLaRama() {
  const evento = process.env.GITHUB_EVENT_NAME
  const rama = process.env.GITHUB_REF_NAME || ''
  if (evento === 'pull_request') return process.env.GITHUB_BASE_REF === 'develop' ? 'pr' : 'estricto'
  if (evento === 'push' && (rama === 'develop' || rama.startsWith('ci/'))) return 'push'
  return 'estricto' // main y todo lo demás: como siempre
}

function clasificar({ tipo, dir, codigos, decide }) {
  const raiz = process.cwd()
  const repo = process.env.GITHUB_REPOSITORY || null
  const flujo = (process.env.GITHUB_WORKFLOW_REF || '').match(/\.github\/workflows\/([^@]+)@/)?.[1] || null
  const modo = modoDeLaRama()
  const corridas = codigos.map((codigo, i) => ({ grupo: i + 1, codigo, json: leerJson(path.join(dir, `${i + 1}.json`)) }))
  const repetir = (grupo, archivos) => {
    const salida = path.join(dir, `repeticion-${grupo}.json`)
    const prefijo = argumento(`repetir-${grupo}`) || argumento('repetir')
    console.log(`\n🔁 Repito una vez, en serie, ${archivos.length} archivo(s) del grupo ${grupo}:\n  ${archivos.join('\n  ')}\n`)
    // Las rutas van como argumentos aparte (no pasan por el shell) y exactas: --runTestsByPath.
    const r = spawnSync('bash', ['-c', `${prefijo} --runTestsByPath --json --outputFile="${salida}" "$@"`, 'repetir', ...archivos], {
      stdio: 'inherit',
      cwd: raiz,
    })
    return { codigo: r.status, json: leerJson(salida) }
  }
  const r = decidir({
    corridas,
    raiz,
    modo,
    repetir,
    archivosDelPr: archivosDelCommitProbado,
    develop: () => listaDeDevelop({ repo, flujo, tipo, sha: baseDelPr(), dir }),
  })
  const hoyVerde = codigos.every(c => c === 0)
  fs.writeFileSync(
    path.join(dir, 'rojos.json'),
    JSON.stringify(
      {
        version: 3,
        tipo,
        repo,
        rama: process.env.GITHUB_REF_NAME || null,
        evento: process.env.GITHUB_EVENT_NAME || 'local',
        sha: process.env.GITHUB_SHA || null,
        corrida: Number(process.env.GITHUB_RUN_ID) || null,
        intento: Number(process.env.GITHUB_RUN_ATTEMPT) || null,
        modo,
        decide,
        completo: r.final !== null,
        hoyVerde,
        decisionVerde: r.verde,
        motivo: r.motivo,
        final: r.final,
        alAzar: r.alAzar || [],
        heredado: r.heredado || null,
      },
      null,
      2,
    ),
  )
  const etiqueta = decide ? '' : ' (SOMBRA: sólo se anota; el paso sale como siempre)'
  const resumen = [`### ${r.verde ? '✅' : '❌'} ${tipo}: ${r.motivo}${etiqueta}`]
  for (const c of r.alAzar || []) {
    console.log(`::warning title=Prueba al azar${etiqueta}::${c} falló y pasó al repetirla`)
    resumen.push(`- 🎲 al azar: \`${c}\``)
  }
  for (const c of r.heredado || []) {
    console.log(`::warning title=Rojo heredado de develop${etiqueta}::${c} ya fallaba igual en develop`)
    resumen.push(`- 🧬 heredado de develop: \`${c}\``)
  }
  if (!decide && r.verde && !hoyVerde) resumen.push('- 👻 **En modo decide, este paso habría salido VERDE.**')
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, resumen.join('\n') + '\n')
  const n = k => (r[k] || []).length
  console.log(
    `\nROJOS-AJENOS: tipo=${tipo} modo=${modo} decide=${decide} hoy=${hoyVerde ? 'verde' : 'rojo'} decision=${r.verde ? 'verde' : 'rojo'} alAzar=${n('alAzar')} heredado=${n('heredado')} final=${n('final')} · ${r.motivo}`,
  )
  return r.verde
}

function main() {
  const tipo = argumento('tipo')
  const dir = argumento('dir')
  const codigos = (argumento('codigos') || '').trim().split(/\s+/).map(Number)
  if (!tipo || !dir || codigos.length === 0 || codigos.some(Number.isNaN)) {
    console.error('uso: rojos-ajenos.cjs --tipo <t> --dir <d> --codigos "<c1 c2…>" --repetir "<jest>" [--repetir-N "<jest del grupo N>"]')
    process.exit(2)
  }
  const decide = process.env.ROJOS_AJENOS_MODO === 'decide'
  const hoyVerde = codigos.every(c => c === 0) // lo que el paso decide hoy: cualquier jest en rojo lo pone rojo
  let decision = false
  try {
    decision = clasificar({ tipo, dir, codigos, decide })
  } catch (e) {
    console.log(`::warning title=rojos-ajenos::no pude clasificar (${e && e.message}); el paso sale como siempre`)
  }
  // Si todo pasó, verde siempre: nada de esto puede tumbar un CI sano. En sombra, el resultado de hoy. En decide, el veredicto.
  process.exit(hoyVerde || (decide && decision) ? 0 : 1)
}

if (require.main === module) main()

module.exports = { firmaDe, leerResultado, decidir, listaDeDevelop, modoDeLaRama, MAX_ARCHIVOS_A_REPETIR }
