/**
 * hz:a3cf9914:D31 (Codex r10 #5): las guías de «Información del local» piden el permiso con que de verdad se guarda. Un GERENTE con
 * «Editar datos de la sucursal» no recibe «pide acceso» al preguntar por el logo o la dirección; el almacén sigue siendo de quien
 * administra la sucursal.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { supportWarnings } from '@/services/support/answer.service'
import type { HelpAccess } from '@/services/support/access.service'

const biblioteca = JSON.parse(readFileSync(join(__dirname, '../../../../src/assets/mcp-support-help/library-approved.json'), 'utf8'))
const candado = (id: string): string[] => {
  const guia = Object.values(biblioteca).find((v: any) => v && typeof v === 'object' && v[id])?.[id as never] as any
  return guia.requiredPermissions
}
const acceso = (permissions: string[]): HelpAccess => ({ permissions, features: {}, activations: {}, fingerprint: 'x', role: 'MANAGER' as any })
const aviso = (id: string, permisos: string[]) => supportWarnings({ requiredPermissions: candado(id), featureCode: null, activationKey: null } as any, acceso(permisos))

describe('guías de «Información del local» y la casilla «Editar datos de la sucursal» (D31)', () => {
  it.each(['configurar-imagenes-contacto', 'configurar-datos-local', 'editar-venue-local'])(
    '🔴 %s: el GERENTE con la casilla no recibe «pide acceso»; sin ella, sí',
    guia => {
      const id = `dashboard/configuracion/${guia}`
      expect(aviso(id, ['venues:edit-info'])).toBe('')
      expect(aviso(id, ['venues:read', 'venues:update'])).toContain('pide acceso')
    },
  )

  it('el almacén lo cambia quien administra la sucursal: la casilla sola no basta', () => {
    const id = 'dashboard/configuracion/sucursal-almacen'
    expect(aviso(id, ['venues:edit-info'])).toContain('pide acceso')
    expect(aviso(id, ['venues:manage'])).toBe('')
  })
})
