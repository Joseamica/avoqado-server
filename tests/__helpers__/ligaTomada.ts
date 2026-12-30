/**
 * hz:57ef22f9:D4 · Abrir o cobrar un pago de una liga toma la fila de su liga. En las pruebas con la base simulada que no tratan de eso, la
 * liga está activa, es reutilizable y no tiene cobros. Lo de verdad (un solo uso, dos personas a la vez) lo prueba
 * `tests/integration/dashboard/ligaUnSoloUso.integration.test.ts` contra Postgres.
 */
import { prismaMock } from './setup'

export function ligaTomadaPorDefault(): void {
  const lasDemas = prismaMock.$queryRaw.getMockImplementation()
  prismaMock.$queryRaw.mockImplementation((sql: any, ...valores: any[]) =>
    Array.isArray(sql) && sql.join('?').includes('FROM "PaymentLink" WHERE "id" = ? FOR UPDATE')
      ? Promise.resolve([{ status: 'ACTIVE', isReusable: true, paymentCount: 0 }])
      : lasDemas?.(sql, ...valores),
  )
  prismaMock.paymentLink.update.mockResolvedValue({})
}
