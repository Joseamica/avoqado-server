/**
 * Recibir una compra mueve el costo del insumo (hz:a66e7173:D10). Antes la recepción sólo subía `currentStock`: un insumo a
 * $0.50/g que llegaba a $0.60/g seguía valiendo $0.50 en la valuación y en las recetas. La regla es la MISMA del traslado:
 *   - `costPerUnit` = el último costo de compra (como el «costo por unidad» de Square al recibir);
 *   - `avgCostPerUnit` = promedio ponderado de lo que hay en los lotes (como el AVCO de Odoo), donde un saldo negativo no tiene
 *     valor: lo que paga esa deuda ya salió en una venta.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { costoAlRecibirCompraEnTx, costoDeCompraPorUnidadDelInsumo, costoPromedioAlEntrar } from '@/services/dashboard/fifoBatch.service'

const txCon = (fila: Record<string, unknown> | null) => ({ $queryRaw: jest.fn().mockResolvedValue(fila ? [fila] : []) }) as any

const costo = (saldo: number, promedio: number, entra: number, precio: number | string) =>
  costoAlRecibirCompraEnTx(
    txCon({ currentStock: new Decimal(saldo), avgCostPerUnit: new Decimal(promedio) }),
    'venue-1',
    'rm-1',
    new Decimal(entra),
    new Decimal(precio),
  )

describe('costo del insumo al recibir una compra (hz:a66e7173:D10)', () => {
  it('💰 100 g a $0.50 + 100 g a $0.60: último costo $0.60 y promedio $0.55', async () => {
    const r = await costo(100, 0.5, 100, '0.60')
    expect(r.costPerUnit?.toString()).toBe('0.6')
    expect(r.avgCostPerUnit?.toString()).toBe('0.55')
  })

  it('sin existencia antes: el promedio es el costo de la compra', async () => {
    const r = await costo(0, 0.5, 100, '0.60')
    expect(r.avgCostPerUnit?.toString()).toBe('0.6')
  })

  it('con saldo negativo (−20), lo que paga la deuda no se promedia: quedan 80 a $0.60', async () => {
    const r = await costo(-20, 0.5, 100, '0.60')
    expect(r.avgCostPerUnit?.toString()).toBe('0.6')
    expect(r.costPerUnit?.toString()).toBe('0.6')
  })

  it('si la compra no alcanza a pagar la deuda (−200 + 100), el promedio se queda; el último costo sí cambia', async () => {
    const r = await costo(-200, 0.5, 100, '0.60')
    expect(r.avgCostPerUnit?.toString()).toBe('0.5')
    expect(r.costPerUnit?.toString()).toBe('0.6')
  })

  it('una compra a $0 (regalo del proveedor) baja el promedio pero no borra el último costo conocido', async () => {
    const r = await costo(100, 0.5, 100, 0)
    expect(r.avgCostPerUnit?.toString()).toBe('0.25')
    expect(r.costPerUnit).toBeUndefined()
  })

  it('redondea a los 4 decimales de la columna', async () => {
    const r = await costo(3, 1, 3, '0.33333')
    expect(r.costPerUnit?.toString()).toBe('0.3333')
    expect(r.avgCostPerUnit?.toString()).toBe('0.6667')
  })

  // Codex r1 #3: el saldo se guarda con 3 decimales. −0.028 kg + 1 oz (0.0283495) quedan en 0 en la base: sin redondear, el
  // promedio salía de un «sobrante» de 0.0003 kg que no existe.
  it('mide lo que entra con los decimales del saldo: −0.028 + 0.0283495 = 0 ⇒ se queda el promedio de antes', async () => {
    const tx = txCon({ currentStock: new Decimal('-0.028'), avgCostPerUnit: new Decimal(100) })
    const r = await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal('0.0283495'), new Decimal('352.7399'))
    expect(r.avgCostPerUnit?.toString()).toBe('100')
    expect(r.costPerUnit?.toString()).toBe('352.7399')
  })

  // Codex r1 #4: una compra PAGADA cuyo costo por unidad no cabe en 4 decimales no es un regalo: no toca ni el último costo ni
  // el promedio (no se pueden guardar; el XML ya rechaza ese caso).
  it('un costo > 0 que no cabe en 4 decimales no mueve nada', async () => {
    const tx = txCon({ currentStock: new Decimal(1000), avgCostPerUnit: new Decimal('0.0001') })
    expect(await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal(1000000), new Decimal('0.00004'))).toEqual({})
  })

  // Codex r2 #5: 0.4 g de un insumo en kilos son 0.000 kg en la base: no entró nada al saldo, no se mueve nada.
  it('lo que entra y en la base es 0 (0.0004 kg) no mueve ni el costo ni el promedio', async () => {
    const tx = txCon({ currentStock: new Decimal(0), avgCostPerUnit: new Decimal(100) })
    expect(await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal('0.0004'), new Decimal(1000))).toEqual({})
  })

  it('costo de compra por unidad del insumo: presentación, misma unidad, conversión y conversión sin sentido', () => {
    const p = (unit: string, unitPrice: number, presentationFactor: number | null, rm: string) =>
      costoDeCompraPorUnidadDelInsumo(
        {
          unit,
          unitPrice: new Decimal(unitPrice),
          presentationFactor: presentationFactor === null ? null : new Decimal(presentationFactor),
        } as any,
        rm as any,
      )
    expect(p('KILOGRAM', 360, 12, 'KILOGRAM')?.toString()).toBe('30')
    expect(p('GRAM', 5, null, 'GRAM')?.toString()).toBe('5')
    expect(p('KILOGRAM', 10, null, 'GRAM')?.toString()).toBe('0.01')
    expect(p('OUNCE', 10, null, 'KILOGRAM')?.toFixed(4)).toBe('352.7399')
    // Codex r2 #6: °F → °C da un «factor» negativo; un costo así no se escribe.
    expect(p('FAHRENHEIT', 10, null, 'CELSIUS')).toBeNull()
  })

  it('lee saldo y promedio con el candado del insumo', async () => {
    const tx = txCon({ currentStock: new Decimal(1), avgCostPerUnit: new Decimal(1) })
    await costoAlRecibirCompraEnTx(tx, 'venue-1', 'rm-1', new Decimal(1), new Decimal(1))
    const sql = tx.$queryRaw.mock.calls[0][0].join('?')
    expect(sql).toMatch(/FOR UPDATE/)
    expect(sql).toMatch(/"avgCostPerUnit"/)
  })

  it('sin insumo no cambia nada (el que llama ya falla al subir el saldo)', async () => {
    expect(await costoAlRecibirCompraEnTx(txCon(null), 'v', 'rm', new Decimal(1), new Decimal(1))).toEqual({})
  })

  it('la regla pura es la del traslado: saldo positivo × promedio + valor que queda, entre el saldo nuevo', () => {
    expect(costoPromedioAlEntrar(new Decimal(10), new Decimal(5), new Decimal(12), new Decimal(13)).toFixed(4)).toBe('4.7692')
    expect(costoPromedioAlEntrar(new Decimal(-2), new Decimal(10), new Decimal(4), new Decimal(1)).toString()).toBe('4')
    expect(costoPromedioAlEntrar(new Decimal(-5), new Decimal(10), new Decimal(0), new Decimal(-2)).toString()).toBe('10')
  })
})
