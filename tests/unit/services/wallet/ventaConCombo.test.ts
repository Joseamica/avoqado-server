/**
 * S3 (hz:ca384958:D3): `ventaConComboSinPagarEnTx` dice si una venta trae la fila viva de un premio combo y no tiene ningún pago que
 * cuente (un cierre de $0 también cuenta). La regla SQL del combo es la de S4 (`jsonb_typeof` antes de `jsonb_array_length`: un premio
 * sin partes guarda JSON null). Postgres real: la integración de la limpieza.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { STAMP_COMBO_ONE_PAYMENT, premioEsComboSql, ventaConComboSinPagarEnTx } from '@/services/wallet/ventaConCombo'

const input = { venueId: 'v1', orderId: 'o1' }
const sinPagos = { _sum: { amount: null, tipAmount: null, reopenedAmount: null, reopenedTipAmount: null }, _count: 0 }

beforeEach(() => jest.clearAllMocks())

describe('ventaConComboSinPagarEnTx', () => {
  it('con la fila viva de un combo y sin pagos: true', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ conCombo: true }])
    prismaMock.payment.aggregate.mockResolvedValue(sinPagos as any)
    await expect(ventaConComboSinPagarEnTx(prismaMock, input)).resolves.toBe(true)
  })

  it('con un pago de $0 (el cierre de una venta que el premio dejó en $0): false', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ conCombo: true }])
    prismaMock.payment.aggregate.mockResolvedValue({
      ...sinPagos,
      _count: 1,
      _sum: { ...sinPagos._sum, amount: new Prisma.Decimal(0) },
    } as any)
    await expect(ventaConComboSinPagarEnTx(prismaMock, input)).resolves.toBe(false)
  })

  it('sin la fila de un combo, cancelada o de otro negocio: false, sin leer pagos', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ conCombo: false }])
    await expect(ventaConComboSinPagarEnTx(prismaMock, input)).resolves.toBe(false)
    prismaMock.$queryRaw.mockResolvedValue([])
    await expect(ventaConComboSinPagarEnTx(prismaMock, input)).resolves.toBe(false)
    expect(prismaMock.payment.aggregate).not.toHaveBeenCalled()
  })

  it('la regla del combo pregunta el tipo antes del largo y se une por el premio con el negocio', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ conCombo: false }])
    await ventaConComboSinPagarEnTx(prismaMock, input)
    const [strings, ...values] = prismaMock.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]]
    const texto = Prisma.sql(strings, ...values).text
    expect(texto).toMatch(/CASE WHEN jsonb_typeof\(sr\.parts\) = 'array' THEN jsonb_array_length\(sr\.parts\) ELSE 0 END > 1/)
    expect(texto).toMatch(/sr\."orderDiscountId" = d\.id/)
    expect(texto).toMatch(/sr\."venueId" = o\."venueId"/)
    expect(texto).toMatch(/'CANCELLED'/)
    expect(premioEsComboSql('x').sql).toContain('jsonb_typeof(x.parts)')
  })

  it('STAMP_COMBO_ONE_PAYMENT lleva su código y su texto', () => {
    expect(STAMP_COMBO_ONE_PAYMENT).toEqual({ code: 'STAMP_COMBO_ONE_PAYMENT', message: 'El premio combo se cobra en un solo pago' })
  })
})

/**
 * Sin cambio de contrato (decisión A, r8 #6): la comprobación del combo vive SÓLO en la guarda de cancelar. Quitar un descuento en la
 * TPV de un pedido con tarjeta en línea (`assertCardOrderMoneyFrozenInTx`, `removeDiscountFromOrder`), un cargo por servicio
 * (`assertNotCardOnlineOrderInTx`), anular en la TPV y un abono de otra caja siguen como hoy: ninguno la llama.
 */
describe('decisión A · la comprobación del combo sólo la llama la guarda de cancelar', () => {
  const fs = require('fs') as typeof import('fs')
  const path = require('path') as typeof import('path')

  const SRC = path.join(__dirname, '../../../../src')
  const archivos = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const p = path.join(dir, e.name)
      return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
    })
  const quienes = (patron: RegExp) =>
    archivos(SRC)
      .filter(f => patron.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(SRC, f))
      .sort()

  it('ventaConComboSinPagarEnTx y aprobacionPorRegistrarDeLaOrdenEnTx: sólo la guarda (y quien las define)', () => {
    expect(quienes(/ventaConComboSinPagarEnTx\(/)).toEqual(['services/shared/orderCancelGuard.ts', 'services/wallet/ventaConCombo.ts'])
    expect(quienes(/aprobacionPorRegistrarDeLaOrdenEnTx\(/)).toEqual([
      'services/shared/orderCancelGuard.ts',
      'services/terminal-payment.service.ts',
    ])
  })

  it('los candados del pedido con tarjeta en línea y quitar un descuento no la miran', () => {
    for (const f of ['services/online-ordering/card/guards.ts', 'services/dashboard/discountEngine.service.ts']) {
      expect(fs.readFileSync(path.join(SRC, f), 'utf8')).not.toMatch(/ventaConCombo|aprobacionPorRegistrar/)
    }
  })
})
