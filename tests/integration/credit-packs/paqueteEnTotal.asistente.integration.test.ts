/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: el asistente de la dueña (el MCP, con su catálogo real) y un paquete para varias clases:
 * lo encuentra por cualquiera de ellas, descuenta de ESE saldo, lo vende y dice para qué sirve. Cuál elige entre dos que sirven, y sus textos,
 * van en `tests/unit/mcp-customer/credit-packs.test.ts`.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { clasesDe } from '@/services/credits/coberturaDelSaldo'
import prisma from '@/utils/prismaClient'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

describe('D5 · el asistente con un paquete para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let conector: McpServer
  let asistente: Client

  beforeEach(async () => {
    estudio = await sembrarEstudio('asistente')
    const venueId = estudio.venue.id
    const scope = {
      staffId: estudio.staffId,
      activeOrg: venueId, // sólo entra en la firma de la confirmación
      scopes: ['mcp:read', 'mcp:write'],
      allowedVenueIds: [venueId],
      perVenueAccess: new Map([[venueId, { corePermissions: ['creditPacks:read', 'creditPacks:redeem', 'creditPacks:sell'] }]]),
    } as unknown as McpScope
    conector = new McpServer({ name: 'creditos', version: '1' })
    configureToolCatalog(conector, scope)
    registerCreditPackTools(conector, scope)
    asistente = new Client({ name: 'asistente', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([conector.connect(a), asistente.connect(b)])
  })
  afterEach(async () => {
    await asistente?.close()
    await conector?.close()
    await estudio?.limpiar()
  })

  const llamar = async (name: string, args: object = {}) => {
    const r = await asistente.callTool({ name, arguments: { venueId: estudio.venue.id, ...args } })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  const canjear = (product: string) => llamar('redeem_credit', { search: 'ana', product })
  const confirmar = (name: string, previa: { confirmationArguments: object; confirmationToken: string }) =>
    llamar(name, { ...previa.confirmationArguments, confirm: true, confirmationToken: previa.confirmationToken })
  const enUnaSemana = () => new Date(Date.now() + 7 * 24 * 3_600_000)
  const quedan = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity

  it('«redímele una de Yin»: sale del paquete de Hatha y Yin, uno menos en ESE saldo', async () => {
    const { hatha, yin, vinyasa } = estudio.clases
    const suyo = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })
    const deVinyasa = await estudio.saldo({ cubre: [vinyasa], cantidad: 4, expiresAt: enUnaSemana() })

    const previa = await canjear('Yin')
    expect(previa).toMatchObject({ resolvedBalanceId: suyo.balanceId, preview: { product: 'Hatha o Yin', remaining: 8, after: 7 } })
    expect(await quedan(suyo.balanceId)).toBe(8)

    expect(await confirmar('redeem_credit', previa)).toMatchObject({ ok: true, redeemed: { product: 'Hatha o Yin', remaining: 7 } })
    expect([await quedan(suyo.balanceId), await quedan(deVinyasa.balanceId)]).toEqual([7, 4])
  })

  it('«Yin» exacto, aunque sea adicional, gana a «Yin restaurativo», que vence antes; ya agotado, dice quién lo usó y no ofrece el otro', async () => {
    const { hatha, yin, restaurativo } = estudio.clases
    await prisma.product.update({ where: { id: restaurativo }, data: { name: 'Yin restaurativo' } })
    const suyo = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8, quedan: 1 })
    const elOtro = await estudio.saldo({ cubre: [restaurativo], cantidad: 5, expiresAt: enUnaSemana() })

    const previa = await canjear('yin')
    expect(previa).toMatchObject({ resolvedBalanceId: suyo.balanceId })
    expect((await confirmar('redeem_credit', previa)).ok).toBe(true)

    const no = await canjear('yin')
    expect(no.ok).toBe(false)
    expect(no.error).toMatch(/^Lupita Caja ya descontó 1 de Hatha o Yin a las .+ Ana no tiene créditos disponibles de "yin"\.$/)
    expect(await canjear('yin rest')).toMatchObject({ resolvedBalanceId: elOtro.balanceId })
  })

  it('vende el de seis clases: la vista previa dice las que HOY aceptan paquetes, y entrega UN saldo para las seis', async () => {
    const { hatha } = estudio.clases
    await estudio.paquete([{ cubre: Object.values(estudio.clases), quantity: 8 }], { name: '8 CLASES' })
    await prisma.product.update({ where: { id: hatha }, data: { allowCreditRedemption: false } }) // la primera

    const includes = [
      { product: 'Ashtanga, Prenatal y 3 más', credits: 8, goodFor: ['Ashtanga', 'Prenatal', 'Restaurativo', 'Vinyasa', 'Yin'] },
    ]
    expect((await llamar('list_credit_packs')).creditPacks).toMatchObject([{ name: '8 CLASES', notSellableBecause: [], includes }])
    const previa = await llamar('sell_credit_pack', { customerSearch: 'ana', packSearch: '8 clases' })
    expect(previa.preview.includes).toEqual(includes)

    const { sold } = await confirmar('sell_credit_pack', previa)
    const saldos = await prisma.creditItemBalance.findMany({
      where: { creditPackPurchaseId: sold.purchaseId },
      include: { alsoCovers: true },
    })
    expect(saldos).toMatchObject([{ productId: hatha, originalQuantity: 8, remainingQuantity: 8 }])
    expect(clasesDe(saldos[0]).sort()).toEqual(Object.values(estudio.clases).sort())

    // Lo que ya compró las dice todas, también la apagada.
    const goodFor = ['Ashtanga', 'Hatha', 'Prenatal', 'Restaurativo', 'Vinyasa', 'Yin']
    expect((await llamar('customer_credit_balance', { search: 'ana' })).purchases).toMatchObject([
      { pack: '8 CLASES', items: [{ product: 'Ashtanga, Hatha y 4 más', remaining: 8, original: 8, goodFor }] },
    ])
  })
})
