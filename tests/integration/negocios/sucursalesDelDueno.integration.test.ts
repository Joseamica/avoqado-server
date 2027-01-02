/**
 * Qué sucursales son del dueño y a dónde entra (REAL PostgreSQL). Es una frontera de permisos: un error aquí le enseña a una persona las
 * ventas de otro dueño, así que cada caso compara la lista COMPLETA, no sólo que falte o sobre una.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern sucursalesDelDueno --ci
 */
import type { OrgRole, Prisma, StaffRole } from '@prisma/client'
import { panelDeLaSesion, sucursalesDelDueno, sucursalesDeLaOrganizacion } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'

const suffix = `dueno-${Date.now()}`
const SIN_MARCA_BLANCA = new Set<string>()
const orgs: string[] = []
let seq = 0

const unico = (n: string) => `${n}-${++seq}-${suffix}`

async function negocio(): Promise<string> {
  const nombre = unico('org')
  const { id } = await prisma.organization.create({
    data: { name: nombre, email: `${nombre}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgs.push(id)
  return id
}

type DatosDeSucursal = Omit<Partial<Prisma.VenueUncheckedCreateInput>, 'organizationId'> & { vendio?: boolean }
async function sucursal(organizationId: string, { vendio, ...datos }: DatosDeSucursal = {}): Promise<string> {
  const nombre = unico('v')
  const { id } = await prisma.venue.create({
    data: { name: nombre, slug: nombre, status: 'ACTIVE', ...datos, organizationId },
    select: { id: true },
  })
  if (vendio) {
    const { id: orderId } = await prisma.order.create({
      data: { venueId: id, orderNumber: unico('o'), subtotal: 100, taxAmount: 0, total: 100, status: 'COMPLETED', paymentStatus: 'PAID' },
      select: { id: true },
    })
    await prisma.payment.create({
      data: { venueId: id, orderId, amount: 100, method: 'CASH', status: 'COMPLETED', feePercentage: 0, feeAmount: 0, netAmount: 100 },
    })
  }
  return id
}

interface Persona {
  organizaciones?: [string, OrgRole, { isActive?: boolean; leftAt?: Date }?][]
  fichas?: [string, StaffRole, boolean?][]
  active?: boolean
}
async function persona({ organizaciones = [], fichas = [], active = true }: Persona): Promise<string> {
  const { id } = await prisma.staff.create({
    data: {
      email: `${unico('p')}@example.test`,
      firstName: 'Persona',
      lastName: 'Prueba',
      active,
      organizations: { create: organizaciones.map(([organizationId, role, extra]) => ({ organizationId, role, ...extra })) },
      venues: { create: fichas.map(([venueId, role, activa = true]) => ({ venueId, role, active: activa })) },
    },
    select: { id: true },
  })
  return id
}

const suyas = async (staffId: string) => (await sucursalesDelDueno(staffId)).map(s => s.id).sort()
const entrada = async (staffId: string, marcaBlanca = SIN_MARCA_BLANCA) => (await panelDeLaSesion(staffId, marcaBlanca)).entry

afterAll(async () => {
  if (!orgs.length) return
  const deEstas = { venue: { organizationId: { in: orgs } } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { email: { endsWith: `${suffix}@example.test` } } })
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('sucursalesDelDueno', () => {
  let a: string, b: string
  let a1: string, a2: string, b1: string
  beforeAll(async () => {
    a = await negocio()
    b = await negocio()
    a1 = await sucursal(a)
    a2 = await sucursal(a)
    b1 = await sucursal(b)
    await sucursal(b) // la otra de B: aquí nadie es su dueña
  })

  it('dueña de A y mesera en B: sólo las de A', async () => {
    const id = await persona({
      organizaciones: [
        [a, 'OWNER'],
        [b, 'MEMBER'],
      ],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'WAITER'],
      ],
    })
    expect(await suyas(id)).toEqual([a1, a2].sort())
  })

  it('dueña de A con ficha OWNER en una sucursal de B: las de A y sólo esa de B', async () => {
    const id = await persona({
      organizaciones: [
        [a, 'OWNER'],
        [b, 'MEMBER'],
      ],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'OWNER'],
      ],
    })
    expect(await suyas(id)).toEqual([a1, a2, b1].sort())
  })

  it('dueña sólo por ficha: sólo esa sucursal, sea o no miembro del negocio (hz:0817eb11:D2)', async () => {
    const con = await persona({ organizaciones: [[b, 'MEMBER']], fichas: [[b1, 'OWNER']] })
    const sinFila = await persona({ fichas: [[b1, 'OWNER']] })
    const apagada = await persona({ organizaciones: [[b, 'MEMBER', { isActive: false }]], fichas: [[b1, 'OWNER']] })
    const seFue = await persona({ organizaciones: [[b, 'MEMBER', { leftAt: new Date() }]], fichas: [[b1, 'OWNER']] })
    for (const id of [con, sinFila, apagada, seFue]) expect(await suyas(id)).toEqual([b1])
  })

  it('un negocio que dejó no se abre, aunque su fila siga diciendo OWNER', async () => {
    const id = await persona({
      organizaciones: [
        [a, 'OWNER'],
        [b, 'OWNER', { isActive: false, leftAt: new Date() }],
      ],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'OWNER', false],
      ],
    })
    expect(await suyas(id)).toEqual([a1, a2].sort())
  })

  it('un almacén (CEDIS) no sale; una suspendida y una cerrada sí', async () => {
    const org = await negocio()
    const tienda = await sucursal(org)
    const suspendida = await sucursal(org, { status: 'SUSPENDED', active: false })
    const porAvoqado = await sucursal(org, { status: 'ADMIN_SUSPENDED', active: false })
    const cerrada = await sucursal(org, { status: 'CLOSED', active: false })
    const almacen = await sucursal(org, { operationalRole: 'CEDIS', salesEnabled: false })
    await sucursal(org, { active: false }) // apagada sin estar suspendida ni cerrada: el login tampoco la enseña
    const id = await persona({
      organizaciones: [[org, 'OWNER']],
      fichas: [
        [tienda, 'OWNER'],
        [almacen, 'OWNER'],
      ],
    })
    const esperadas = [tienda, suspendida, porAvoqado, cerrada].sort()
    expect(await suyas(id)).toEqual(esperadas)
    expect((await sucursalesDeLaOrganizacion(org)).map(s => s.id).sort()).toEqual(esperadas)
  })

  it('dueña del negocio: todas las suyas, tenga la ficha que tenga (hz:0817eb11:D2); dada de baja, ninguna', async () => {
    const dadaDeBaja = await persona({ organizaciones: [[a, 'OWNER']], fichas: [[a1, 'OWNER']], active: false })
    const conFichaAdmin = await persona({ organizaciones: [[a, 'OWNER']], fichas: [[a1, 'ADMIN']] })
    const fichaApagada = await persona({ organizaciones: [[a, 'OWNER']], fichas: [[a1, 'OWNER', false]] })
    for (const id of [conFichaAdmin, fichaApagada]) expect(await suyas(id)).toEqual([a1, a2].sort())
    for (const id of [dadaDeBaja, 'no-existe']) expect(await suyas(id)).toEqual([])
  })

  it('un SUPERADMIN no entra por aquí, aunque además tenga una ficha OWNER: su sesión no es de dueño', async () => {
    const id = await persona({
      organizaciones: [[a, 'OWNER']],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'SUPERADMIN'],
      ],
    })
    expect(await suyas(id)).toEqual([])
  })

  it('por nombre, y cada una trae su negocio, su moneda y su zona; una zona mal escrita sale como CDMX', async () => {
    const org = await negocio()
    const legado = await sucursal(org, { name: 'Norte', timezone: 'GMT-6' })
    const cancun = await sucursal(org, { name: 'Centro', timezone: 'America/Cancun', currency: 'USD' })
    const id = await persona({ organizaciones: [[org, 'OWNER']], fichas: [[cancun, 'OWNER']] })
    const { name: organizationName } = await prisma.organization.findUniqueOrThrow({ where: { id: org } })
    const filas = await sucursalesDelDueno(id)
    expect(filas).toEqual([
      expect.objectContaining({
        id: cancun,
        organizationId: org,
        organizationName,
        timezone: 'America/Cancun',
        currency: 'USD',
        status: 'ACTIVE',
      }),
      expect.objectContaining({ id: legado, organizationId: org, organizationName, timezone: 'America/Mexico_City', currency: 'MXN' }),
    ])
    expect(Object.keys(filas[0]).sort()).toEqual(
      ['currency', 'id', 'name', 'organizationId', 'organizationName', 'slug', 'status', 'timezone'].sort(),
    )
  })
})

describe('panelDeLaSesion.entry', () => {
  /** Una dueña de un negocio por cada lista de sucursales. */
  async function duenaDe(...negocios: DatosDeSucursal[][]) {
    const ids: string[] = []
    const fichas: Persona['fichas'] = []
    for (const lista of negocios) {
      const org = await negocio()
      ids.push(org)
      for (const [i, datos] of lista.entries()) {
        const v = await sucursal(org, datos)
        if (i === 0) fichas.push([v, 'OWNER'])
      }
    }
    return { orgs: ids, id: await persona({ organizaciones: ids.map(o => [o, 'OWNER']), fichas }) }
  }

  it('2 que ya vendieron en dos negocios: ALL', async () => {
    const { id, orgs: suyos } = await duenaDe([{ vendio: true }], [{ vendio: true }])
    const panel = await panelDeLaSesion(id, SIN_MARCA_BLANCA)
    expect(panel.entry).toEqual({ kind: 'ALL' })
    expect(panel.organizations.map(o => o.id).sort()).toEqual([...suyos].sort())
    expect(panel.organizations.every(o => o.name.startsWith('org-'))).toBe(true)
  })

  it('2 que ya vendieron en uno, aunque el otro negocio no venda: ORGANIZATION', async () => {
    const { id, orgs: suyos } = await duenaDe([{ vendio: true }, { vendio: true }], [{}])
    const panel = await panelDeLaSesion(id, SIN_MARCA_BLANCA)
    expect(panel.entry).toEqual({ kind: 'ORGANIZATION', organizationId: suyos[0] })
    expect(panel.organizations).toHaveLength(2)
  })

  it('dueña de dos sucursales de un negocio ajeno: ALL, porque la pantalla de ese negocio no es suya (hz:0817eb11:D2)', async () => {
    const org = await negocio()
    const suyasAhi = [await sucursal(org, { vendio: true }), await sucursal(org, { vendio: true })]
    await sucursal(org, { vendio: true })
    const id = await persona({ organizaciones: [[org, 'MEMBER']], fichas: suyasAhi.map(v => [v, 'OWNER']) })
    expect(await entrada(id)).toEqual({ kind: 'ALL' })
    expect(await suyas(id)).toEqual(suyasAhi.sort())
  })

  it('una que vende y otra que nunca ha vendido: null', async () => {
    const { id } = await duenaDe([{ vendio: true }, {}])
    expect(await entrada(id)).toBeNull()
  })

  it('una en ONBOARDING que ya cobró cuenta como que vende', async () => {
    const { id, orgs: suyos } = await duenaDe([{ vendio: true }, { vendio: true, status: 'ONBOARDING' }])
    expect(await entrada(id)).toEqual({ kind: 'ORGANIZATION', organizationId: suyos[0] })
  })

  it('una TRIAL con cobros sembrados no cuenta', async () => {
    const { id } = await duenaDe([{ vendio: true }, { vendio: true, status: 'TRIAL' }])
    expect(await entrada(id)).toBeNull()
  })

  it('una sucursal cerrada no cuenta para la entrada, aunque haya vendido', async () => {
    const { id } = await duenaDe([{ vendio: true }, { vendio: true, status: 'CLOSED', active: false }])
    expect(await entrada(id)).toBeNull()
    expect(await suyas(id)).toHaveLength(2)
  })

  it('una suspendida que ya vendió sí cuenta para la entrada', async () => {
    const { id, orgs: suyos } = await duenaDe([{ vendio: true }, { vendio: true, status: 'SUSPENDED', active: false }])
    expect(await entrada(id)).toEqual({ kind: 'ORGANIZATION', organizationId: suyos[0] })
  })

  it('algún negocio con marca blanca: null', async () => {
    const { id, orgs: suyos } = await duenaDe([{ vendio: true }], [{ vendio: true }])
    const panel = await panelDeLaSesion(id, new Set([suyos[1]]))
    expect(panel.entry).toBeNull()
    expect(panel.organizations).toHaveLength(2)
    // La marca blanca de un negocio que no es suyo no le cambia la entrada.
    expect(await entrada(id, new Set(['otro-negocio']))).toEqual({ kind: 'ALL' })
  })

  it('quien no es dueño: sin entrada y sin negocios', async () => {
    const org = await negocio()
    const id = await persona({ organizaciones: [[org, 'MEMBER']], fichas: [[await sucursal(org, { vendio: true }), 'MANAGER']] })
    expect(await panelDeLaSesion(id, SIN_MARCA_BLANCA)).toEqual({ entry: null, organizations: [] })
  })
})
