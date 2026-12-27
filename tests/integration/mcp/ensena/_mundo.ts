/** El negocio, la dueña y el asistente conectado que comparten los casos de `ensena`. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import prisma from '@/utils/prismaClient'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, type MundoComisiones } from '../../commission/_mundoComisiones'

export interface Mundo {
  m: MundoComisiones
  c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
}

/** Deja todo listo antes de los casos del archivo y lo borra al final. Los datos se leen adentro de cada caso. */
export function mundoDelAsistente(
  nombre: string,
  registrar: (s: McpServer, scope: McpScope) => void,
  extra: Partial<McpScope> = {},
): Mundo {
  const mundo = {} as Mundo
  beforeAll(async () => {
    asegurarBaseDePrueba()
    const m = (mundo.m = await crearMundoComisiones(`ensena-${nombre}`))
    // Sin candados de plan: aquí se prueba lo que se enseña, no quién puede.
    await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
    await prisma.staffOrganization.create({ data: { staffId: m.owner, organizationId: m.orgId, role: 'OWNER', isPrimary: true } })
    const scope = { ...(await resolveScope(m.owner, m.orgId)), ...extra, scopes: ['mcp:read', 'mcp:write'] } as McpScope
    mundo.c = await conectarPorElCatalogo(s => registrar(s, scope), scope)
  })
  afterAll(async () => {
    await mundo.c?.close()
    if (!mundo.m) return
    await prisma.staffOrganization.deleteMany({ where: { organizationId: mundo.m.orgId } })
    await borrarMundoComisiones(mundo.m)
  })
  return mundo
}
