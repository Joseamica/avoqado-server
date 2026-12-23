/**
 * «Lotes con importe» (hz:77bc0e80:D41, F1, T9): los dos scripts de reparación de una sola vez escriben lotes SIN su importe
 * (normalizar 300 mg a kilos dejaba un lote en cantidad 0 con dinero; corregir un costo movía el importe sin movimiento). Con
 * `--execute` se detienen con un aviso y salida distinta de 0 ANTES de abrir conexión; con `--dry-run` (o sin banderas) siguen como hoy.
 *
 * La prueba corre el script de verdad y le da como base un servidor TCP propio que cuenta las conexiones: «sin tocar la base» es
 * «cero conexiones», no «falló al conectar».
 */
import { spawn } from 'node:child_process'
import net from 'node:net'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const AVISO = 'escribe lotes sin su importe; reescríbelo antes de usarlo'
const SCRIPTS = ['scripts/recover-inventory-units.ts', 'scripts/recover-cost-per-unit.ts']

/** Corre el script con una base falsa que cuenta conexiones y las cierra al instante. */
async function correr(script: string, banderas: string[]): Promise<{ codigo: number | null; salida: string; conexiones: number }> {
  let conexiones = 0
  const servidor = net.createServer(socket => {
    conexiones++
    socket.destroy()
  })
  await new Promise<void>(listo => servidor.listen(0, '127.0.0.1', listo))
  const { port } = servidor.address() as net.AddressInfo
  try {
    const hijo = spawn(join(RAIZ, 'node_modules/.bin/tsx'), [script, ...banderas, '--venue-id=venue-de-prueba'], {
      cwd: RAIZ,
      env: { ...process.env, DATABASE_URL: `postgresql://nadie@127.0.0.1:${port}/nada?connect_timeout=3&pool_timeout=3` },
    })
    let salida = ''
    hijo.stdout.on('data', (c: Buffer) => (salida += c.toString()))
    hijo.stderr.on('data', (c: Buffer) => (salida += c.toString()))
    const codigo = await new Promise<number | null>(listo => hijo.on('close', listo))
    return { codigo, salida, conexiones }
  } finally {
    servidor.close()
  }
}

describe.each(SCRIPTS)('%s (T9, E22/E23)', script => {
  // 1. LO NUEVO: el freno
  it('con --execute sale con el aviso y código distinto de 0, sin abrir ninguna conexión', async () => {
    const r = await correr(script, ['--execute'])
    expect(r.codigo).not.toBe(0)
    expect(r.salida).toContain(AVISO)
    expect(r.conexiones).toBe(0)
  }, 90000)

  // 2. REGRESIÓN: lo que no cambia
  it('con --dry-run sigue como hoy: no lo frena el aviso y sí va a la base', async () => {
    const r = await correr(script, ['--dry-run'])
    expect(r.salida).not.toContain(AVISO)
    expect(r.conexiones).toBeGreaterThan(0)
  }, 90000)

  it('sin banderas (que es dry-run) tampoco lo frena el aviso', async () => {
    const r = await correr(script, [])
    expect(r.salida).not.toContain(AVISO)
    expect(r.conexiones).toBeGreaterThan(0)
  }, 90000)
})
