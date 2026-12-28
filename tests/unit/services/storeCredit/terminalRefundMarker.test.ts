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

  // Codex r26: la espera del segundo candado también cuenta. Una vista previa de reembolso puede tener ocupada la primera cuenta.
  it.each([
    ['sin ninguna otra abierta', []],
    ['con otra ajena abierta', ['pago-ajeno']],
  ])('🔴 la terminal se abre MIENTRAS se espera ese candado, %s → 409', async (_n, antes) => {
    antes.forEach(id => marcarDevolucionEnTerminal(id))
    const tx = {
      $queryRaw: jest.fn(async (q: string[]) => {
        if (/FOR (NO KEY )?UPDATE/.test(q.join('?'))) marcarDevolucionEnTerminal('pago-de-c')
        return ['b', 'a', 'c'].map(id => ({ id }))
      }),
      payment: { count: jest.fn(async (q: { where: { id: { in: string[] } } }) => (q.where.id.in.includes('pago-de-c') ? 1 : 0)) },
    }
    const intento = rechazarSiLaTerminalEstaDevolviendo('v1', { orderId: 'b' }, tx as never)
    await expect(intento).rejects.toMatchObject({ statusCode: 409, code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
    antes.forEach(id => olvidarDevolucionEnTerminal(id))
  })
})
