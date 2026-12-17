/**
 * hz:b7db38c8:D1: doble de `unirCuentas.mobile.service` para probar el reducer de la cola sin Postgres: la unión con su recibo llama a
 * `mergeOrders` (ya simulado) y contesta «aplicada»; lo que éste lance lo clasifica el reducer. El recibo de verdad se prueba en
 * `tests/integration/mobile/mobileWriters.atomic.integration.test.ts`.
 */
import * as orderMobileService from '@/services/mobile/order.mobile.service'

export const unirCuentasConRecibo = jest.fn(async (p: any) => {
  await orderMobileService.mergeOrders(p.venueId, p.orderId, p.sourceOrderId, p.staffId, p.unir)
  return { reply: { kind: 'TERMINAL', envelope: { outcome: 'APPLIED' } } }
})
