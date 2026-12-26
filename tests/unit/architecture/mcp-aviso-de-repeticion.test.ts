import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

/**
 * hz:39ee10e9:D4 (Codex r6): el aviso «este mismo cambio ya se confirmó» compara lo que se va a confirmar. Si la herramienta busca por texto,
 * sus argumentos no dicen en quién cayó: su vista previa debe atar la ficha (`resolved…`, `expectedCustomerId`, `purchaseId`) o dar `sobre`.
 */
const TOOLS = join(__dirname, '../../../src/mcp/tools')
const BUSCA =
  /personSearchWhere\(|name: \{ contains:|resolveProductV1\(|normalize\(m\.displayName|norm\(to(Supervisor|Promoter)Name|q: promoterName/
const DICE_EN_QUIEN = /\n\s+(sobre: |sobre,|resolved\w+Id: |expectedCustomerId: \w+\.id|purchaseId: |itemId: )/

const herramientas = readdirSync(TOOLS)
  .filter(f => f.endsWith('.ts'))
  .flatMap(f =>
    readFileSync(join(TOOLS, f), 'utf8')
      .split(/\n {2}server\.tool\(\n\s+'/)
      .slice(1)
      .map(codigo => ({ nombre: codigo.slice(0, codigo.indexOf("'")), codigo })),
  )
  .filter(({ codigo }) => codigo.includes('requiresConfirmation: true') && BUSCA.test(codigo))

it('encuentra las que buscan por texto', () => {
  expect(herramientas.map(h => h.nombre)).toEqual(expect.arrayContaining(['adjust_stock', 'sell_credit_pack', 'adjust_loyalty_points']))
})

it.each(herramientas)('$nombre dice en quién cae su búsqueda', ({ codigo }) => {
  expect(codigo.slice(codigo.indexOf('async ('))).toMatch(DICE_EN_QUIEN)
})
