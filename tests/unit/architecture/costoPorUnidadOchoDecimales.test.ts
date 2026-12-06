import { readFileSync } from 'fs'
import { join } from 'path'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '@/services/inventory/decimalesDelCosto'

// hz:ca369b5a:D1: todo costo POR UNIDAD de un insumo se guarda con los mismos decimales. Si una columna se queda en 4, el costo que
// viaja de una a otra (proveedor → orden → lote → insumo) se redondea en el camino y en unidades chicas llega en $0.
const COLUMNAS = [
  ['RawMaterial', 'costPerUnit'],
  ['RawMaterial', 'avgCostPerUnit'],
  ['StockBatch', 'costPerUnit'],
  ['InterVenueTransferAllocation', 'costPerUnit'],
  ['PurchaseOrderItem', 'unitPrice'],
  ['SupplierPricing', 'pricePerUnit'],
]

it.each(COLUMNAS)('%s.%s guarda los decimales del costo por unidad', (modelo, campo) => {
  const schema = readFileSync(join(__dirname, '../../../prisma/schema.prisma'), 'utf8')
  const bloque = schema.match(new RegExp(`\\nmodel ${modelo} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? ''
  const linea = bloque.split('\n').find(l => new RegExp(`^\\s*${campo}\\s`).test(l)) ?? ''
  expect(linea).toContain(`@db.Decimal(14, ${DECIMALES_DEL_COSTO_POR_UNIDAD})`)
})
