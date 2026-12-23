/**
 * Recibir una compra mueve el costo del insumo (hz:a66e7173:D10). Antes la recepción sólo subía `currentStock`: un insumo a
 * $0.50/g que llegaba a $0.60/g seguía valiendo $0.50 en la valuación y en las recetas. La regla es la MISMA del traslado y es
 * la de Odoo (AVCO): el costo del insumo ES el promedio ponderado de lo que hay. Se escribe en `costPerUnit`, que es lo que leen
 * las recetas, la valuación y el DASHBOARD, y `avgCostPerUnit` queda igual. Parte del costo vigente, nunca del `avgCostPerUnit`
 * viejo (en producción hay insumos con ese campo descompuesto hasta 1000×, medido el 5-dic). El último precio de compra se
 * queda en el renglón de la orden y en el lote. Un saldo negativo no tiene valor: lo que paga esa deuda ya salió en una venta.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { costoAlRecibirCompraEnTx, costoDeCompraPorUnidadDelInsumo, costoPromedioAlEntrar } from '@/services/dashboard/fifoBatch.service'

const txCon = (fila: Record<string, unknown> | null) => ({ $queryRaw: jest.fn().mockResolvedValue(fila ? [fila] : []) }) as any

const costo = (saldo: number, costoVigente: number, entra: number, precio: number | string) =>
  costoAlRecibirCompraEnTx(
    txCon({ currentStock: new Decimal(saldo), costPerUnit: new Decimal(costoVigente) }),
    'venue-1',
    'rm-1',
    new Decimal(entra),
    new Decimal(precio),
  )

const ambos = (r: { costPerUnit?: Decimal; avgCostPerUnit?: Decimal }) => [r.costPerUnit?.toString(), r.avgCostPerUnit?.toString()]

describe('costo del insumo al recibir una compra (hz:a66e7173:D10)', () => {
  // hz:ddfcd1d0:D4 (Codex r4 #2): el costo de lo que se hace aquí lo pone el dueño (va en la receta del producto); una compra
  // conserva su costo en su propio lote, pero no lo cambia para las siguientes horneadas.
  it('insumo «Lo hacemos aquí»: una compra a $3 no le cambia el costo', async () => {
    const tx = txCon({ currentStock: new Decimal(0), costPerUnit: new Decimal(0), producedInHouse: true })
    expect(await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal(10), new Decimal(3))).toEqual({})
  })

  it('💰 10 L a $20 + 10 L a $25: el costo queda en $22.50 (promedio), en los dos campos', async () => {
    expect(ambos(await costo(10, 20, 10, 25))).toEqual(['22.5', '22.5'])
  })

  it('parte del costo vigente: un avgCostPerUnit viejo y descompuesto (379 contra 2.70) no cuenta', async () => {
    const tx = txCon({ currentStock: new Decimal(100), costPerUnit: new Decimal('2.7'), avgCostPerUnit: new Decimal(379) })
    expect(ambos(await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal(100), new Decimal('3.1')))).toEqual(['2.9', '2.9'])
  })

  it('sin existencia antes: el costo es el de la compra', async () => {
    expect(ambos(await costo(0, 0.5, 100, '0.60'))).toEqual(['0.6', '0.6'])
  })

  it('con saldo negativo (−20), lo que paga la deuda no se promedia: quedan 80 a $0.60', async () => {
    expect(ambos(await costo(-20, 0.5, 100, '0.60'))).toEqual(['0.6', '0.6'])
  })

  it('si la compra no alcanza a pagar la deuda (−200 + 100), el costo se queda', async () => {
    expect(ambos(await costo(-200, 0.5, 100, '0.60'))).toEqual(['0.5', '0.5'])
  })

  it('lo que había a $0 (costo nunca capturado) no entra al promedio: 10 a $0 + 10 a $25 ⇒ $25, no $12.50', async () => {
    expect(ambos(await costo(10, 0, 10, 25))).toEqual(['25', '25'])
  })

  it('una compra a $0 (regalo, o precio sin capturar) no entra al costo: no cambia nada', async () => {
    expect(await costo(100, 0.5, 100, 0)).toEqual({})
  })

  // hz:ca369b5a:D1: la columna guarda 8 decimales (antes 4: daba 0.6667).
  it('redondea UNA vez, al final, a los 8 decimales de la columna', async () => {
    expect(ambos(await costo(3, 1, 3, '0.33333'))).toEqual(['0.666665', '0.666665'])
    expect(ambos(await costo(0, 0, 3, '0.123456789'))).toEqual(['0.12345679', '0.12345679'])
  })

  // hz:ca369b5a:D1 (Codex D10 r4 #1): 1 kg a $40 en un insumo de MILIGRAMOS es $0.00004/mg. Con 4 decimales se guardaba
  // $0.0000 y la compra no movía el costo; con 8 queda exacto.
  it('💰 insumo en miligramos: 1,000,000 mg a $40/kg ⇒ $0.00004 por mg', async () => {
    expect(ambos(await costo(0, 0, 1000000, '0.00004'))).toEqual(['0.00004', '0.00004'])
    // con existencia a $0.0001/mg: (1,000 × 0.0001 + 1,000,000 × 0.00004) ÷ 1,001,000 = 0.0000400599…
    const tx = txCon({ currentStock: new Decimal(1000), costPerUnit: new Decimal('0.0001') })
    expect(ambos(await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal(1000000), new Decimal('0.00004')))).toEqual([
      '0.00004006',
      '0.00004006',
    ])
  })

  // hz:ca369b5a:D1: una caja de 20 kg a $333.33 en GRAMOS es $0.0166665/g; con 4 decimales era $0.0167 (+0.2 %).
  it('💰 caja de 20 kg a $333.33 en gramos: $0.0166665 por g, no $0.0167', async () => {
    expect(ambos(await costo(0, 0, 20000, '0.0166665'))).toEqual(['0.0166665', '0.0166665'])
  })

  // Codex r1 #3: el saldo se guarda con 3 decimales. −0.028 kg + 1 oz (0.0283495) quedan en 0 en la base: sin redondear, el
  // costo salía de un «sobrante» de 0.0003 kg que no existe.
  it('mide lo que entra con los decimales del saldo: −0.028 + 0.0283495 = 0 ⇒ se queda el costo de antes', async () => {
    const tx = txCon({ currentStock: new Decimal('-0.028'), costPerUnit: new Decimal(100) })
    const r = await costoAlRecibirCompraEnTx(tx, 'v', 'rm', new Decimal('0.0283495'), new Decimal('352.7399'))
    expect(ambos(r)).toEqual(['100', '100'])
  })

  // Codex r1 #4: un costo que en la columna (8 decimales desde D1) es 0 no se puede guardar; una compra PAGADA no es un regalo:
  // no toca nada.
  it('un costo > 0 que no cabe en 8 decimales no mueve nada', async () => {
    expect(await costo(0, 0, 1000000, '0.000000004')).toEqual({})
  })

  // Codex r2 #5: 0.4 g de un insumo en kilos son 0.000 kg en la base: no entró nada al saldo, no se mueve nada.
  it('lo que entra y en la base es 0 (0.0004 kg) no mueve el costo', async () => {
    const tx = txCon({ currentStock: new Decimal(0), costPerUnit: new Decimal(100) })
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
    // Codex D1 código r13 #2: °C → °F suma 32, no multiplica: el «factor» de 1 °C (33.8) no sirve para 100 °C. No hay costo por unidad.
    expect(p('CELSIUS', 1, null, 'FAHRENHEIT')).toBeNull()
  })

  it('lee saldo y costo vigente con el candado del insumo', async () => {
    const tx = txCon({ currentStock: new Decimal(1), costPerUnit: new Decimal(1) })
    await costoAlRecibirCompraEnTx(tx, 'venue-1', 'rm-1', new Decimal(1), new Decimal(1))
    const sql = tx.$queryRaw.mock.calls[0][0].join('?')
    expect(sql).toMatch(/FOR UPDATE/)
    expect(sql).toMatch(/"costPerUnit"/)
    expect(sql).not.toMatch(/"avgCostPerUnit"/)
  })

  it('sin insumo no cambia nada (el que llama ya falla al subir el saldo)', async () => {
    expect(await costoAlRecibirCompraEnTx(txCon(null), 'v', 'rm', new Decimal(1), new Decimal(1))).toEqual({})
  })

  it('la regla pura es la del traslado: saldo positivo × promedio + valor que queda, entre el saldo nuevo', () => {
    expect(costoPromedioAlEntrar(new Decimal(10), new Decimal(5), new Decimal(12), new Decimal(13), new Decimal(0)).toFixed(4)).toBe(
      '4.7692',
    )
    expect(costoPromedioAlEntrar(new Decimal(-2), new Decimal(10), new Decimal(4), new Decimal(1), new Decimal(0)).toString()).toBe('4')
    expect(costoPromedioAlEntrar(new Decimal(-5), new Decimal(10), new Decimal(0), new Decimal(-2), new Decimal(0)).toString()).toBe('10')
    // Sin costo antes: sólo lo que llegó (traslado de 3 a $4 sobre 5 sin costo ⇒ $4); con todo retenido, el costo de lo que llega.
    expect(costoPromedioAlEntrar(new Decimal(5), new Decimal(0), new Decimal(12), new Decimal(8), new Decimal(9)).toString()).toBe('4')
    expect(costoPromedioAlEntrar(new Decimal(5), new Decimal(0), new Decimal(0), new Decimal(5), new Decimal(9)).toString()).toBe('9')
  })
})
