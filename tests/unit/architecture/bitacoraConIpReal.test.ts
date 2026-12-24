/**
 * hz:b1dd1933:D4 — detrás de Cloudflare, `req.ip` es el borde compartido por toda una región (medición en `src/utils/clientIp.ts`):
 * guardado en una bitácora no dice de dónde vino nadie. Lo que se guarda con nombre de IP sale de `ipDelCliente(req)`.
 *
 * Límite conocido: lee el texto. Un `req.ip` que pase por una variable con otro nombre no se ve.
 */
import { execFileSync } from 'child_process'
import * as path from 'path'

const RAIZ = path.resolve(__dirname, '../../..')
const GUARDA_REQ_IP = String.raw`(ipAddress|lastUsedIp)( *:| *=) *req\.ip([^a-zA-Z]|$)`

/** No guardan en la bitácora: los límites registran la misma llave con la que cuentan, y el chatbot SQL es legacy. */
const FUERA = [/-rate-limit\.middleware\.ts$/, /text-to-sql-assistant\.controller\.ts$/]

it('ninguna bitácora guarda `req.ip`', () => {
  const salida = execFileSync('sh', ['-c', 'grep -rnE --include="*.ts" "$1" src || true', 'sh', GUARDA_REQ_IP], {
    cwd: RAIZ,
    encoding: 'utf8',
  })
  const encontrados = salida.split('\n').filter(l => l && !FUERA.some(f => f.test(l.split(':')[0])))
  expect(encontrados).toEqual([])
})
