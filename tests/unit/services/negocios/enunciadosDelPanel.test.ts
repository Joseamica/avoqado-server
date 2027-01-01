/**
 * El freno del MCP sólo corta lo que reconoce como lectura: un enunciado del panel con una función que no conoce seguiría corriendo
 * aunque ya nadie espere la respuesta. Aquí pasan los de verdad, como los manda cada servicio.
 */
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import type { PeriodoPedido } from '@/services/negocios/periodoDelPanel'
import { isReadOnlySql } from '@/utils/readOnlySql'

const mockEnunciados = new Set<string>()

jest.mock('@/services/access/basePlan.service', () => ({ venuesWithFeatureAccess: async (ids: string[]) => new Set(ids) }))

jest.mock('@/utils/prismaClient', () => {
  const { Prisma } = jest.requireActual('@prisma/client')
  const anotar = async (sql: string) => {
    mockEnunciados.add(sql)
    return []
  }
  return {
    __esModule: true,
    default: {
      $queryRaw: (partes: TemplateStringsArray, ...valores: unknown[]) => anotar(Prisma.sql(partes, ...valores).text),
      $queryRawUnsafe: anotar,
    },
  }
})

it('todos los enunciados del panel son lecturas para el freno, por hora, por día y por mes', async () => {
  const sucursal = { id: 'v1', name: 'Uno', slug: 'uno', organizationId: 'o1', organizationName: 'Negocio' }
  const sucursales = [{ ...sucursal, timezone: 'America/Mexico_City', currency: 'MXN', status: 'ACTIVE' as const }]
  const periodos: PeriodoPedido[] = [
    { period: 'today' },
    { period: 'custom', from: '2026-06-01', to: '2026-06-07' },
    { period: 'custom', from: '2026-01-01', to: '2026-06-30' },
  ]
  for (const p of periodos) await armarPanel(sucursales, p, new Date('2026-12-04T22:20:00Z'))

  // Ventas (cuentas, reembolsos, cobros y encargos) por hora, día y mes; la última venta, los productos, los dos avisos, a qué cuenta se
  // cobró y lo que conviene revisar (cancelaciones, reembolsos, caja y existencias). La de encargos va aparte porque su venta es del día en
  // que quedó pagado, no del de sus cobros; entra por el índice parcial de `workOrderId`.
  expect(mockEnunciados.size).toBe(4 * 3 + 5 + 4)
  expect([...mockEnunciados].filter(sql => !isReadOnlySql(sql))).toEqual([])
})
