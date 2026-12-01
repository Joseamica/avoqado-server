import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({
  resolveFacturapiKey: jest.fn(),
}))
import { resolveFacturapiKey } from '@/services/fiscal/fiscalProvider.factory'
import { searchPlatformSatCatalog } from '@/services/superadmin/platform-billing/platformSatCatalog.service'
import { PlatformBillingError } from '@/services/superadmin/platform-billing/platformEmisor.service'

const mockKey = resolveFacturapiKey as jest.Mock

const EMISOR = { id: 'em1', isActive: true, provider: 'FACTURAPI', providerKeyEnc: 'enc-key' }

function cliente() {
  const searchProducts = jest.fn().mockResolvedValue({ data: [{ key: '81112401', description: 'Renta de hardware' }] })
  const searchUnits = jest.fn().mockResolvedValue([{ key: 'E48', name: 'Unidad de servicio' }])
  return { searchProducts, searchUnits, make: jest.fn(() => ({ catalogs: { searchProducts, searchUnits } }) as any) }
}

describe('searchPlatformSatCatalog — el buscador del SAT de «Nueva factura» usa la llave del emisor de Avoqado', () => {
  beforeEach(() => mockKey.mockReset())

  it('busca productos con el texto y regresa clave + descripción', async () => {
    prismaMock.platformEmisor.findFirst.mockResolvedValue(EMISOR)
    mockKey.mockReturnValue('sk_live_org')
    const c = cliente()

    const res = await searchPlatformSatCatalog('product', 'renta', c.make)

    expect(c.make).toHaveBeenCalledWith('sk_live_org')
    expect(c.searchProducts).toHaveBeenCalledWith({ q: 'renta' })
    expect(res).toEqual([{ key: '81112401', description: 'Renta de hardware' }])
  })

  it('unidades: el nombre de Facturapi llega como descripción', async () => {
    prismaMock.platformEmisor.findFirst.mockResolvedValue(EMISOR)
    mockKey.mockReturnValue('sk_live_org')
    const c = cliente()

    expect(await searchPlatformSatCatalog('unit', '', c.make)).toEqual([{ key: 'E48', description: 'Unidad de servicio' }])
    expect(c.searchUnits).toHaveBeenCalledWith({})
  })

  it('con llave guardada NO pide la de pruebas; sin llave (QA) sí', async () => {
    mockKey.mockReturnValue('k')
    prismaMock.platformEmisor.findFirst.mockResolvedValue(EMISOR)
    await searchPlatformSatCatalog('product', 'x', cliente().make)
    expect(mockKey).toHaveBeenLastCalledWith(EMISOR, { sandbox: false })

    prismaMock.platformEmisor.findFirst.mockResolvedValue({ ...EMISOR, providerKeyEnc: null })
    await searchPlatformSatCatalog('product', 'x', cliente().make)
    expect(mockKey).toHaveBeenLastCalledWith({ ...EMISOR, providerKeyEnc: null }, { sandbox: true })
  })

  it('sin emisor o sin llave: error claro y no habla con Facturapi', async () => {
    const c = cliente()
    prismaMock.platformEmisor.findFirst.mockResolvedValue(null)
    await expect(searchPlatformSatCatalog('product', 'x', c.make)).rejects.toMatchObject({ code: 'NO_EMISOR' })

    prismaMock.platformEmisor.findFirst.mockResolvedValue(EMISOR)
    mockKey.mockReturnValue(null)
    await expect(searchPlatformSatCatalog('product', 'x', c.make)).rejects.toMatchObject({ code: 'NO_EMISOR' })
    expect(c.make).not.toHaveBeenCalled()
  })

  it('si Facturapi falla, sale como PROVIDER (502), no como un 500 suelto', async () => {
    prismaMock.platformEmisor.findFirst.mockResolvedValue(EMISOR)
    mockKey.mockReturnValue('k')
    const c = cliente()
    c.searchProducts.mockRejectedValue(new Error('timeout'))

    const err = await searchPlatformSatCatalog('product', 'x', c.make).catch(e => e)
    expect(err).toBeInstanceOf(PlatformBillingError)
    expect(err.code).toBe('PROVIDER')
  })
})
