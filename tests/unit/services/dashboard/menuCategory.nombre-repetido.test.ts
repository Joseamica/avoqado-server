/**
 * hz:5fad4f26:D2 (1-dic-2026): al renombrar una categoría con el nombre de otra, el panel enseñaba
 * «A category with the name 'Pizzas' already exists in this venue.» en inglés. Al crear ya salía en español.
 * El aviso del renombrado dice ahora lo mismo que el del alta.
 */
import { prismaMock } from '../../../__helpers__/setup'
import * as menuService from '../../../../src/services/dashboard/menu.dashboard.service'

jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

jest.mock('../../../../src/utils/slugify', () => ({
  generateSlug: jest.fn((name: string) => name.toLowerCase().replace(/\s+/g, '-')),
}))

const categoria = (overrides: Record<string, any> = {}) => ({
  id: 'cat-001',
  venueId: 'venue-xyz',
  name: 'Bizcochero',
  slug: 'bizcochero',
  deletedAt: null,
  ...overrides,
})

describe('updateMenuCategory — nombre que ya tiene otra categoría', () => {
  beforeEach(() => jest.clearAllMocks())

  it('lo rechaza con el mismo aviso en español que el alta, y no guarda nada', async () => {
    prismaMock.menuCategory.findUnique
      .mockResolvedValueOnce(categoria() as any) // la que se edita
      .mockResolvedValueOnce(categoria({ id: 'cat-002', name: 'Pizzas', slug: 'pizzas' }) as any) // la dueña del nombre

    const intento = menuService.updateMenuCategory('venue-xyz', 'cat-001', { name: 'Pizzas' } as any)

    await expect(intento).rejects.toMatchObject({
      statusCode: 400,
      message: "Ya existe una categoría con el nombre 'Pizzas' en este establecimiento.",
    })
    expect(prismaMock.menuCategory.update).not.toHaveBeenCalled()
  })

  it('el aviso ya no sale en inglés', async () => {
    prismaMock.menuCategory.findUnique
      .mockResolvedValueOnce(categoria() as any)
      .mockResolvedValueOnce(categoria({ id: 'cat-002', name: 'Pizzas', slug: 'pizzas' }) as any)

    await expect(menuService.updateMenuCategory('venue-xyz', 'cat-001', { name: 'Pizzas' } as any)).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringMatching(/already exists|A category/i) }),
    )
  })
})
