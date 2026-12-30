/** Encargos y «Ver teléfono y correo del cliente» (hz:e255fb63:D1), por la app entera: quien no lo ve no lo recibe de ninguna pantalla. */
import request from 'supertest'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos } from '../../__helpers__/encargos'

describe('Encargos: el teléfono del cliente para quien no lo ve', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const VARIABLES = { WORK_ORDERS_AVAILABLE: 'true', CONTACTO_SE_PUEDE_OCULTAR: '1' }
  const antes = Object.fromEntries(Object.keys(VARIABLES).map(v => [v, process.env[v]]))
  const TELEFONO = '+525512345678'
  let venueId = ''
  let customerId = ''
  let staffId = ''
  let token = ''

  beforeAll(async () => {
    Object.assign(process.env, VARIABLES)
    venueId = await sucursal()
    const { organizationId } = await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })
    staffId = await persona(venueId)
    await prisma.staffOrganization.create({ data: { staffId, organizationId, role: 'MEMBER', isPrimary: true, isActive: true } })
    token = generateAccessToken(staffId, organizationId, venueId, 'MANAGER')
    customerId = await cliente(venueId, { phone: TELEFONO, email: 'clienta@example.test' })
  })
  afterAll(async () => {
    for (const [variable, valor] of Object.entries(antes)) {
      if (valor === undefined) delete process.env[variable]
      else process.env[variable] = valor
    }
    await limpiar()
  })

  /** Todo lo que el panel pide de un encargo, desde que se crea, con la casilla o sin ella. */
  const recorrer = async (loVe: boolean) => {
    const exactPermissions = ['work-orders:read', 'work-orders:manage', ...(loVe ? [PERMISO_VER_CONTACTO] : [])]
    await prisma.venueRolePermission.upsert({
      where: { venueId_role: { venueId, role: 'MANAGER' } },
      create: { venueId, role: 'MANAGER', exactPermissions, modifiedBy: staffId },
      update: { exactPermissions },
    })
    const pedir = async (metodo: 'get' | 'post' | 'put', ruta: string, cuerpo?: object) => {
      const url = `/api/v1/dashboard/venues/${venueId}/work-orders${ruta}`
      const peticion = request(app)[metodo](url)
      const r = await peticion.set({ Authorization: `Bearer ${token}` }).send(cuerpo)
      expect([ruta, r.status]).toEqual([ruta, metodo === 'post' ? 201 : 200])
      return r
    }
    const crear = await pedir('post', '', alta(customerId))
    const { id, version } = crear.body
    const guardar = await pedir('put', `/${id}/draft`, { expectedVersion: version, draft: borrador() })
    const pantallas = {
      crear,
      guardar,
      ficha: await pedir('get', `/${id}`),
      historial: await pedir('get', `/${id}/history`),
      lista: await pedir('get', ''),
      tablero: await pedir('get', '/board'),
      columna: await pedir('get', '/board/quoted'),
    }
    for (const cual of ['lista', 'tablero', 'columna'] as const) expect(pantallas[cual].text).toContain('Cliente Prueba')
    expect(pantallas.historial.body.events).toHaveLength(2)
    const hallados = async (q: string) => (await pedir('get', `?q=${q}`)).body.items.some((e: { id: string }) => e.id === id)
    return {
      conTelefono: Object.entries(pantallas).flatMap(([cual, r]) => (r.text.includes('12345678') ? [cual] : [])),
      clientes: [crear, guardar, pantallas.ficha].map(r => r.body.customer),
      encuentra: { ultimos4: await hallados('5678'), completo: await hallados('5512345678'), pedazo: await hallados('345678') },
    }
  }

  it('🔴 ninguna pantalla de Encargos se lo manda, la ficha dice que lo hay, y no lo adivina buscando', async () => {
    const oculto = { id: customerId, name: 'Cliente Prueba', phone: null, contactoOculto: { telefono: true, correo: false } }
    expect(await recorrer(false)).toEqual({
      conTelefono: [],
      clientes: [oculto, oculto, oculto],
      encuentra: { ultimos4: true, completo: true, pedazo: false },
    })
  })

  it('con la casilla sale donde siempre: al crear, al guardar y en la ficha', async () => {
    const suyo = { id: customerId, name: 'Cliente Prueba', phone: TELEFONO }
    expect(await recorrer(true)).toEqual({
      conTelefono: ['crear', 'guardar', 'ficha'],
      clientes: [suyo, suyo, suyo],
      encuentra: { ultimos4: true, completo: true, pedazo: true },
    })
  })
})
