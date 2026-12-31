import { randomUUID } from 'crypto'

/** El almacén privado simulado: estas pruebas nunca llegan al de verdad. */
const mockBorrar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  ...jest.requireActual('@/services/privateStorage.service'),
  deletePrivateFile: (...args: unknown[]) => mockBorrar(...args),
  signPrivatePreviewUrl: async (path: string) => `https://almacen.test/${path}`,
}))

import { Prisma } from '@prisma/client'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { eliminarCliente } from '@/services/customers/eliminarCliente'
import { apagarVentasSoloSinEstrenar } from '@/services/venueSalesGuard'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import type { BorradorInput, CostosInput, CrearInput } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'

/**
 * Encargos, bloque 1a-1: crear, guardar y quitar el borrador. Los días se guardan sin moverse de fecha: correr también con
 * `TZ=UTC` y con `TZ=America/Tijuana`.
 */
describe('Encargos: crear y editar el borrador', () => {
  const { sucursal, ajustar, persona, cliente, foto, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let customerId = ''
  let staffId = ''

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const sinCostos = () => ({ staffId, verCostos: false, verLiga: true })
  const crear = (cambios: Partial<CrearInput> = {}, actor = dueno()) => crearEncargo(venueId, alta(customerId, cambios), actor)
  const guardar = async (id: string, cambios: Partial<BorradorInput>, actor = dueno()) => {
    const { version } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    return guardarBorrador(venueId, id, { expectedVersion: version, draft: borrador(cambios) }, actor)
  }
  const quitar = async (id: string) =>
    quitarCambio(venueId, id, (await prisma.workOrder.findUniqueOrThrow({ where: { id } })).version, dueno())
  const abrir = (id: string, verCostos = true) => fichaDe(venueId, id, { verCostos, verLiga: true })
  const cuantos = () => prisma.workOrder.count({ where: { venueId } })
  /** Todo lo guardado de un encargo, para comprobar que nada cambió. */
  const enLaBase = (id: string) =>
    prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: {
        items: { orderBy: { id: 'asc' } },
        quotes: { orderBy: { number: 'asc' }, include: { items: { orderBy: { position: 'asc' }, include: { lines: true } } } },
      },
    })

  const COSTOS: CostosInput = {
    markupPercent: 30,
    lines: [{ concept: 'Material', quantity: 1.2345, unit: 'g', unitCost: 1000.5, extraPercent: 10 }],
  }
  const OTROS_COSTOS: CostosInput = { markupPercent: 45.5, lines: [{ ...COSTOS.lines[0], concept: 'Otro material' }] }
  const QUITARLOS: CostosInput = { markupPercent: 30, lines: [] }

  beforeAll(async () => {
    staffId = await persona()
  })
  beforeEach(async () => {
    mockBorrar.mockReset().mockResolvedValue(undefined)
    venueId = await sucursal()
    customerId = await cliente(venueId, { phone: '5511112222' })
  })
  afterAll(limpiar)

  describe('crear', () => {
    it('la misma altaKey dos veces, también a la vez → un solo encargo y la misma ficha; con otra llave → otro folio', async () => {
      const altaKey = randomUUID()
      const juntas = await Promise.all(Array.from({ length: 6 }, () => crear({ altaKey })))
      const despues = await crear({ altaKey, draft: borrador({ pieces: [pieza({ title: 'Otra cosa' })] }) })
      for (const ficha of [...juntas, despues]) expect(ficha).toEqual(juntas[0])
      expect(juntas[0]).toMatchObject({ folio: 'E-0001', version: 1, draft: { number: 1, pieces: [{ title: 'Pieza' }] } })
      expect(await cuantos()).toBe(1)
      expect(await prisma.activityLog.count({ where: { venueId, action: 'WORK_ORDER_CREATED' } })).toBe(1)

      expect((await crear()).folio).toBe('E-0002')
    })

    it('la segunda que sólo se entera al guardar (P2002) también contesta la que ya nació', async () => {
      const altaKey = randomUUID()
      const [una, otra] = await cruzar(
        prisma,
        () => crear({ altaKey }),
        () => crear({ altaKey }),
        /pg_advisory_xact_lock/,
      )
      expect(otra).toEqual(una)
      expect(await cuantos()).toBe(1)
    })

    it('la misma llave en otra sucursal es otro encargo', async () => {
      const altaKey = randomUUID()
      const una = await crear({ altaKey })
      const otraSucursal = await sucursal()
      const otra = await crearEncargo(otraSucursal, alta(await cliente(otraSucursal), { altaKey }), dueno())
      expect(otra.id).not.toBe(una.id)
      expect(otra.folio).toBe('E-0001')
    })

    it('repetir contesta el encargo aunque mientras tanto apagaran Encargos', async () => {
      const altaKey = randomUUID()
      const ficha = await crear({ altaKey })
      await ajustar(venueId, { enabled: false })
      expect(await crear({ altaKey })).toEqual(ficha)

      // Y si lo apagaron justo entre buscarlo y crearlo.
      const noLoVio = jest.spyOn(prisma.workOrder, 'findUnique').mockResolvedValueOnce(null)
      try {
        expect(await crear({ altaKey })).toEqual(ficha)
      } finally {
        noLoVio.mockRestore()
      }
      expect(await cuantos()).toBe(1)
    })

    it('crea E-0001 y E-0002 aunque dos personas toquen «Guardar» a la vez', async () => {
      const fichas = await Promise.all(Array.from({ length: 8 }, () => crear()))
      expect(fichas.map(f => f.folio).sort()).toEqual(Array.from({ length: 8 }, (_, n) => `E-000${n + 1}`))
    })

    it('el total es la suma de los renglones redondeados y el anticipo no puede pasarlo', async () => {
      const pieces = [
        pieza({
          lines: [
            { concept: 'Trabajo', quantity: 1.5, unitPrice: 333.33 },
            { concept: 'Material', quantity: 1, unitPrice: 200 },
          ],
        }),
      ]
      await expect(crear({ draft: borrador({ pieces, depositAmount: 700.01 }) })).rejects.toMatchObject({
        statusCode: 400,
        message: 'El anticipo no puede pasar del total.',
      })
      expect(await cuantos()).toBe(0)

      const { draft } = await crear({ draft: borrador({ pieces, depositAmount: 700 }) })
      expect(draft).toMatchObject({ total: 700, depositAmount: 700 })
      expect(draft!.pieces[0]).toMatchObject({ total: 700, lines: [{ quantity: 1.5, unitPrice: 333.33, amount: 500 }, { amount: 200 }] })
    })

    it('$0 se puede cotizar', async () => {
      const { draft } = await crear({
        draft: borrador({ pieces: [pieza({ lines: [{ concept: 'Garantía', quantity: 1, unitPrice: 0 }] })] }),
      })
      expect(draft).toMatchObject({ total: 0, depositAmount: 0 })
    })

    it('cabe hasta $99,999,999.99; más, de un renglón o de la suma → 400', async () => {
      const con = (...lines: [number, number][]) => ({
        draft: borrador({ pieces: lines.map(([quantity, unitPrice]) => pieza({ lines: [{ concept: 'Trabajo', quantity, unitPrice }] })) }),
      })
      expect((await crear(con([1, 99_999_999.99]))).draft!.total).toBe(99_999_999.99)
      for (const pasado of [con([1.0001, 99_999_999.99]), con([1, 99_999_999.99], [1, 0.01]), con([99_999_999.9999, 99_999_999.99])])
        await expect(crear(pasado)).rejects.toMatchObject({ statusCode: 400, message: 'El total no puede pasar de $99,999,999.99.' })
      expect(await cuantos()).toBe(1)
    })

    it('con Encargos apagado no crea (409 WORK_ORDER_DISABLED) y sí deja editar uno que ya existe', async () => {
      const { id } = await crear()
      await ajustar(venueId, { enabled: false })
      await expect(crear()).rejects.toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_DISABLED',
        message: 'Prende Encargos en Configuración para crear uno.',
      })
      expect((await guardar(id, { terms: 'Se recoge aquí' })).draft!.terms).toBe('Se recoge aquí')
    })

    it('sin haber guardado nunca los ajustes → 409 WORK_ORDER_DISABLED', async () => {
      await prisma.workOrderSettings.deleteMany({ where: { venueId } })
      await expect(crear()).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_DISABLED' })
    })

    it('cliente de otra sucursal → 400; eliminado → 409 CUSTOMER_DELETED', async () => {
      const ajeno = await cliente(await sucursal())
      await expect(crear({ customerId: ajeno })).rejects.toMatchObject({ statusCode: 400 })
      await eliminarCliente(venueId, customerId, null)
      await expect(crear()).rejects.toMatchObject({ statusCode: 409, code: 'CUSTOMER_DELETED' })
      expect(await cuantos()).toBe(0)
    })

    it('una ficha que se juntó con otra copia el nombre y el teléfono de la que quedó', async () => {
      const queda = await cliente(venueId, { firstName: 'Ficha', lastName: 'Vigente', phone: '5533334444' })
      await prisma.customer.update({ where: { id: customerId }, data: { active: false, phone: null, juntadaConId: queda } })
      expect((await crear()).customer).toEqual({ id: queda, name: 'Ficha Vigente', phone: '5533334444' })
    })

    it('sucursal con las ventas apagadas → 403 VENUE_SALES_DISABLED', async () => {
      await prisma.venue.update({ where: { id: venueId }, data: { salesEnabled: false } })
      await expect(crear()).rejects.toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
      expect(await cuantos()).toBe(0)
    })

    it('apagar las ventas de la sucursal mientras nace un encargo espera y ya lo ve', async () => {
      const [encargo, apagar] = await cruzar(
        prisma,
        () => crear(),
        () =>
          apagarVentasSoloSinEstrenar(venueId, tx => tx.venue.update({ where: { id: venueId }, data: { salesEnabled: false } })).catch(
            e => e,
          ),
        /"Venue"/,
      )
      expect(encargo.folio).toBe('E-0001')
      expect(apagar).toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_SOLD' })
    })

    it('vendedor: el que se elige si trabaja aquí; si no se elige, quien lo crea, o nadie si no trabaja aquí', async () => {
      const vende = await persona(venueId)
      const crea = await persona(venueId)
      const deOtra = await persona(await sucursal())
      const seFue = await persona(venueId, false)
      const vendedor = async (cambios: Partial<CrearInput>, quien = staffId) =>
        (await crear(cambios, { staffId: quien, verCostos: true, verLiga: true })).seller

      expect(await vendedor({ sellerStaffId: vende })).toEqual({ id: vende, name: 'Persona Prueba' })
      expect((await vendedor({}, crea))?.id).toBe(crea)
      expect((await vendedor({ sellerStaffId: null }, crea))?.id).toBe(crea)
      expect(await vendedor({})).toBeNull()
      for (const sellerStaffId of [deOtra, seFue, 'no-existe'])
        await expect(crear({ sellerStaffId })).rejects.toMatchObject({
          statusCode: 400,
          message: 'Ese vendedor no trabaja en esta sucursal.',
        })
    })

    it('la cuenta maestra, que no es una persona del negocio, también puede crear y guardar', async () => {
      const maestra = { staffId: MASTER_ADMIN_PRINCIPAL_ID, verCostos: true, verLiga: true }
      const { id, seller } = await crear({}, maestra)
      expect(seller).toBeNull()
      expect((await guardar(id, { terms: 'Uno' }, maestra)).draft!.terms).toBe('Uno')
      expect(await prisma.workOrder.findUnique({ where: { id }, select: { createdByStaffId: true } })).toEqual({ createdByStaffId: null })
    })

    it('la tasa del encargo nace de la del borrador; la liga nace con su llave y no sale hasta mandar', async () => {
      const ficha = await crear({ draft: borrador({ ivaTratamiento: 'IVA_8' }) })
      expect(ficha).toMatchObject({ ivaTratamiento: 'IVA_8', status: 'QUOTED', link: null, promisedOn: null })
      const { publicToken } = await prisma.workOrder.findUniqueOrThrow({ where: { id: ficha.id } })
      expect(publicToken).toMatch(/^[\w-]{32}$/)
      expect(JSON.stringify(ficha)).not.toContain(publicToken)
    })

    it('los días se guardan tal cual, sin moverse por la zona horaria', async () => {
      const dias = { validUntil: '2027-01-01', promisedOn: '2028-02-29', promisedTime: '23:59' }
      const { id, draft } = await crear({ draft: borrador(dias) })
      expect(draft).toMatchObject(dias)
      expect(
        await prisma.$queryRaw`SELECT "validUntil"::text AS vence, "promisedOn"::text AS entrega FROM "WorkOrderQuote" WHERE "workOrderId" = ${id}`,
      ).toEqual([{ vence: '2027-01-01', entrega: '2028-02-29' }])
      const vencido = await guardar(id, { validUntil: '2020-01-01' })
      expect(vencido.draft).toMatchObject({ validUntil: '2020-01-01', expired: true })
    })
  })

  describe('crear contra eliminar al cliente', () => {
    const nuncaQuedaSuelto = async () => {
      const { active } = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
      expect(await prisma.workOrder.count({ where: { venueId, customerId } })).toBe(active ? 1 : 0)
    }
    const eliminar = () => eliminarCliente(venueId, customerId, null).catch(e => e)
    const crearlo = () => crear().catch(e => e)

    it('si el encargo entra primero, la baja espera y se frena', async () => {
      const [encargo, baja] = await cruzar(prisma, crearlo, eliminar, /"Customer"/)
      expect(encargo).toMatchObject({ folio: 'E-0001' })
      expect(baja).toMatchObject({ statusCode: 409, code: 'CUSTOMER_HAS_PENDING', details: { frenos: [{ tipo: 'ENCARGO' }] } })
      await nuncaQuedaSuelto()
    })

    it('si la baja entra primero, crear espera y contesta 409 CUSTOMER_DELETED', async () => {
      const [baja, encargo] = await cruzar(prisma, eliminar, crearlo, /"Customer"/)
      expect(baja).toMatchObject({ success: true })
      expect(encargo).toMatchObject({ statusCode: 409, code: 'CUSTOMER_DELETED' })
      await nuncaQuedaSuelto()
    })

    it('muchas veces a la vez: entra uno de los dos, nunca los dos', async () => {
      for (let ronda = 0; ronda < 25; ronda++) {
        customerId = await cliente(venueId)
        const [encargo, baja] = await Promise.all(ronda % 2 ? [crearlo(), eliminar()] : [eliminar(), crearlo()].reverse())
        expect([encargo.code ?? 'creado', baja.code ?? 'eliminado']).toEqual(
          encargo.code ? ['CUSTOMER_DELETED', 'eliminado'] : ['creado', 'CUSTOMER_HAS_PENDING'],
        )
        await nuncaQuedaSuelto()
      }
    })
  })

  describe('costos', () => {
    it('quien no ve costos guarda y los costos siguen: al abrir con permiso salen los mismos', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      const [{ itemId, costs }] = draft!.pieces
      expect(costs).toEqual(COSTOS)
      await guardar(id, { pieces: [pieza({ itemId, title: 'Corregida' })] }, sinCostos())
      expect((await abrir(id)).draft!.pieces).toMatchObject([{ itemId, title: 'Corregida', costs: COSTOS }])
    })

    it('quien los ve y guarda sin mandarlos tampoco los pierde: ni en el borrador ni en un cambio sobre lo aprobado', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      const { itemId } = draft!.pieces[0]
      const sinMandarlos = async (title: string) => (await guardar(id, { pieces: [pieza({ itemId, title })] })).draft!.pieces
      expect(await sinMandarlos('En el borrador')).toMatchObject([{ title: 'En el borrador', costs: COSTOS }])
      await mandar(id)
      await aprobar(id)
      expect(await sinMandarlos('En un cambio')).toMatchObject([{ title: 'En un cambio', costs: COSTOS }])
    })

    it('mandarlos sin renglones los quita, y así se quedan: no regresan los de la aprobada', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      const { itemId } = draft!.pieces[0]
      await mandar(id)
      await aprobar(id)
      for (const costs of [QUITARLOS, undefined]) {
        const ficha = await guardar(id, { pieces: [pieza({ itemId, costs })] })
        expect(ficha.draft!.pieces[0]).not.toHaveProperty('costs')
        expect(ficha.agreed!.pieces[0].costs).toEqual(COSTOS)
      }
      const guardadas = await prisma.workOrderQuoteItem.findMany({ where: { itemId, quote: { number: 2 } }, take: 2 })
      expect(guardadas).toMatchObject([{ markupPercent: null, costLines: null }])
    })

    it('una pieza nueva sin costos no trae el campo, vea o no vea costos quien la agrega', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      const { itemId } = draft!.pieces[0]
      for (const actor of [dueno(), sinCostos()]) {
        await guardar(id, { pieces: [pieza({ itemId }), pieza({ title: 'Nueva' })] }, actor)
        const [deAntes, nueva] = (await abrir(id)).draft!.pieces
        expect(deAntes.costs).toEqual(COSTOS)
        expect(nueva).not.toHaveProperty('costs')
      }
    })

    it('quien no ve costos no los recibe en ninguna versión de la ficha', async () => {
      const conCostos = { draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) }
      const { id } = await crear(conCostos)
      await mandar(id)
      await aprobar(id)
      const { agreed } = await abrir(id)
      const pieces = [pieza({ itemId: agreed!.pieces[0].itemId, costs: OTROS_COSTOS })]
      await guardar(id, { pieces })
      await mandar(id)
      await guardar(id, { pieces })

      const completa = await abrir(id)
      for (const version of [completa.agreed, completa.pending, completa.draft]) expect(version!.pieces[0].costs).toBeDefined()
      const respuestas = [await abrir(id, false), await guardar(id, { pieces: [pieza()] }, sinCostos()), await crear({}, sinCostos())]
      for (const ficha of respuestas) expect(JSON.stringify(ficha)).not.toMatch(/"costs"|unitCost|markupPercent|extraPercent/)
    })

    it('mandar costos sin permiso → 403 WORK_ORDER_COSTS_FORBIDDEN, sin decir cuáles, y nada se guarda', async () => {
      const { id } = await crear()
      const antes = await enLaBase(id)
      for (const costs of [COSTOS, QUITARLOS]) {
        const pieces = [pieza({ costs })]
        for (const intento of [() => crear({ draft: borrador({ pieces }) }, sinCostos()), () => guardar(id, { pieces }, sinCostos())]) {
          const error = await intento().catch(e => e)
          expect(error).toMatchObject({ statusCode: 403, code: 'WORK_ORDER_COSTS_FORBIDDEN' })
          expect(error.message).not.toMatch(/\d/)
        }
      }
      expect(await enLaBase(id)).toEqual(antes)
      expect(await cuantos()).toBe(1)
    })

    it('segunda edición sin permiso de costos conserva los del borrador, no los de la aprobada', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      const { itemId } = draft!.pieces[0]
      await mandar(id)
      await aprobar(id)
      await guardar(id, { pieces: [pieza({ itemId, costs: OTROS_COSTOS })] })
      await guardar(id, { pieces: [pieza({ itemId, title: 'Otra vez' })] }, sinCostos())
      const ficha = await abrir(id)
      expect(ficha.draft!.pieces[0].costs).toEqual(OTROS_COSTOS)
      expect(ficha.agreed!.pieces[0].costs).toEqual(COSTOS)
    })

    it('un cambio nuevo hecho sin permiso de costos hereda los de la vigente, también si la pieza vuelve tras haberla quitado', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS }), pieza()] }) })
      const [{ itemId }, otra] = draft!.pieces
      await mandar(id)
      await aprobar(id)
      await guardar(id, { pieces: [pieza({ itemId: otra.itemId })] })
      await mandar(id)
      await guardar(id, { pieces: [pieza({ itemId }), pieza({ itemId: otra.itemId })] }, sinCostos())
      expect((await abrir(id)).draft!.pieces[0]).toMatchObject({ itemId, costs: COSTOS })
    })
  })

  describe('versiones', () => {
    it('guardar de nuevo reemplaza todo el borrador, con el mismo número, y sube la versión del encargo una vez', async () => {
      const { id, draft } = await crear({
        draft: borrador({ pieces: [pieza({ title: 'A' }), pieza({ title: 'B' })], terms: 'Antes' }),
      })
      const [a, b] = draft!.pieces
      const lines = [
        { concept: 'Uno', quantity: 0.0001, unitPrice: 10_000, satProductKey: '01010101', satUnitKey: 'H87' },
        { concept: 'Dos', quantity: 2, unitPrice: 5.5 },
      ]
      const ficha = await guardar(id, { pieces: [pieza({ itemId: b.itemId, title: 'B', lines }), pieza({ itemId: a.itemId, title: 'A' })] })
      expect(ficha).toMatchObject({ version: 2, pending: null, agreed: null, items: [] })
      expect(ficha.draft).toMatchObject({ number: 1, state: 'DRAFT', total: 112, terms: null })
      expect(ficha.draft!.pieces.map(p => [p.itemId, p.title])).toEqual([
        [b.itemId, 'B'],
        [a.itemId, 'A'],
      ])
      expect(ficha.draft!.pieces[0].lines).toEqual([
        { ...lines[0], amount: 1 },
        { ...lines[1], amount: 11, satProductKey: null, satUnitKey: null },
      ])
      expect(await prisma.workOrderQuoteLine.count({ where: { quoteItem: { quote: { workOrderId: id } } } })).toBe(3)
    })

    it('dos personas con la misma versión: la segunda 409 WORK_ORDER_CHANGED y no pisa', async () => {
      const { id, version } = await crear()
      const con = (terms: string) => guardarBorrador(venueId, id, { expectedVersion: version, draft: borrador({ terms }) }, dueno())
      const intentos = await Promise.allSettled(['A', 'B', 'C', 'D'].map(con))
      const entraron = intentos.flatMap(i => (i.status === 'fulfilled' ? [i.value] : []))
      expect(entraron).toHaveLength(1)
      for (const i of intentos)
        if (i.status === 'rejected')
          expect(i.reason).toMatchObject({
            statusCode: 409,
            code: 'WORK_ORDER_CHANGED',
            message: 'Este encargo cambió mientras lo editabas. Vuelve a abrirlo.',
          })
      expect(await abrir(id)).toEqual(entraron[0])
      expect(entraron[0].version).toBe(version + 1)
    })

    it('editar una cotización ya mandada crea la versión siguiente y la mandada no cambia', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      await mandar(id)
      const antes = await abrir(id)
      const ficha = await guardar(id, { pieces: [pieza({ itemId: draft!.pieces[0].itemId, title: 'Nueva' })] })
      expect(ficha.pending).toEqual(antes.pending)
      expect(ficha.pending).toMatchObject({ number: 1, state: 'SENT', pieces: [{ title: 'Pieza' }] })
      expect(ficha.draft).toMatchObject({ number: 2, state: 'DRAFT', pieces: [{ title: 'Nueva' }] })
      expect(ficha.link).toBe(antes.link)
    })

    it('quitar una pieza en el borrador no la quita de lo aprobado', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ title: 'Se queda' }), pieza({ title: 'Se va' })] }) })
      await mandar(id)
      await aprobar(id)
      const antes = await abrir(id)
      const ficha = await guardar(id, { pieces: [pieza({ itemId: draft!.pieces[0].itemId })] })
      expect(ficha.agreed).toEqual(antes.agreed)
      expect(ficha.items.map(i => i.title)).toEqual(['Se queda', 'Se va'])
      expect(ficha.draft!.pieces).toHaveLength(1)
      expect((await enLaBase(id)).items.every(i => i.addedAt && !i.removedAt)).toBe(true)
    })

    it('guardar un borrador exento no cambia la tasa ni la ganancia de lo aprobado; quitarlo tampoco', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
      await mandar(id)
      await aprobar(id)
      const { agreed, ivaTratamiento } = await abrir(id)
      const conCambio = await guardar(id, {
        ivaTratamiento: 'EXENTO',
        pieces: [pieza({ itemId: draft!.pieces[0].itemId, costs: OTROS_COSTOS })],
      })
      expect(conCambio).toMatchObject({ agreed, ivaTratamiento, draft: { ivaTratamiento: 'EXENTO' } })
      expect(await quitar(id)).toMatchObject({ agreed, ivaTratamiento, draft: null })
    })

    it('entregado o cancelado → 409 WORK_ORDER_CLOSED; de otra sucursal → 404 WORK_ORDER_NOT_FOUND', async () => {
      const { id, version } = await crear()
      const otra = await sucursal()
      for (const intento of [
        () => fichaDe(otra, id, { verCostos: true, verLiga: true }),
        () => guardarBorrador(otra, id, { expectedVersion: version, draft: borrador() }, dueno()),
        () => quitarCambio(otra, id, version, dueno()),
        () => fichaDe(venueId, 'no-existe', { verCostos: true, verLiga: true }),
      ])
        await expect(intento()).rejects.toMatchObject({ statusCode: 404, code: 'WORK_ORDER_NOT_FOUND' })

      for (const status of ['DELIVERED', 'CANCELLED'] as const) {
        await prisma.workOrder.update({ where: { id }, data: { status } })
        await expect(guardar(id, {})).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
        await expect(quitar(id)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      }
      expect((await abrir(id)).version).toBe(version)
    })
  })

  it('conEncargo: sin versión no compara, y «dejar» también abre uno cerrado', async () => {
    const { id } = await crear()
    const folio = async (opciones: Parameters<typeof conEncargo>[2]) => conEncargo(venueId, id, opciones, async (_tx, e) => e.number)
    expect(await folio({})).toBe(1)
    await expect(folio({ expectedVersion: 7 })).rejects.toMatchObject({ code: 'WORK_ORDER_CHANGED' })
    await prisma.workOrder.update({ where: { id }, data: { status: 'CANCELLED' } })
    await expect(folio({})).rejects.toMatchObject({ code: 'WORK_ORDER_CLOSED' })
    expect(await folio({ cerrado: 'dejar' })).toBe(1)
  })

  describe('quitar', () => {
    /** Llega a la combinación pedida guardando, mandando y aprobando en orden. */
    const llegarA = async (aprobada: number | null, mandada: number | null, conBorrador: number | null) => {
      const { id } = await crear()
      const ultima = conBorrador ?? mandada ?? aprobada!
      for (let n = 1; n <= ultima; n++) {
        if (n > 1) await guardar(id, { terms: `Versión ${n}` })
        if (n === conBorrador) break
        await mandar(id)
        if (n === aprobada) await aprobar(id)
      }
      const f = await abrir(id)
      expect([f.agreed?.number ?? null, f.pending?.number ?? null, f.draft?.number ?? null]).toEqual([aprobada, mandada, conBorrador])
      return id
    }

    // Aprobada, mandada y borrador; luego la mandada que queda y si la que estaba se retira. `null` = no hay nada que quitar.
    const tablaDeVersiones: [number | null, number | null, number | null, { mandada: number | null; retira: boolean } | null][] = [
      [null, null, 1, null],
      [null, 1, null, null],
      [null, 1, 2, { mandada: 1, retira: false }],
      [1, null, null, null],
      [1, null, 2, { mandada: null, retira: false }],
      [1, 2, null, { mandada: null, retira: true }],
      [1, 2, 3, { mandada: null, retira: true }],
    ]
    it.each(tablaDeVersiones)('quitar con aprobada %s, mandada %s y borrador %s', async (aprobada, mandada, conBorrador, queda) => {
      const id = await llegarA(aprobada, mandada, conBorrador)
      const antes = await enLaBase(id)
      const ficha = await abrir(id)
      if (!queda) {
        await expect(quitar(id)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_NO_DRAFT' })
        expect(await enLaBase(id)).toEqual(antes)
        return
      }

      const despues = await quitar(id)
      expect(despues.version).toBe(antes.version + 1)
      expect(despues.agreed).toEqual(ficha.agreed)
      expect(despues.draft).toBeNull()
      expect(despues.pending?.number ?? null).toBe(queda.mandada)
      const { quotes, currentQuoteId, acceptedQuoteId } = await enLaBase(id)
      // La que nunca se mandó desaparece; una mandada se queda, retirada.
      expect(quotes.map(q => [q.number, q.withdrawnAt !== null])).toEqual(
        antes.quotes.filter(q => q.number !== conBorrador).map(q => [q.number, queda.retira && q.number === mandada]),
      )
      expect(currentQuoteId).toBe(queda.retira ? acceptedQuoteId : antes.currentQuoteId)
      expect(await prisma.activityLog.findMany({ where: { venueId, action: 'WORK_ORDER_CHANGE_DISCARDED' }, take: 5 })).toMatchObject([
        { staffId, entity: 'WorkOrder', entityId: id, data: { folio: 'E-0001', quoteNumber: queda.retira ? mandada : conBorrador } },
      ])
      // Si se van las dos, el historial también dice qué número tenía el borrador.
      const { data } = await prisma.activityLog.findFirstOrThrow({ where: { venueId, action: 'WORK_ORDER_CHANGE_DISCARDED' } })
      expect((data as { draftNumber?: number }).draftNumber).toBe(queda.retira && conBorrador ? conBorrador : undefined)
      await expect(quitar(id)).rejects.toMatchObject({ code: 'WORK_ORDER_NO_DRAFT' })
    })

    it('con una versión vieja → 409 WORK_ORDER_CHANGED y el cambio sigue', async () => {
      const id = await llegarA(1, null, 2)
      const { version } = await abrir(id)
      await expect(quitarCambio(venueId, id, version - 1, dueno())).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      expect((await abrir(id)).draft?.number).toBe(2)
    })
  })

  describe('datos de la pieza', () => {
    const MEDIDAS = { key: 'medidas', label: 'Medidas', value: '60', visibleToCustomer: false }
    const conDatos = (...fields: (typeof MEDIDAS)[]) => ({ draft: borrador({ pieces: [pieza({ fields })] }) })

    it('se guardan con el nombre y la visibilidad que enseñó la pantalla', async () => {
      await ajustar(venueId, {
        fields: [
          { key: 'medidas', label: 'Medidas', visibleToCustomer: false },
          { label: 'Color', visibleToCustomer: true },
        ],
      })
      const color = { key: 'color', label: 'Color', value: 'Azul', visibleToCustomer: true }
      expect((await crear(conDatos(color, MEDIDAS))).draft!.pieces[0].fields).toEqual([color, MEDIDAS])
    })

    it('un dato que cambió de nombre con el Cotizador abierto → 409 WORK_ORDER_SETTINGS_CHANGED', async () => {
      const { id } = await crear(conDatos(MEDIDAS))
      const antes = await enLaBase(id)
      await ajustar(venueId, { fields: [{ key: 'medidas', label: 'Largo', visibleToCustomer: false }] })
      const cambio = { statusCode: 409, code: 'WORK_ORDER_SETTINGS_CHANGED' }
      await expect(crear(conDatos(MEDIDAS))).rejects.toMatchObject(cambio)
      await expect(guardar(id, conDatos(MEDIDAS).draft)).rejects.toMatchObject(cambio)
      expect(await enLaBase(id)).toEqual(antes)
      expect((await guardar(id, conDatos({ ...MEDIDAS, label: 'Largo' }).draft)).draft!.pieces[0].fields[0].label).toBe('Largo')
    })

    it('un dato que la pantalla enseñó privado y el dueño acaba de hacer visible → 409 WORK_ORDER_SETTINGS_CHANGED y no se guarda', async () => {
      await ajustar(venueId, { fields: [{ key: 'medidas', label: 'Medidas', visibleToCustomer: true }] })
      await expect(crear(conDatos(MEDIDAS))).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_SETTINGS_CHANGED' })
      expect(await cuantos()).toBe(0)
    })

    it('si el dueño lo está haciendo visible en ese momento, guardar espera y contesta 409: nada privado se guarda como visible', async () => {
      const { id, version } = await crear()
      const [, guardado] = await cruzar(
        prisma,
        () => ajustar(venueId, { fields: [{ key: 'medidas', label: 'Medidas', visibleToCustomer: true }] }),
        () => guardarBorrador(venueId, id, { expectedVersion: version, ...conDatos(MEDIDAS) }, dueno()).catch(e => e),
        /"WorkOrderSettings".*FOR SHARE/,
      )
      expect(guardado).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_SETTINGS_CHANGED' })
      expect((await abrir(id)).version).toBe(version)
    })

    it('uno que ya no se pide se toma de la versión anterior de esa pieza; uno desconocido → 400', async () => {
      const { id, draft } = await crear(conDatos(MEDIDAS))
      const { itemId } = draft!.pieces[0]
      await ajustar(venueId, { fields: [] })
      const con = (campo: typeof MEDIDAS, deQuien?: string) => guardar(id, { pieces: [pieza({ itemId: deQuien, fields: [campo] })] })

      expect((await con({ ...MEDIDAS, value: '70' }, itemId)).draft!.pieces[0].fields).toEqual([{ ...MEDIDAS, value: '70' }])
      await expect(con({ ...MEDIDAS, visibleToCustomer: true }, itemId)).rejects.toMatchObject({ code: 'WORK_ORDER_SETTINGS_CHANGED' })
      const yaNo = { statusCode: 400, message: 'El dato «Medidas» ya no se pide en Configuración. Déjalo vacío y guarda otra vez.' }
      for (const intento of [() => con({ ...MEDIDAS, key: 'inventado' }, itemId), () => con(MEDIDAS)])
        await expect(intento()).rejects.toMatchObject(yaNo)
    })

    it('al crear, lo que hay que volver a abrir es la pantalla: el encargo todavía no existe', async () => {
      // `ajustes` sin datos: cualquiera que mande el Cotizador es uno que ya no se pide.
      await expect(crear(conDatos({ ...MEDIDAS, key: 'inventado' }))).rejects.toThrow('Déjalo vacío y guarda otra vez.')
      await ajustar(venueId, { fields: [{ key: 'medidas', label: 'Ancho', visibleToCustomer: false }] })
      await expect(crear(conDatos(MEDIDAS))).rejects.toThrow('Vuelve a abrir esta pantalla.')
    })

    it('el mismo dato dos veces → 400', async () => {
      await expect(crear(conDatos(MEDIDAS, { ...MEDIDAS, value: '61' }))).rejects.toMatchObject({ statusCode: 400 })
    })
  })

  describe('piezas y fotos', () => {
    it('una pieza de otro encargo, inventada o repetida → 400 y nada se guarda', async () => {
      const ajena = (await crear()).draft!.pieces[0].itemId
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      const antes = await enLaBase(id)
      for (const ids of [[ajena], ['no-existe'], [itemId, itemId]])
        await expect(guardar(id, { pieces: ids.map(i => pieza({ itemId: i })) })).rejects.toMatchObject({ statusCode: 400 })
      await expect(crear({ draft: borrador({ pieces: [pieza({ itemId: ajena })] }) })).rejects.toMatchObject({ statusCode: 400 })
      expect(await enLaBase(id)).toEqual(antes)
    })

    it('una pieza que se retiró de lo aprobado puede volver', async () => {
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      await mandar(id)
      await aprobar(id)
      await prisma.workOrderItem.update({ where: { id: itemId }, data: { removedAt: new Date() } })
      expect((await guardar(id, { pieces: [pieza({ itemId })] })).draft!.pieces[0].itemId).toBe(itemId)
    })

    it('una foto de otra pieza en photoIds → 400; sin mandar photoIds, siguen las que estaban', async () => {
      const { id, draft } = await crear({ draft: borrador({ pieces: [pieza(), pieza()] }) })
      const [una, otra] = draft!.pieces.map(p => p.itemId)
      const [propia, segunda, ajena] = [await foto(una), await foto(una), await foto(otra)]
      const con = (photoIds: string[] | undefined) => guardar(id, { pieces: [pieza({ itemId: una, photoIds }), pieza({ itemId: otra })] })

      for (const photoIds of [[ajena], [propia, ajena], ['no-existe'], [propia, propia]])
        await expect(con(photoIds)).rejects.toMatchObject({ statusCode: 400 })
      await expect(guardar(id, { pieces: [pieza({ photoIds: [propia] })] })).rejects.toMatchObject({ statusCode: 400 })

      expect((await con([segunda, propia])).draft!.pieces[0].photoIds).toEqual([segunda, propia])
      expect((await con(undefined)).draft!.pieces[0].photoIds).toEqual([segunda, propia])
      await mandar(id)
      expect((await con(undefined)).draft!.pieces[0].photoIds).toEqual([segunda, propia])
      expect((await con([])).draft!.pieces[0].photoIds).toEqual([])
      expect((await con(undefined)).draft!.pieces[0].photoIds).toEqual([])
    })

    it('la pieza que ya no está en ninguna versión se borra al guardar o quitar, con sus fotos y sus archivos', async () => {
      const { id, draft } = await crear({
        draft: borrador({ pieces: [pieza({ title: 'A' }), pieza({ title: 'B' }), pieza({ title: 'C' })] }),
      })
      const [a, , c] = draft!.pieces.map(p => p.itemId)
      const piezas = async () => (await enLaBase(id)).items.map(i => i.title).sort()
      const ruta = async (itemId: string) => (await prisma.workOrderFile.findUniqueOrThrow({ where: { id: await foto(itemId) } })).path
      const quitados = () => mockBorrar.mock.calls.map(([path]) => path).sort()

      const deA = await foto(a)
      const deC = [await ruta(c), await ruta(c)]
      await guardar(id, { pieces: [pieza({ itemId: a, title: 'A', photoIds: [deA] })] })
      expect(await piezas()).toEqual(['A'])
      expect(quitados()).toEqual(deC.sort())

      // «A» ya se mandó con su foto: aunque salga del encargo, ella y su archivo se quedan.
      await mandar(id)
      mockBorrar.mockClear()
      const conD = await guardar(id, { pieces: [pieza({ title: 'D' })] })
      const deD = await ruta(conD.draft!.pieces[0].itemId)
      expect(await piezas()).toEqual(['A', 'D'])
      expect(mockBorrar).not.toHaveBeenCalled()
      await quitar(id)
      expect(await piezas()).toEqual(['A'])
      expect(quitados()).toEqual([deD])
      expect(await prisma.workOrderFile.count({ where: { id: deA } })).toBe(1)
    })
  })

  it('la bitácora guarda quién y qué versión, nunca la llave de la liga ni los costos', async () => {
    const { id } = await crear({ draft: borrador({ pieces: [pieza({ costs: COSTOS })] }) })
    await mandar(id)
    await guardar(id, {})
    await quitar(id)
    const pasos = await prisma.activityLog.findMany({ where: { venueId, entity: 'WorkOrder' }, orderBy: { createdAt: 'asc' }, take: 10 })
    expect(pasos.map(p => [p.action, p.staffId, p.entityId, p.data])).toEqual([
      ['WORK_ORDER_CREATED', staffId, id, { folio: 'E-0001', quoteNumber: 1 }],
      ['WORK_ORDER_QUOTE_SENT', expect.any(String), id, { folio: 'E-0001', quoteNumber: 1 }],
      ['WORK_ORDER_DRAFT_SAVED', staffId, id, { folio: 'E-0001', quoteNumber: 2 }],
      ['WORK_ORDER_CHANGE_DISCARDED', staffId, id, { folio: 'E-0001', quoteNumber: 2 }],
    ])
  })

  it('si la bitácora falla, no se guarda nada', async () => {
    const { id } = await crear()
    const antes = await enLaBase(id)
    // Una persona que no existe en la base rompe el renglón de la bitácora.
    await expect(guardar(id, { terms: 'Nuevo' }, { staffId: 'no-existe', verCostos: true, verLiga: true })).rejects.toBeInstanceOf(
      Prisma.PrismaClientKnownRequestError,
    )
    expect(await enLaBase(id)).toEqual(antes)
  })
})
