/**
 * hz:433063d4:D18 (v42): el contrato interno de «Devolver paquete» (`IssueRefundInput.paquete`) NUNCA llega del cuerpo HTTP. Los
 * controladores que devuelven (panel, POS y MCP) arman la entrada de `issueRefund`/`issuePosRefund` campo por campo: ni copian el
 * cuerpo (`...req.body`, `...body`) ni nombran `paquete`. Sólo la puerta del paquete lo arma.
 */
import fs from 'fs'
import path from 'path'

const ROOT = path.join(__dirname, '../../..')
const ENTRADAS = [
  'src/controllers/dashboard/refund.dashboard.controller.ts',
  'src/controllers/mobile/refund.mobile.controller.ts',
  'src/mcp/tools/payments.ts',
]

/** El texto del objeto que recibe cada llamada a `issueRefund(`/`issuePosRefund(` (hasta su llave de cierre). */
function argumentos(texto: string): string[] {
  const salida: string[] = []
  for (const m of texto.matchAll(/\b(?:issueRefund|issuePosRefund)\(\s*\{/g)) {
    let i = m.index! + m[0].length
    let profundidad = 1
    for (; i < texto.length && profundidad > 0; i++) profundidad += texto[i] === '{' ? 1 : texto[i] === '}' ? -1 : 0
    salida.push(texto.slice(m.index!, i))
  }
  return salida
}

describe('el paquete no llega del cuerpo HTTP', () => {
  it.each(ENTRADAS)('%s arma su entrada campo por campo', archivo => {
    const llamadas = argumentos(fs.readFileSync(path.join(ROOT, archivo), 'utf8'))
    expect(llamadas.length).toBeGreaterThan(0)
    for (const llamada of llamadas) {
      expect(llamada).not.toMatch(/\bpaquete\b/)
      // Un spread de algo con nombre (`...req.body`, `...body`, `...input`) podría traerlo; los de un literal (`...(x ? {…} : {})`), no.
      expect(llamada).not.toMatch(/\.\.\.\s*[A-Za-z_$]/)
    }
  })
})
