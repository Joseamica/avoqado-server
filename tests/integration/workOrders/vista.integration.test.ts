import { Prisma } from '@prisma/client'
import type { FichaVista } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'

const mockFirmar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  ...jest.requireActual('@/services/privateStorage.service'),
  signPrivatePreviewUrl: (...args: unknown[]) => mockFirmar(...args),
  deletePrivateFile: async () => undefined,
}))

import express from 'express'
import request from 'supertest'
import logger from '@/config/logger'
import rutasDelPanel from '@/routes/dashboard/workOrders.routes'
import { eliminarCliente } from '@/services/customers/eliminarCliente'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { cancelar, mandar as mandarla } from '@/services/workOrders/cotizacion.service'
import { borrarFoto, ligasDeFotos } from '@/services/workOrders/fotos.service'
import { fichaDe, urlDelEncargo } from '@/services/workOrders/vista'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-1: lo que enseña la ficha. */
describe('Encargos: la ficha', () => {
  const { sucursal, persona, cliente, foto, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let actor = { staffId: '', verCostos: true, verLiga: true }

  const crear = async (cambios = {}) => crearEncargo(venueId, alta(await cliente(venueId), { draft: borrador(cambios) }), actor)
  const abrir = (id: string) => fichaDe(venueId, id, { verCostos: true, verLiga: true })
  const guardar = async (id: string, cambios = {}) =>
    guardarBorrador(venueId, id, { expectedVersion: (await abrir(id)).version, draft: borrador(cambios) }, actor)

  beforeAll(async () => {
    venueId = await sucursal()
    actor = { staffId: await persona(venueId), verCostos: true, verLiga: true }
  })
  beforeEach(() => mockFirmar.mockReset().mockImplementation(async (path: string) => `https://firma.example/${path}`))
  afterAll(limpiar)

  it('trae al cliente y al vendedor, y ninguna llave de más', async () => {
    const ficha = await crear()
    expect(ficha).toEqual<FichaVista>({
      id: expect.any(String),
      folio: 'E-0001',
      status: 'QUOTED',
      version: 1,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      customer: { id: expect.any(String), name: 'Cliente Prueba', phone: null },
      seller: { id: actor.staffId, name: 'Persona Prueba' },
      ivaTratamiento: 'IVA_16',
      promisedOn: null,
      promisedTime: null,
      link: null,
      agreed: null,
      pending: null,
      draft: {
        number: 1,
        state: 'DRAFT',
        expired: false,
        ivaTratamiento: 'IVA_16',
        total: 100,
        depositAmount: 0,
        validUntil: '2099-12-31',
        promisedOn: null,
        promisedTime: null,
        terms: null,
        sentAt: null,
        acceptedAt: null,
        acceptedVia: null,
        acceptedByName: null,
        pieces: [
          {
            itemId: expect.any(String),
            title: 'Pieza',
            fields: [],
            photoIds: [],
            lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: 100, satProductKey: null, satUnitKey: null, amount: 100 }],
            total: 100,
          },
        ],
      },
      items: [],
      photos: [],
      cancelledAt: null,
      cancelReason: null,
      costsVisible: true,
      actions: ['CANCEL'],
    })
    // `toEqual` perdona un `undefined`: así se ve que de verdad no va.
    expect(ficha.draft!.pieces[0]).not.toHaveProperty('costs')
    for (const sinAprobar of ['receivedBefore', 'money']) expect(ficha).not.toHaveProperty(sinAprobar)
  })

  it('dice si quien la abre ve los costos, tenga o no el encargo', async () => {
    const sinCostos = (await crear()).id
    const costs = { markupPercent: 50, lines: [{ concept: 'Material', quantity: 1, unit: 'g', unitCost: 10, extraPercent: 0 }] }
    const conCostos = (await crear({ pieces: [pieza({ costs })] })).id
    for (const [id, verCostos] of [sinCostos, conCostos].flatMap(id => [true, false].map(v => [id, v] as const)))
      expect((await fichaDe(venueId, id, { verCostos, verLiga: true })).costsVisible).toBe(verCostos)
  })

  describe('el teléfono del cliente es el de hoy', () => {
    const conTelefono = async () => {
      const customerId = await cliente(venueId, { phone: '+525500000001' })
      return { customerId, id: (await crearEncargo(venueId, alta(customerId), actor)).id }
    }
    const hoy = async (customerId: string, data: { phone: string | null; firstName?: string }) =>
      prisma.customer.update({ where: { id: customerId }, data })

    it('si lo corrigen en Clientes, sale el corregido; el nombre se queda como estaba', async () => {
      const { customerId, id } = await conTelefono()
      await hoy(customerId, { phone: '+525500000002', firstName: 'Otra' })
      expect((await abrir(id)).customer).toEqual({ id: customerId, name: 'Cliente Prueba', phone: '+525500000002' })
    })

    it('si hoy no tiene, sale sin teléfono y no el de antes', async () => {
      const { customerId, id } = await conTelefono()
      await hoy(customerId, { phone: null })
      expect((await abrir(id)).customer.phone).toBeNull()
    })

    it('si el cliente se eliminó, sale el que tenía', async () => {
      const { customerId, id } = await conTelefono()
      await cancelar(venueId, id, { expectedVersion: 1, reason: 'Ya no' }, actor)
      await eliminarCliente(venueId, customerId, actor.staffId)
      expect((await abrir(id)).customer).toEqual({ id: customerId, name: 'Cliente Prueba', phone: '+525500000001' })
    })
  })

  it('la liga sólo le sale a quien administra encargos: con un puesto que sólo los ve, `link` es null', async () => {
    const suya = await sucursal()
    const empleado = await persona(suya)
    const { id } = await crearEncargo(suya, alta(await cliente(suya)), actor)
    await mandar(id)
    const { publicToken } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const panel = express()
    panel.use((req, _res, next) => {
      Object.assign(req, { authContext: { userId: empleado, venueId: suya, orgId: 'o', role: 'MANAGER' } })
      next()
    })
    panel.use('/venues/:venueId/work-orders', rutasDelPanel)
    const conPermisos = async (exactPermissions: string[]) => {
      await prisma.venueRolePermission.upsert({
        where: { venueId_role: { venueId: suya, role: 'MANAGER' } },
        create: { venueId: suya, role: 'MANAGER', exactPermissions, modifiedBy: empleado },
        update: { exactPermissions },
      })
      return request(panel).get(`/venues/${suya}/work-orders/${id}`)
    }
    const antes = process.env.WORK_ORDERS_AVAILABLE
    process.env.WORK_ORDERS_AVAILABLE = 'true'
    try {
      const soloVer = await conPermisos(['work-orders:read'])
      expect([soloVer.status, soloVer.body.link, soloVer.body.pending.number]).toEqual([200, null, 1])
      expect(soloVer.text).not.toContain(publicToken)
      expect((await conPermisos(['work-orders:read', 'work-orders:view-costs'])).body).toMatchObject({ link: null, costsVisible: true })
      const administra = await conPermisos(['work-orders:read', 'work-orders:manage'])
      expect(administra.body).toMatchObject({ link: expect.stringContaining(publicToken), costsVisible: false })
    } finally {
      if (antes === undefined) delete process.env.WORK_ORDERS_AVAILABLE
      else process.env.WORK_ORDERS_AVAILABLE = antes
    }
  })

  it('la liga existe desde que se manda la primera, y usa la dirección configurada', async () => {
    const { id } = await crear()
    await mandar(id)
    const { publicToken } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const antes = process.env.WORK_ORDER_PAGE_BASE_URL
    try {
      delete process.env.WORK_ORDER_PAGE_BASE_URL
      expect((await abrir(id)).link).toBe(`https://pay.avoqado.io/encargo/${publicToken}`)
      process.env.WORK_ORDER_PAGE_BASE_URL = 'https://pagina.example/'
      expect(urlDelEncargo('llave')).toBe('https://pagina.example/encargo/llave')
    } finally {
      if (antes === undefined) delete process.env.WORK_ORDER_PAGE_BASE_URL
      else process.env.WORK_ORDER_PAGE_BASE_URL = antes
    }
  })

  it('acordada, mandada y borrador: cada una en su lugar y con su estado', async () => {
    const { id, draft } = await crear()
    const { itemId } = draft!.pieces[0]
    await mandar(id)
    expect(await abrir(id)).toMatchObject({ agreed: null, pending: { number: 1, state: 'SENT' }, draft: null })
    await aprobar(id)
    const aprobada = await abrir(id)
    expect(aprobada).toMatchObject({
      agreed: { number: 1, state: 'ACCEPTED', acceptedVia: 'STAFF', acceptedByName: null },
      pending: null,
      draft: null,
    })
    expect(aprobada.agreed!.sentAt).toMatch(/Z$/)
    expect(aprobada.agreed!.acceptedAt).toMatch(/Z$/)
    await guardar(id, { pieces: [pieza({ itemId })] })
    await mandar(id)
    await guardar(id, { pieces: [pieza({ itemId })] })
    expect(await abrir(id)).toMatchObject({
      agreed: { number: 1, state: 'ACCEPTED' },
      pending: { number: 2, state: 'SENT' },
      draft: { number: 3, state: 'DRAFT' },
    })
  })

  describe('si alguien guarda a media lectura, la ficha sale entera como estaba', () => {
    /** `escribir` corre completo entre la lectura de lo que va antes de `tabla` y la de `tabla`: la detiene un candado de verdad. */
    const aMediaLectura = async (tabla: string, id: string, escribir: () => Promise<unknown>) => {
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      let seguir!: () => void
      const puedeSeguir = new Promise<void>(r => (seguir = r))
      let avisar!: (pid: number) => void
      const tomada = new Promise<number>(r => (avisar = r))
      const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((
        cuerpo: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) =>
        real(
          async (tx: Prisma.TransactionClient) => {
            await tx.$executeRaw(Prisma.raw(`LOCK TABLE "${tabla}" IN ACCESS EXCLUSIVE MODE`))
            const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
            avisar(pid)
            await puedeSeguir
            return cuerpo(tx)
          },
          { timeout: 30_000 },
        )) as never)
      const escribiendo = escribir()
      let leyendo!: Promise<FichaVista>
      let detenida: unknown = null
      try {
        const pid = await aTiempo(tomada, 10_000, 'nadie tomó la tabla')
        leyendo = abrir(id)
        detenida = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: new RegExp(`SELECT.*"${tabla}"`, 's') })
      } finally {
        seguir()
        await Promise.allSettled([escribiendo, leyendo])
        espia.mockRestore()
      }
      expect(detenida).not.toBeNull()
      await escribiendo
      return leyendo
    }

    it('mandan la cotización: sale el borrador que había, no un encargo sin ninguna', async () => {
      const { id } = await crear()
      const antes = await abrir(id)
      expect(await aMediaLectura('WorkOrderQuote', id, () => mandarla(venueId, id, antes.version, actor))).toEqual(antes)
      expect(await abrir(id)).toMatchObject({ version: antes.version + 1, draft: null, pending: { number: 1 } })
    })

    it('borran una foto elegida: sale elegida y en la lista', async () => {
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      const elegida = await foto(itemId)
      await guardar(id, { pieces: [pieza({ itemId, photoIds: [elegida] })] })
      const antes = await abrir(id)
      expect(antes).toMatchObject({ draft: { pieces: [{ photoIds: [elegida] }] }, photos: [{ id: elegida }] })
      const borrar = () => borrarFoto(venueId, id, elegida, antes.version, actor)
      expect(await aMediaLectura('WorkOrderFile', id, borrar)).toEqual(antes)
      expect(await abrir(id)).toMatchObject({ draft: { pieces: [{ photoIds: [] }] }, photos: [] })
    })
  })

  it('las piezas de la ficha son las vivas de lo acordado, con su etapa y si están listas', async () => {
    const { id, draft } = await crear({ pieces: ['Uno', 'Dos', 'Tres'].map(title => pieza({ title })) })
    const [uno, dos, tres] = draft!.pieces.map(p => p.itemId)
    await mandar(id)
    expect((await abrir(id)).items).toEqual([])
    await aprobar(id)
    const { id: primera } = await prisma.workOrderStage.findFirstOrThrow({ where: { venueId } })
    const { id: ultima } = await prisma.workOrderStage.create({ data: { venueId, name: 'Acabado', position: 1 } })
    await prisma.workOrderItem.update({ where: { id: dos }, data: { stageId: ultima, readyAt: new Date() } })
    await prisma.workOrderItem.update({ where: { id: tres }, data: { removedAt: new Date() } })
    await guardar(id, { pieces: [pieza({ title: 'Nueva' })] })
    expect((await abrir(id)).items).toEqual([
      { id: uno, title: 'Uno', stageId: primera, ready: false },
      { id: dos, title: 'Dos', stageId: ultima, ready: true },
    ])
  })

  it('vence a la medianoche de SU sucursal, y lo aprobado ya no vence', async () => {
    // Entre estas dos zonas hay 25 horas: el día de una siempre ya terminó en la otra.
    const [atrasada, adelantada] = [await sucursal('Pacific/Pago_Pago'), await sucursal('Pacific/Kiritimati')]
    const validUntil = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Pago_Pago' }).format(new Date())
    const vencida = async (v: string) => {
      const { id, draft } = await crearEncargo(v, alta(await cliente(v), { draft: borrador({ validUntil }) }), actor)
      const valeHasta = (dia: string) =>
        prisma.workOrderQuote.updateMany({ where: { workOrderId: id }, data: { validUntil: new Date(dia) } })
      // Sólo se manda vigente; los días pasan después.
      await valeHasta('2099-12-31')
      await mandar(id)
      await valeHasta(validUntil)
      const mandada = await fichaDe(v, id, { verCostos: true, verLiga: true })
      await aprobar(id)
      const aprobada = await fichaDe(v, id, { verCostos: true, verLiga: true })
      return [draft!.expired, mandada.pending!.expired, aprobada.agreed!.expired]
    }
    expect(await vencida(atrasada)).toEqual([false, false, false])
    expect(await vencida(adelantada)).toEqual([true, true, false])
  })

  it('fotos: salen las de las piezas a la vista, firmadas, y con candado las que ya van en una versión mandada', async () => {
    const { id, draft } = await crear()
    const { itemId } = draft!.pieces[0]
    const [mandada, privada] = [await foto(itemId), await foto(itemId)]
    await foto((await crear()).draft!.pieces[0].itemId)
    await guardar(id, { pieces: [pieza({ itemId, photoIds: [mandada] })] })
    expect((await abrir(id)).photos.map(f => [f.id, f.locked])).toEqual([
      [mandada, false],
      [privada, false],
    ])
    await mandar(id)
    // Ya reemplazada en el borrador, sigue en la que se mandó.
    await guardar(id, { pieces: [pieza({ itemId, photoIds: [privada] })] })
    // Con la llave de su subida: así el panel reconoce la que se guardó sin que él se enterara.
    const llaves = new Map((await prisma.workOrderFile.findMany({ where: { itemId }, take: 2 })).map(f => [f.id, f.clientKey]))
    const previewUrl = expect.stringMatching(/^https:\/\/firma\.example\/private\//)
    expect((await abrir(id)).photos).toEqual([
      { id: mandada, itemId, clientKey: llaves.get(mandada), locked: true, previewUrl },
      { id: privada, itemId, clientKey: llaves.get(privada), locked: false, previewUrl },
    ])
    expect(mockFirmar).toHaveBeenCalledWith(expect.stringMatching(/^private\//), 'image/png')
  })

  it('las fotos se firman ya con la lectura cerrada: firmar no detiene una conexión de la base', async () => {
    const { id, draft } = await crear()
    await foto(draft!.pieces[0].itemId)
    let abiertas: number | undefined
    mockFirmar.mockImplementation(async (path: string) => {
      const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`
      abiertas = n
      return path
    })
    await abrir(id)
    expect(abiertas).toBe(0)
  })

  it('si una foto no se puede firmar, la ficha abre igual, esa sale sin liga y queda en el log', async () => {
    const { id, draft } = await crear()
    const { itemId } = draft!.pieces[0]
    const [bien, mal] = [await foto(itemId), await foto(itemId)]
    const { path } = await prisma.workOrderFile.findUniqueOrThrow({ where: { id: mal } })
    mockFirmar.mockImplementation(async (p: string) => {
      if (p === path) throw new Error('sin almacén')
      return 'https://firma.example/ok'
    })
    const aviso = jest.spyOn(logger, 'error').mockImplementation(() => logger)
    try {
      expect((await abrir(id)).photos.map(f => [f.id, f.previewUrl])).toEqual([
        [bien, 'https://firma.example/ok'],
        [mal, ''],
      ])
      expect(aviso).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ fotoId: mal, error: 'sin almacén' }))
      expect(await ligasDeFotos([{ id: mal, path, mimeType: 'image/png' }])).toEqual(new Map())
    } finally {
      aviso.mockRestore()
    }
  })

  it('las fotos se firman de 10 en 10, y entre grupos el servidor atiende lo demás', async () => {
    const fotos = Array.from({ length: 25 }, (_, i) => ({ id: `f${i}`, path: `private/${i}`, mimeType: 'image/png' }))
    const grupos = [0]
    mockFirmar.mockImplementation(async (path: string) => {
      grupos[grupos.length - 1]++
      if (path === 'private/12') throw new Error('sin almacén')
      return path
    })
    let firmando = true
    const otraPeticion = () => {
      if (!firmando) return
      grupos.push(0)
      setImmediate(otraPeticion)
    }
    setImmediate(otraPeticion)
    const ligas = await ligasDeFotos(fotos)
    firmando = false
    expect(grupos.filter(Boolean)).toEqual([10, 10, 5])
    expect([...ligas]).toEqual(fotos.filter(f => f.id !== 'f12').map(f => [f.id, f.path]))
    expect(await ligasDeFotos([])).toEqual(new Map())
  })
})
