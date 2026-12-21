#!/usr/bin/env node
// Rojos que no son del PR (hz:a001a134:D13). Decide el resultado de los pasos de pruebas del CI a partir del JSON de Jest:
//  - al azar: lo que falló se repite UNA vez, en serie y en las condiciones de su grupo (10 archivos o menos). Un caso que PASA al
//    segundo intento no frena (se avisa). Nunca en `main` ni si el PR tocó ese archivo de prueba.
//  - heredado (sólo en un PR hacia develop): si cada caso que sigue fallando falló IGUAL (mismo caso, mismo mensaje y misma línea)
//    en la corrida de develop del commit base EXACTO del PR, no frena (se avisa).
// Cualquier duda (un jest sin JSON o interrumpido, un código de salida que no cuadra con los fallos, un artefacto que no se puede
// comprobar) deja el ROJO. Con ROJOS_AJENOS_MODO=sombra (la primera semana) sólo se calcula y se anota: el paso sale como hoy.
// Diseño y revisión de Codex: docs/audit del workspace, 2026-12-15-ci-mas-rapido/rojos-ajenos/.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const MAX_ARCHIVOS_A_REPETIR = 10
const NO_CORRIO = '(el archivo no corrió)'
const JEST_RARO = '(jest) › success=false sin un archivo que falle'

/** Identidad del fallo: la primera línea del mensaje (números como #) y la línea del archivo de prueba donde truena. */
function firmaDe(mensaje = '') {
  const lineas = String(mensaje)
    .replace(/\x1b\[[0-9;]*m/g, '') // eslint-disable-line no-control-regex
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  const cabeza = (lineas[0] || '').replace(/\d+/g, '#').slice(0, 200)
  const sitio = lineas.map(l => l.match(/^at .*?([^\s/(]+\.test\.ts:\d+):\d+\)?$/)?.[1]).find(Boolean) || ''
  return `${cabeza} @ ${sitio}`
}

/** Lo que dice un JSON de Jest: casos que fallaron (con su firma), casos que pasaron y si el JSON es completo. */
function leerResultado(json, raiz) {
  if (!json || !Array.isArray(json.testResults) || json.wasInterrupted) return { valido: false, fallidos: new Map(), pasados: new Set() }
  const fallidos = new Map()
  const pasados = new Set()
  for (const archivo of json.testResults) {
    const ruta = path.relative(raiz, archivo.name).split(path.sep).join('/')
    let fallaronCasos = false
    for (const a of archivo.assertionResults || []) {
      const caso = `${ruta} › ${a.fullName}`
      if (a.status === 'failed') {
        fallaronCasos = true
        if (!fallidos.has(caso)) fallidos.set(caso, firmaDe((a.failureMessages || [])[0]))
      } else if (a.status === 'passed') pasados.add(caso)
    }
    if (archivo.status === 'failed' && !fallaronCasos)
      fallidos.set(`${ruta} › ${NO_CORRIO}`, firmaDe(archivo.failureMessage || archivo.message))
  }
  if (json.success === false && fallidos.size === 0) fallidos.set(JEST_RARO, '')
  return { valido: true, fallidos, pasados }
}

const archivoDe = caso => caso.split(' › ')[0]
const esArchivo = caso => !caso.startsWith('(')

/**
 * El veredicto, sin efectos.
 * - `corridas`: [{ grupo, codigo, json }], un jest por grupo (cada grupo se repite con sus propias condiciones).
 * - `modo`: 'pr' (PR hacia develop) · 'push' (develop o carril ci/: repite, nunca heredado) · 'estricto' (main y lo demás).
 * - `repetir(grupo, archivos)` devuelve el JSON del segundo intento (o null). `archivosDelPr`: Set de rutas, o null si no se sabe.
 * - `develop()`: { corrida, fallidos: Map caso → firma } de la corrida del commit base exacto, o null.
 */
function decidir({ corridas, raiz, modo, repetir, archivosDelPr = null, develop = () => null }) {
  const fallidos = new Map() // caso → { firma, grupo }
  for (const { grupo, codigo, json } of corridas) {
    const r = leerResultado(json, raiz)
    if (!r.valido)
      return {
        verde: false,
        motivo: `jest (grupo ${grupo}) no dejó un resultado completo (se cayó, se interrumpió o no arrancó)`,
        final: null,
      }
    if (codigo !== 0 && r.fallidos.size === 0)
      return { verde: false, motivo: `jest (grupo ${grupo}) salió con ${codigo} sin ningún caso fallido`, final: null }
    if (codigo === 0 && r.fallidos.size > 0)
      return { verde: false, motivo: `jest (grupo ${grupo}) salió con 0 pero reporta fallos`, final: null }
    for (const [caso, firma] of r.fallidos) if (!fallidos.has(caso)) fallidos.set(caso, { firma, grupo })
  }
  if (fallidos.size === 0) return { verde: true, motivo: 'todo pasó', final: [], alAzar: [] }
  if (modo === 'estricto') return { verde: false, motivo: 'falló (en esta rama no se repite nada)', final: lista(fallidos), alAzar: [] }

  const tocadoPorElPr = caso => modo === 'pr' && (archivosDelPr === null || archivosDelPr.has(archivoDe(caso)))
  const final = new Map(fallidos)
  const alAzar = []
  const archivos = [...new Set([...fallidos.keys()].filter(esArchivo).map(archivoDe))]
  if (archivos.length > 0 && archivos.length <= MAX_ARCHIVOS_A_REPETIR && [...fallidos.keys()].every(esArchivo)) {
    for (const grupo of [...new Set([...fallidos.values()].map(f => f.grupo))]) {
      const deGrupo = [...fallidos].filter(([, f]) => f.grupo === grupo)
      const segundo = leerResultado(repetir(grupo, [...new Set(deGrupo.map(([c]) => archivoDe(c)))]), raiz)
      if (!segundo.valido) continue // la repetición no sirve: se queda el rojo del primero
      for (const [caso] of deGrupo) {
        // Al azar sólo si el caso CORRIÓ y PASÓ (uno que se salta no prueba nada) y el PR no tocó su archivo.
        if (segundo.pasados.has(caso) && !tocadoPorElPr(caso)) {
          final.delete(caso)
          alAzar.push(caso)
        }
      }
      for (const [caso, firma] of segundo.fallidos) if (!fallidos.has(caso)) final.set(caso, { firma, grupo }) // fallo nuevo: cuenta
    }
  }
  if (final.size === 0) return { verde: true, motivo: 'al azar: pasó al segundo intento', final: [], alAzar: alAzar.sort() }

  if (modo === 'pr') {
    const dev = develop()
    const heredado = c => dev && esArchivo(c) && !tocadoPorElPr(c) && dev.fallidos.get(c) === final.get(c).firma
    if (dev && [...final.keys()].every(heredado)) {
      return {
        verde: true,
        motivo: `rojo heredado de develop (corrida ${dev.corrida}): no es tuyo`,
        final: lista(final),
        alAzar: alAzar.sort(),
        heredado: [...final.keys()].sort(),
      }
    }
  }
  return { verde: false, motivo: 'falla también al repetirla', final: lista(final), alAzar: alAzar.sort() }
}

const lista = mapa => [...mapa].map(([caso, { firma }]) => ({ caso, firma })).sort((a, b) => a.caso.localeCompare(b.caso))

// ---- Efectos (sólo en el CI) ----

const escaparRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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

/** El commit base del PR: el primer padre del commit de unión que GitHub probó. null si HEAD no es una unión. */
function baseDelPr() {
  const r = spawnSync('git', ['cat-file', '-p', 'HEAD'], { encoding: 'utf8' })
  const padres = r.status === 0 ? [...r.stdout.matchAll(/^parent ([0-9a-f]{40})$/gm)].map(m => m[1]) : []
  return padres.length === 2 ? padres[0] : null
}

/** Las rutas que cambia el PR, o null si no se pueden saber completas. */
function archivosDelPr(repo) {
  const evento = leerJson(process.env.GITHUB_EVENT_PATH || '')
  const pr = evento?.pull_request
  if (!pr?.number || !(pr.changed_files >= 0) || pr.changed_files > 3000) return null
  const salida = gh(['api', '--paginate', `repos/${repo}/pulls/${pr.number}/files?per_page=100`, '-q', '.[].filename'])
  if (salida === null) return null
  const rutas = new Set(salida.split('\n').filter(Boolean))
  return rutas.size === pr.changed_files ? rutas : null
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
    d.version === 2 &&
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

function main() {
  const tipo = argumento('tipo')
  const dir = argumento('dir')
  const codigos = (argumento('codigos') || '').trim().split(/\s+/).map(Number)
  if (!tipo || !dir || !argumento('repetir') || codigos.some(Number.isNaN)) {
    console.error('uso: rojos-ajenos.cjs --tipo <t> --dir <d> --codigos "<c1 c2…>" --repetir "<jest>" [--repetir-N "<jest del grupo N>"]')
    process.exit(2)
  }
  const raiz = process.cwd()
  const repo = process.env.GITHUB_REPOSITORY || null
  const flujo = (process.env.GITHUB_WORKFLOW_REF || '').match(/\.github\/workflows\/([^@]+)@/)?.[1] || null
  const modo = modoDeLaRama()
  const decide = process.env.ROJOS_AJENOS_MODO === 'decide'
  const corridas = codigos.map((codigo, i) => ({ grupo: i + 1, codigo, json: leerJson(path.join(dir, `${i + 1}.json`)) }))
  const repetir = (grupo, archivos) => {
    const salida = path.join(dir, `repeticion-${grupo}.json`)
    const prefijo = argumento(`repetir-${grupo}`) || argumento('repetir')
    const patrones = archivos.map(a => `'${escaparRegex(path.join(raiz, a))}$'`).join(' ')
    console.log(`\n🔁 Repito una vez, en serie, ${archivos.length} archivo(s) del grupo ${grupo}:\n  ${archivos.join('\n  ')}\n`)
    spawnSync('bash', ['-c', `${prefijo} ${patrones} --json --outputFile='${salida}'`], { stdio: 'inherit', cwd: raiz })
    return leerJson(salida)
  }
  const prFiles = modo === 'pr' ? archivosDelPr(repo) : null
  const r = decidir({
    corridas,
    raiz,
    modo,
    repetir,
    archivosDelPr: prFiles,
    develop: () => listaDeDevelop({ repo, flujo, tipo, sha: baseDelPr(), dir }),
  })
  const hoyVerde = corridas.every(c => c.codigo === 0) // lo que el paso decide hoy: cualquier jest en rojo lo pone rojo
  const verde = decide ? r.verde : hoyVerde

  fs.writeFileSync(
    path.join(dir, 'rojos.json'),
    JSON.stringify(
      {
        version: 2,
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
  process.exit(verde ? 0 : 1)
}

if (require.main === module) main()

module.exports = { firmaDe, leerResultado, decidir, listaDeDevelop, modoDeLaRama, MAX_ARCHIVOS_A_REPETIR }
