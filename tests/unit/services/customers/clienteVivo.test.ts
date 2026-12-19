import { exigirClienteVivo } from '@/services/customers/clienteVivo'

const db = (ficha: { active: boolean } | null) => ({ $queryRaw: jest.fn().mockResolvedValue(ficha ? [ficha] : []) }) as any

describe('exigirClienteVivo (hz:575c6f3a:D1)', () => {
  it('deja pasar a una ficha viva de este negocio, leída con candado compartido y por negocio', async () => {
    const d = db({ active: true })
    await expect(exigirClienteVivo(d, 'v1', 'c1')).resolves.toBeUndefined()
    const [partes, ...valores] = d.$queryRaw.mock.calls[0]
    expect(partes.join('?')).toMatch(/"venueId" = \?.*FOR SHARE/s)
    expect(valores).toEqual(['c1', 'v1'])
  })

  it('una ficha eliminada: 409 «Este cliente fue eliminado.»', async () => {
    await expect(exigirClienteVivo(db({ active: false }), 'v1', 'c1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este cliente fue eliminado.',
    })
  })

  it('hz:95925cb6:D13 · una ficha juntada con otra viva no está eliminada: pasa (la base guarda lo nuevo en la que quedó)', async () => {
    const d = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ active: false, juntadaConId: 'c2' }])
        .mockResolvedValueOnce([{ active: true }]),
    } as any
    await expect(exigirClienteVivo(d, 'v1', 'c1')).resolves.toBeUndefined()
    const [partes, ...valores] = d.$queryRaw.mock.calls[1]
    expect(partes.join('?')).toMatch(/"venueId" = \?.*FOR SHARE/s)
    expect(valores).toEqual(['c2', 'v1'])
  })

  it('hz:95925cb6:D13 · juntada con una que después se eliminó: 409 «Este cliente fue eliminado.»', async () => {
    const d = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ active: false, juntadaConId: 'c2' }])
        .mockResolvedValueOnce([{ active: false }]),
    } as any
    await expect(exigirClienteVivo(d, 'v1', 'c1')).rejects.toMatchObject({ statusCode: 409, message: 'Este cliente fue eliminado.' })
  })

  it('una ficha de otro negocio o que no existe: 400', async () => {
    await expect(exigirClienteVivo(db(null), 'v1', 'c1')).rejects.toMatchObject({ statusCode: 400 })
  })
})
