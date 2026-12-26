import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE } from '@/lib/permissions'

describe('staffpay:close (spec §9.2)', () => {
  it('existe en el catálogo del recurso staffpay', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.staffpay).toEqual(['staffpay:read', 'staffpay:manage', 'staffpay:close'])
  })
  it('sólo OWNER lo trae por default; ADMIN no', () => {
    expect(DEFAULT_PERMISSIONS.OWNER).toContain('staffpay:close')
    expect(DEFAULT_PERMISSIONS.ADMIN).not.toContain('staffpay:close')
  })
})
