import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { CONTESTAN_SU_RECIBO } from '../../../src/mcp/catalog'

/**
 * hz:39ee10e9:D4. Una confirmación se aplica a lo que mostró la vista previa. La herramienta que busca por texto vuelve a buscar al confirmar:
 * debe decir en quién cayó (`cayoEnOtro`, ver `loQueSeVio.ts`) o atar la ficha que se VIO (`resolved…`, `expectedCustomerId`, `purchaseId`).
 */
const TOOLS = join(__dirname, '../../../src/mcp/tools')
const BUSCA =
  /personSearchWhere\(|clientesQueCoinciden\(|name: \{ contains:|resolveProductV1\(|normalize\(m\.displayName|norm\(to(Supervisor|Promoter)Name|q: promoterName|categoryName\)|resolveStaffByCode\(/
const ATA_LO_QUE_SE_VIO = /cayoEnOtro\(|\n\s+(resolved\w+Id: |expectedCustomerId: \w+\.id|purchaseId: )/

const herramientas = readdirSync(TOOLS, { recursive: true, encoding: 'utf8' })
  .filter(f => f.endsWith('.ts'))
  .flatMap(f =>
    readFileSync(join(TOOLS, f), 'utf8')
      .split(/\n\s+server\.tool\(\n\s+'/)
      .slice(1)
      .map(codigo => ({ nombre: codigo.slice(0, codigo.indexOf("'")), codigo })),
  )
const buscan = herramientas.filter(({ codigo }) => codigo.includes('requiresConfirmation: true') && BUSCA.test(codigo))

it('encuentra las que buscan por texto', () => {
  expect(buscan.map(h => h.nombre)).toEqual(expect.arrayContaining(['adjust_stock', 'sell_credit_pack', 'adjust_loyalty_points']))
})

it.each(buscan)('$nombre confirma sobre lo que se VIO', ({ codigo }) => {
  expect(codigo.slice(codigo.indexOf('async ('))).toMatch(ATA_LO_QUE_SE_VIO)
})

// El aviso «ya se confirmó» sale sólo donde pedirlo otra vez suma, resta, cobra, manda o crea de nuevo. Donde se fija un valor o la base ya
// rechaza la segunda, un aviso de más hace que alguien deje de hacer un cambio bueno (Codex r7). Si agregas una que repite, ponla aquí.
it('avisan de una repetición sólo las que hacen daño al repetirse', () => {
  const avisan = herramientas.filter(h => h.codigo.includes('siSeRepite(')).map(h => h.nombre)
  expect(avisan.sort()).toEqual([
    'add_service_pay_adjustment',
    'adjust_loyalty_points',
    'adjust_raw_material_stock',
    'adjust_stamps', // sólo al completar la cartilla: da otro premio
    'adjust_stock',
    'create_customer_payment_link',
    'create_discount',
    'create_loyalty_promotion',
    'create_payment_link',
    'create_percent_promotion',
    'create_promotion',
    'issue_refund',
    'manage_document_request',
    'manage_gift_card', // sólo sumar o restar saldo
    'manage_promoter_phone', // sólo el código nuevo: invalida el anterior
    'record_manual_payment',
    'refund_card_on_terminal',
    'refund_order_items',
    'refund_payment_link_to_card',
    'resolve_inter_venue_transfer_variance',
    'sell_credit_pack',
    'send_avoqado_feedback',
    'send_cfdi_email',
  ])
})

it('lo que se deja fuera de la comparación está atado con lo que encontró o lo dice lo calculado', () => {
  const sin = herramientas.filter(h => h.codigo.includes('siSeRepite({ sin:'))
  expect(sin.length).toBeGreaterThan(3)
  for (const h of sin) expect([h.nombre, /cayoEnOtro\(|siSeRepite\(\{ sin: [^}]*, con: /.test(h.codigo)]).toEqual([h.nombre, true])
})

// Vencida, una confirmación sólo pasa para contestar lo que ya hizo. La que no lo revisara, lo haría otra vez (hz:39ee10e9:D3 y D6).
it.each([...CONTESTAN_SU_RECIBO])('%s, con la confirmación vencida, sólo contesta', nombre => {
  expect(herramientas.find(h => h.nombre === nombre)?.codigo).toContain("'confirmacionVencida' in delCatalogo")
})
