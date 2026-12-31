/** El negocio, la dueña y el asistente conectado que comparten los casos de `ensena`. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import { env } from '@/config/env'
import prisma from '@/utils/prismaClient'
import { DIRECTORY_TIERS, DIRECTORY_TOOLS, directoryToolsForTier } from '@/mcp/directory/catalog'
import { type McpScope, resolveScope } from '@/mcp/scope'
import type { Cambio, Fila } from '../../../__helpers__/loQueCambio'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { esperarAQueAlguienEspereA, pidDe } from '../../giftCards/sembrarTarjetasDeRegalo'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, type MundoComisiones } from '../../commission/_mundoComisiones'

export interface Mundo {
  m: MundoComisiones
  c: Awaited<ReturnType<typeof conectarPorElCatalogo>> & { certificado?: Awaited<ReturnType<typeof conectarPorElCatalogo>> }
}

/** La liga de una tarjeta sólo sale si el servidor tiene una dirección que se abra desde afuera, y el CI no la trae. Contesta cómo dejarla igual. */
export const conDireccion = () => {
  const BASE_URL = env.BASE_URL
  Object.assign(env, { BASE_URL: 'https://ejemplo.test' })
  return () => void Object.assign(env, { BASE_URL })
}

/** Columnas de una fila de la que ya se habló que no se enseñan, y por qué. */
export const porDentro = (tabla: string, columnas: string[], porque: string) =>
  Object.fromEntries(columnas.map(c => [`${tabla}.${c}`, porque]))

/** La fila que quedó guardada de esa tabla, y una hora suya como la contesta el asistente: para repetir lo que nace al guardarse. */
export const laFila = (guardado: Cambio[], tabla: string): Fila => {
  // La nueva si la hay: una devolución también mueve el pago que devuelve, y la base no promete en qué orden las regresa.
  const deAhi = guardado.filter(x => x.tabla === tabla)
  const nuevas = deAhi.filter(x => !x.antes)
  const [una, otra] = nuevas.length ? nuevas : deAhi
  if (!una || otra) throw new Error(`${tabla}: ${una ? 'cambiaron varias filas' : 'no cambió ninguna'}; elígela por lo que trae`)
  return una.fila
}
export const enZ = (hora: unknown) => new Date(`${hora}Z`).toISOString()
/**
 * La fila guardada, completa, como la contesta quien devuelve la ficha entera: horas en Z y el dinero como texto. VERSIÓN DE REGRESO: sin las
 * columnas que agregó la versión nueva: la fila se lee cruda de Postgres y este código no las conoce.
 */
export const laFichaDe = (guardado: Cambio[], tabla: string): Fila =>
  Object.fromEntries(
    Object.entries(laFila(guardado, tabla)).flatMap(([k, v]) =>
      k === 'updatedAt' || !(k in Prisma[`${tabla}ScalarFieldEnum` as 'ReservationScalarFieldEnum'])
        ? []
        : [[k, typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? enZ(v) : /amount$/i.test(k) && v != null ? String(v) : v]],
    ),
  )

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
    // El catálogo certificado con todas sus tandas: la que también sale ahí tiene que enseñar lo mismo.
    directoryToolsForTier(DIRECTORY_TIERS.length).forEach(t => DIRECTORY_TOOLS.add(t))
    const certificado = await conectarPorElCatalogo(s => registrar(s, scope), scope, 'directory')
    mundo.c = { ...(await conectarPorElCatalogo(s => registrar(s, scope), scope)), certificado }
  })
  afterAll(async () => {
    await mundo.c?.certificado?.close()
    await mundo.c?.close()
    if (!mundo.m) return
    await prisma.staffOrganization.deleteMany({ where: { organizationId: mundo.m.orgId } })
    await borrarMundoComisiones(mundo.m)
  })
  return mundo
}

/**
 * El «sí» llega cuando otra persona tiene tomado lo mismo (`entretanto` lo toma y lo cambia): la herramienta todavía lee lo de antes, y es el
 * servicio, al llegar su turno, quien tiene que notarlo.
 */
export async function confirmarMientras(
  c: Mundo['c'],
  herramienta: string,
  vista: { confirmationArguments: object; confirmationToken: string },
  entretanto: (tx: Prisma.TransactionClient) => Promise<unknown>,
) {
  let contesta: Promise<any> | undefined
  await prisma.$transaction(
    async tx => {
      await entretanto(tx)
      const pid = await pidDe(tx)
      contesta = c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
      await esperarAQueAlguienEspereA(pid)
    },
    { timeout: 15_000 },
  )
  return contesta
}
