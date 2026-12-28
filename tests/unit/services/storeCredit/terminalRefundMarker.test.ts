import {
  marcarDevolucionEnTerminal,
  olvidarDevolucionEnTerminal,
  rechazarSiLaTerminalEstaDevolviendo,
} from '@/services/storeCredit/terminalRefundMarker'

/** hz:801a9cf9:D2 (Codex r25): la terminal se consulta con la compra YA bloqueada, no con la lista que se conocía antes de esperar. */
describe('rechazarSiLaTerminalEstaDevolviendo: compra que crece mientras se espera el candado', () => {
  afterEach(() => olvidarDevolucionEnTerminal('pago-de-c'))

  it('🔴 un Cambio liga la venta C mientras se espera, y la terminal está devolviendo de C → 409', async () => {
    marcarDevolucionEnTerminal('pago-de-c')
    let bloqueada = false
    const tx = {
      $queryRaw: jest.fn(async (q: { strings?: string[]; sql?: string } | string[]) => {
        const sql = Array.isArray(q) ? q.join('?') : (q.sql ?? q.strings?.join('?') ?? '')
        if (/FOR (NO KEY )?UPDATE/.test(sql)) bloqueada = true
        return (bloqueada ? ['b', 'a', 'c'] : ['b', 'a']).map(id => ({ id }))
      }),
      payment: { count: jest.fn(async (q: { where: { orderId: { in: string[] } } }) => (q.where.orderId.in.includes('c') ? 1 : 0)) },
    }
    await expect(rechazarSiLaTerminalEstaDevolviendo('v1', { orderId: 'b' }, tx as never)).rejects.toMatchObject({
      statusCode: 409,
      code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS',
    })
  })
})
