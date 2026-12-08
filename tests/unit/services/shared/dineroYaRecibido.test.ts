import { declararSinVentaNuevaEnTx, tarjetaConEvidenciaDelBanco } from '@/services/shared/dineroYaRecibido'

/** hz:ddfcd1d0:D5 (B, Codex r4 #1 y #7): qué cuenta como dinero del banco, y que la declaración nombra a SU sucursal. */
const TARJETA = { method: 'CREDIT_CARD', status: 'COMPLETED', authorizationNumber: '123456', merchantAccountId: 'ma-1' }

describe('tarjetaConEvidenciaDelBanco', () => {
  it('tarjeta COMPLETED con autorización (o referencia) del procesador y afiliación: sí', () => {
    expect(tarjetaConEvidenciaDelBanco(TARJETA)).toBe(true)
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, authorizationNumber: '', referenceNumber: 'REF-9' })).toBe(true)
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, merchantAccountId: undefined, blumonSerialNumber: '2841548417' })).toBe(true)
  })

  it.each([
    ['aprobado sólo del chip (PAX 2.10.0)', { authorizationNumber: 'OFFLINE_APPROVED', referenceNumber: 'OFFLINE-1733300000000' }],
    ['sin autorización ni referencia', { authorizationNumber: undefined }],
    ['sin afiliación', { merchantAccountId: ' ' }],
    ['efectivo', { method: 'CASH' }],
    ['no completada', { status: 'PENDING' }],
  ])('%s: no', (_caso, cambio) => {
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, ...cambio })).toBe(false)
  })
})

describe('declararSinVentaNuevaEnTx', () => {
  it('declara «<sucursal>|<motivo>» y contesta si la sucursal tiene las ventas apagadas', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([{ salesEnabled: false }])
    await expect(declararSinVentaNuevaEnTx({ $queryRaw } as any, 'venue-1', 'devolucion')).resolves.toBe(true)
    const valores = ($queryRaw.mock.calls[0] as unknown[]).slice(1)
    expect(valores).toEqual(['venue-1|devolucion', 'venue-1'])
  })
})
