/**
 * 4d (hz:a3cf9914:D28, Codex código r1 #3): «Cobrar» de la TPV sólo acepta el PIN atado a su venta y a su importe
 * (`descuento-venta:…`). El PIN de cuenta que pide el POS (`descuento-cuenta:manual`, sin venta ni importe) no se gasta ahí.
 */
import { reclamarPinDeCuentaEnTx } from '@/services/mobile/permission-override.mobile.service'

const txCon = (operationKey: string) => {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 })
  const tx: any = {
    permissionOverride: { findFirst: jest.fn().mockResolvedValue({ operationKey }), updateMany },
    staffVenue: { findMany: jest.fn().mockResolvedValue([]) },
    $executeRaw: jest.fn(),
  }
  return { tx, updateMany }
}
const VENTA = '6f1c2a8e-1234-4abc-9def-0123456789ab'
const terminal = { venta: VENTA, cuadra: () => true, soloAtada: true as const }

describe('PIN del descuento a mano en «Cobrar» de la terminal', () => {
  it('el PIN de cuenta del POS (sin venta ni importe) no se gasta: noCuadra', async () => {
    const { tx, updateMany } = txCon('descuento-cuenta:manual')
    const r = await reclamarPinDeCuentaEnTx(tx, 'venue-1', 'tok', 'manual', 'order-1', new Date(), terminal)
    expect(r).toEqual({ reclamado: false, yaUsado: false, noCuadra: true })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('regresión: sin `soloAtada` (el POS) el PIN de cuenta se sigue gastando', async () => {
    const { tx, updateMany } = txCon('descuento-cuenta:manual')
    await reclamarPinDeCuentaEnTx(tx, 'venue-1', 'tok', 'manual', 'order-1', new Date(), { venta: VENTA, cuadra: () => true })
    expect(updateMany).toHaveBeenCalled()
  })

  it('el PIN atado a ESTA venta sí se gasta', async () => {
    const { tx, updateMany } = txCon(`descuento-venta:manual:${VENTA}:m1000`)
    await reclamarPinDeCuentaEnTx(tx, 'venue-1', 'tok', 'manual', 'order-1', new Date(), terminal)
    expect(updateMany).toHaveBeenCalled()
  })
})
