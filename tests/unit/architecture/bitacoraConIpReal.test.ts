/**
 * hz:b1dd1933:D4 — detrás de Cloudflare, `req.ip` es el borde compartido por toda una región (medición en `src/utils/clientIp.ts`):
 * guardado en una bitácora no dice de dónde vino nadie. Lo que se guarda con nombre de IP sale de `ipDelCliente(req)`.
 *
 * Límite conocido: lee el texto, y del `ip:` de tarjetas de regalo por teléfono no avisa (comparte archivo con un límite). Un `req.ip` que pase por una variable con otro nombre no se ve.
 */
import { execFileSync } from 'child_process'
import * as path from 'path'

const RAIZ = path.resolve(__dirname, '../../..')
const GUARDA_REQ_IP = String.raw`(ipAddress|lastUsedIp)( *:| *=) *req\.ip([^a-zA-Z]|$)`

/** Ahí `ip` sólo se guarda (consentimiento, código de acceso). En el kiosco y las tarjetas de regalo sí es llave de un límite. */
const GUARDA_IP_EN_PUBLICO = String.raw`(ip:|,) *req\.ip([^a-zA-Z]|$)`

/** No guardan en la bitácora: los límites registran la misma llave con la que cuentan, y el chatbot SQL es legacy. */
const FUERA = [/-rate-limit\.middleware\.ts$/, /text-to-sql-assistant\.controller\.ts$/]

const buscar = (patron: string, carpeta: string) =>
  execFileSync('sh', ['-c', 'grep -rnE --include="*.ts" "$1" "$2" || true', 'sh', patron, carpeta], { cwd: RAIZ, encoding: 'utf8' })
    .split('\n')
    .filter(l => l && !FUERA.some(f => f.test(l.split(':')[0])))

it('ninguna bitácora guarda `req.ip`', () => {
  expect(buscar(GUARDA_REQ_IP, 'src')).toEqual([])
  expect(buscar(GUARDA_IP_EN_PUBLICO, 'src/controllers/public')).toEqual([])
})
