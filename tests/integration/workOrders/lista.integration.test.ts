import { eliminarCliente } from '@/services/customers/eliminarCliente'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { cancelar, moverFecha } from '@/services/workOrders/cotizacion.service'
import { listarEncargos } from '@/services/workOrders/lista.service'
import type { BorradorInput, RenglonDeLista, VistaDeLista } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos, pieza, reloj } from '../../__helpers__/encargos'

/**
 * Encargos, bloque 1a-1: la lista. «Hoy» y «Mañana» son días de calendario de la sucursal: correr también con `TZ=UTC` y con
 * `TZ=Pacific/Kiritimati`.
 */
describe('Encargos: la lista', () => {
  const { sucursal, ajustar, persona, cliente, mandar, aprobar, muchos, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let customerId = ''
  let staffId = ''

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const version = async (id: string) => (await prisma.workOrder.findUniqueOrThrow({ where: { id } })).version
  const crear = async (cambios: Partial<BorradorInput> = {}, donde = venueId, quien?: string) =>
    (await crearEncargo(donde, alta(quien ?? (await cliente(donde)), { draft: borrador(cambios) }), dueno())).id
  const guardar = async (id: string, cambios: Partial<BorradorInput> = {}) =>
    guardarBorrador(venueId, id, { expectedVersion: await version(id), draft: borrador(cambios) }, dueno())
  const aprobado = async (cambios: Partial<BorradorInput> = {}, donde = venueId) => {
    const id = await crear(cambios, donde)
    await aprobar(id)
    return id
  }
  const mover = async (id: string, promisedOn: string | null, promisedTime: string | null = null) =>
    moverFecha(venueId, id, { expectedVersion: await version(id), promisedOn, promisedTime }, dueno())
  const cancelarlo = async (id: string) => cancelar(venueId, id, { expectedVersion: await version(id), reason: 'Ya no' }, dueno())

  const lista = (o: Partial<Parameters<typeof listarEncargos>[1]> = {}, donde = venueId) =>
    listarEncargos(donde, { view: 'active', page: 1, pageSize: 50, sinContacto: false, ...o })
  const ids = async (o: Partial<Parameters<typeof listarEncargos>[1]> = {}, donde = venueId) => {
    const { items, total } = await lista(o, donde)
    expect(total).toBe(items.length)
    return items.map(i => i.id)
  }
  const renglon = async (id: string): Promise<RenglonDeLista> => (await lista({ view: 'all' })).items.find(i => i.id === id)!

  beforeAll(async () => {
    staffId = await persona()
  })
  beforeEach(async () => {
    venueId = await sucursal()
    customerId = await cliente(venueId)
  })
  afterEach(() => jest.useRealTimers())
  afterAll(limpiar)

  it('un renglón trae todo lo del contrato y nada más', async () => {
    const id = await crear(
      {
        pieces: [pieza({ title: 'Anillo' }), pieza({ title: 'Dije' })],
        promisedOn: '2100-02-14',
        promisedTime: '18:30',
      },
      venueId,
      customerId,
    )
    const { createdAt } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const cotizado = {
      id,
      folio: 'E-0001',
      status: 'QUOTED',
      customerName: 'Cliente Prueba',
      title: 'Anillo',
      pieces: 2,
      ready: 0,
      promisedOn: '2100-02-14',
      promisedTime: '18:30',
      total: 200,
      changePending: false,
      createdAt: createdAt.toISOString(),
      when: null,
    }
    expect(await lista()).toEqual({
      items: [cotizado],
      total: 1,
      page: 1,
      pageSize: 50,
      counts: { today: 0, tomorrow: 0, overdue: 0, owed: 0 },
    })
    expect((await lista()).items[0]).not.toHaveProperty('costsVisible') // eso es de la ficha

    await aprobar(id)
    const [listo] = await prisma.workOrderItem.findMany({ where: { workOrderId: id, title: 'Dije' }, take: 1 })
    await prisma.workOrderItem.update({ where: { id: listo.id }, data: { readyAt: new Date() } })
    const dinero = { remaining: 200, dueOn: null, depositMissing: false }
    expect((await lista()).items).toEqual([{ ...cotizado, status: 'ACCEPTED', ready: 1, ...dinero }])
  })

  describe('hoy, mañana y atrasados', () => {
    it('tres sucursales en zonas distintas, a la misma hora, tienen distinto «Hoy»', async () => {
      // Pago Pago: 29 a las 23:30 · Ciudad de México: 30 a las 4:30 · Kiritimati: 31 a las 0:30.
      reloj('2026-12-30T10:30:00.000Z')
      const DIAS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']
      const queSale = async (zona: string) => {
        const donde = await sucursal(zona)
        for (const promisedOn of DIAS) await aprobado({ promisedOn }, donde)
        // Ni lo cotizado ni lo que no tiene fecha entran a los días.
        await crear({ promisedOn: '2026-12-30' }, donde)
        await aprobado({}, donde)
        const dias = async (view: VistaDeLista) => (await lista({ view }, donde)).items.map(i => i.promisedOn)
        return [await dias('overdue'), await dias('today'), await dias('tomorrow'), (await lista({}, donde)).counts]
      }
      expect(await queSale('Pacific/Pago_Pago')).toEqual([
        ['2026-12-28'],
        ['2026-12-29'],
        ['2026-12-30'],
        { overdue: 1, today: 1, tomorrow: 1, owed: 0 },
      ])
      expect(await queSale('America/Mexico_City')).toEqual([
        ['2026-12-28', '2026-12-29'],
        ['2026-12-30'],
        ['2026-12-31'],
        { overdue: 2, today: 1, tomorrow: 1, owed: 0 },
      ])
      expect(await queSale('Pacific/Kiritimati')).toEqual([
        ['2026-12-28', '2026-12-29', '2026-12-30'],
        ['2026-12-31'],
        ['2027-01-01'],
        { overdue: 3, today: 1, tomorrow: 1, owed: 0 },
      ])
    })

    it('el día empieza a la medianoche de la sucursal, no a las 4 de la mañana', async () => {
      reloj('2026-12-30T05:59:59.999Z')
      const id = await aprobado({ promisedOn: '2026-12-30' })
      expect(await ids({ view: 'tomorrow' })).toEqual([id])
      jest.setSystemTime(new Date('2026-12-30T06:00:00.000Z'))
      expect(await ids({ view: 'today' })).toEqual([id])
    })

    it('cuentan los de toda la sucursal, aunque la lista esté filtrada', async () => {
      const id = await aprobado({ promisedOn: '2026-01-01' })
      await cancelarlo(await aprobado({ promisedOn: '2026-01-01' }))
      expect(await lista({ view: 'cancelled', q: 'nada' })).toMatchObject({ items: [], total: 0, counts: { overdue: 1 } })
      await mover(id, null)
      expect((await lista()).counts).toEqual({ today: 0, tomorrow: 0, overdue: 0, owed: 0 })
    })
  })

  it('«when» dice lo mismo que las vistas «Hoy» y «Atrasados», en cada renglón y en sus números', async () => {
    // En Kiritimati ya es día 31 (0:30); para el servidor y para UTC sigue siendo 30.
    reloj('2026-12-30T10:30:00.000Z')
    const donde = await sucursal('Pacific/Kiritimati')
    const dos = { pieces: [pieza(), pieza()] }
    const piezasDe = async (workOrderId: string) => prisma.workOrderItem.findMany({ where: { workOrderId }, take: 2 })
    const marcar = async (id: string, data: object) => prisma.workOrderItem.update({ where: { id }, data })
    const esperado = new Map<string, RenglonDeLista['when']>()
    for (const promisedOn of ['2026-12-30', '2026-12-31', '2027-01-01', null]) {
      const hoy = promisedOn === '2026-12-31' ? 'today' : null
      const tarde = promisedOn === '2026-12-30' ? 'late' : null
      esperado.set(await crear({ ...dos, promisedOn }, donde), null) // cotizado
      for (const listas of [0, 1, 2]) {
        const id = await aprobado({ ...dos, promisedOn }, donde)
        for (const p of (await piezasDe(id)).slice(0, listas)) await marcar(p.id, { readyAt: new Date() })
        esperado.set(id, hoy ?? (listas < 2 ? tarde : null))
      }
      // La que falta ya se retiró: no cuenta.
      const retirada = await aprobado({ ...dos, promisedOn }, donde)
      const [lista, fuera] = await piezasDe(retirada)
      await marcar(lista.id, { readyAt: new Date() })
      await marcar(fuera.id, { removedAt: new Date() })
      esperado.set(retirada, hoy)
      const entregado = await aprobado({ ...dos, promisedOn }, donde)
      await prisma.workOrder.update({ where: { id: entregado }, data: { status: 'DELIVERED' } })
      esperado.set(entregado, null)
      const cancelado = await aprobado({ ...dos, promisedOn }, donde)
      await cancelar(donde, cancelado, { expectedVersion: 2, reason: 'Ya no' }, dueno())
      esperado.set(cancelado, null)
    }

    const { items, counts } = await lista({ view: 'all', pageSize: 100 }, donde)
    expect(new Map(items.map(i => [i.id, i.when]))).toEqual(esperado)
    for (const [view, when, cuenta] of [
      ['overdue', 'late', counts.overdue],
      ['today', 'today', counts.today],
    ] as const) {
      const suyos = items.filter(i => i.when === when).map(i => i.id)
      expect(await ids({ view }, donde)).toEqual(suyos)
      expect(cuenta).toBe(suyos.length)
    }
  })

  it('ordena por entrega, sin fecha al final, y luego el folio más nuevo primero', async () => {
    const [sinFecha, tarde, pronto, cotizado, sinFechaNuevo] = [
      await aprobado(),
      await aprobado({ promisedOn: '2100-03-01' }),
      await aprobado({ promisedOn: '2100-01-01' }),
      // La de un cotizado es la de su cotización.
      await crear({ promisedOn: '2100-02-01' }),
      await crear(),
    ]
    const mismoDia = await crear({ promisedOn: '2100-01-01' })
    expect(await ids()).toEqual([mismoDia, pronto, cotizado, tarde, sinFechaNuevo, sinFecha])
    // Movida la fecha de un aprobado, manda la de hoy y no la que se acordó.
    await mover(pronto, '2100-04-01')
    await mover(tarde, null)
    expect(await ids()).toEqual([mismoDia, cotizado, pronto, sinFechaNuevo, tarde, sinFecha])
  })

  describe('de qué versión salen el título, el total y la entrega', () => {
    const con = (title: string, unitPrice: number, promisedOn: string | null) => ({
      pieces: [pieza({ title, lines: [{ concept: 'Trabajo', quantity: 1, unitPrice }] })],
      promisedOn,
    })
    const sale = async (id: string) => {
      const { title, total, promisedOn, changePending } = await renglon(id)
      return [title, total, promisedOn, changePending]
    }

    it('de la aprobada; antes, de la mandada, y si nunca se mandó, del borrador', async () => {
      const id = await crear(con('Uno', 1, '2100-01-01'))
      expect(await sale(id)).toEqual(['Uno', 1, '2100-01-01', false])
      await mandar(id)
      await guardar(id, con('Dos', 2, '2100-01-02'))
      expect(await sale(id)).toEqual(['Uno', 1, '2100-01-01', false])
      await mandar(id)
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', false])
      await aprobar(id)
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', false])
      await guardar(id, con('Tres', 3, '2100-01-03'))
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', true])
      await mandar(id)
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', true])
      await quitarCambio(venueId, id, await version(id), dueno())
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', false])
      await cancelarlo(id)
      expect(await sale(id)).toEqual(['Dos', 2, '2100-01-02', false])
    })

    it('un borrador que se quitó no deja nada: ni su título, ni sus piezas, ni sale al buscarlo', async () => {
      const id = await crear(con('Uno', 1, null))
      await mandar(id)
      await guardar(id, { pieces: [pieza({ title: 'Dos' }), pieza({ title: 'Tres' })] })
      expect(await ids({ q: 'Dos' })).toEqual([])
      await quitarCambio(venueId, id, await version(id), dueno())
      expect(await renglon(id)).toMatchObject({ title: 'Uno', pieces: 1 })
      expect(await ids({ q: 'Tres' })).toEqual([])
      expect(await ids({ q: 'Uno' })).toEqual([id])
    })
  })

  it('cada vista trae lo suyo', async () => {
    const cotizado = await crear()
    const aceptado = await aprobado()
    const entregado = await aprobado()
    await prisma.workOrder.update({ where: { id: entregado }, data: { status: 'DELIVERED' } })
    const cancelado = await aprobado()
    await cancelarlo(cancelado)
    expect(await ids({ view: 'active' })).toEqual([aceptado, cotizado])
    expect(await ids({ view: 'quoted' })).toEqual([cotizado])
    expect(await ids({ view: 'cancelled' })).toEqual([cancelado])
    expect(await ids({ view: 'all' })).toEqual([cancelado, entregado, aceptado, cotizado])
  })

  it('por etapa: los que tienen ahí una pieza por hacer, como en el tablero', async () => {
    await ajustar(venueId, { stages: [{ name: 'Por empezar' }, { name: 'En taller' }] })
    const [primera, segunda] = await prisma.workOrderStage.findMany({
      where: { venueId, archivedAt: null },
      orderBy: { position: 'asc' },
      take: 2,
    })
    const pasarA = (workOrderId: string, data: object) => prisma.workOrderItem.updateMany({ where: { workOrderId }, data })
    const [enPrimera, enSegunda, listo, quitada] = [await aprobado(), await aprobado(), await aprobado(), await aprobado()]
    await crear()
    await pasarA(enSegunda, { stageId: segunda.id })
    await pasarA(listo, { stageId: segunda.id, readyAt: new Date() })
    await pasarA(quitada, { stageId: segunda.id, removedAt: new Date() })
    expect(await ids({ stageId: primera.id })).toEqual([enPrimera])
    expect(await ids({ stageId: segunda.id })).toEqual([enSegunda])
    expect(await ids({ stageId: segunda.id, view: 'quoted' })).toEqual([])
    expect(await ids({ stageId: 'no-existe' })).toEqual([])
  })

  describe('buscar', () => {
    it('encuentra por nombre, por cualquiera de sus piezas, por folio y por los últimos dígitos del teléfono', async () => {
      const jose = await crear(
        { pieces: [pieza({ title: 'Reloj' }), pieza({ title: 'Ánfora de plata' })] },
        venueId,
        await cliente(venueId, { firstName: 'José', lastName: 'Núñez', phone: '+52 (55) 1234-5678' }),
      )
      const otro = await crear({ pieces: [pieza({ title: 'Placa 2024' })] })
      await prisma.workOrder.update({ where: { id: otro }, data: { number: 142 } })

      for (const q of [
        'jose',
        'JOSÉ',
        'nunez',
        ' josé   nuñez ',
        'anfora',
        'Plata',
        '5678',
        '55 1234 5678',
        '+52 55 1234 5678',
        '1',
        'E-0001',
      ])
        expect([q, await ids({ q })]).toEqual([q, [jose]])
      for (const q of ['142', '0142', 'E-0142', 'e142', 'e-142', 'E 142', '2024']) expect([q, await ids({ q })]).toEqual([q, [otro]])
      // Menos de 4 dígitos no es un teléfono, y 4 de en medio no son los últimos.
      for (const q of ['678', '1234 567', '42', 'E-14', 'reloj de cobre']) expect([q, await ids({ q })]).toEqual([q, []])
      for (const q of ['', '   ', undefined]) expect(await ids({ q })).toEqual([otro, jose])
    })

    it('por teléfono: el de hoy del cliente o el que tenía al crear el encargo, y sólo de esta sucursal', async () => {
      const conTelefono = async (phone: string, donde = venueId) => {
        const quien = await cliente(donde, { phone })
        return { quien, id: await crear({}, donde, quien) }
      }
      const hoy = (id: string, data: { phone: string | null; active?: boolean }) => prisma.customer.update({ where: { id }, data })
      const corregido = await conTelefono('+525500001111')
      await hoy(corregido.quien, { phone: '+525500002222' })
      const sinTelefono = await conTelefono('+525500003333')
      await hoy(sinTelefono.quien, { phone: null })
      const eliminado = await conTelefono('+525500004444')
      await cancelarlo(eliminado.id)
      await eliminarCliente(venueId, eliminado.quien, staffId)
      const otra = await sucursal()
      const ajeno = await conTelefono('+525500002222', otra)
      await cliente(venueId, { phone: '+525500005555' }) // sin encargos

      const todos = (q: string, donde = venueId) => ids({ view: 'all', q }, donde)
      for (const q of ['2222', '55 0000 2222', '1111']) expect([q, await todos(q)]).toEqual([q, [corregido.id]])
      expect(await todos('5500003333')).toEqual([sinTelefono.id])
      expect(await todos('5500004444')).toEqual([eliminado.id])
      expect(await todos('5500005555')).toEqual([])
      expect(await todos('5500002222', otra)).toEqual([ajeno.id])
    })

    it('🔴 quien no ve el contacto encuentra por el teléfono completo o sus últimos 4, nunca pedazo por pedazo', async () => {
      const suyo = await crear(
        { pieces: [pieza({ title: 'Reloj 70 12' })] },
        venueId,
        await cliente(venueId, { firstName: 'José', phone: '+52 (55) 1234-5678' }),
      )
      const corregido = await cliente(venueId, { phone: '+525500001111' })
      const deAntes = await crear({}, venueId, corregido)
      await prisma.customer.update({ where: { id: corregido }, data: { phone: '+525500002222' } })
      const otro = await crear()
      await prisma.workOrder.update({ where: { id: otro }, data: { number: 142 } })
      const casos = (con: string[], sin: string[]) => ({ con, sin })
      const esperado: Record<string, { con: string[]; sin: string[] }> = {
        '5678': casos([suyo], [suyo]),
        '55 1234 5678': casos([suyo], [suyo]),
        '+52 55 1234 5678': casos([suyo], [suyo]),
        '5215512345678': casos([suyo], [suyo]),
        // De 5 a 9 dígitos se adivinaría de uno en uno.
        '45678': casos([suyo], []),
        '34-5678': casos([suyo], []),
        '512345678': casos([suyo], []),
        // El de hoy y el que tenía al crear el encargo, con la misma regla.
        '2222': casos([deAntes], [deAntes]),
        '5500001111': casos([deAntes], [deAntes]),
        '002222': casos([deAntes], []),
        '001111': casos([deAntes], []),
        // Folio, nombre y pieza no cambian, aunque lleven números.
        '142': casos([otro], [otro]),
        'E-0142': casos([otro], [otro]),
        jose: casos([suyo], [suyo]),
        'reloj 70': casos([suyo], [suyo]),
        '70 12': casos([suyo], [suyo]),
      }
      const hallado: typeof esperado = {}
      for (const q of Object.keys(esperado)) hallado[q] = casos(await ids({ q }), await ids({ q, sinContacto: true }))
      expect(hallado).toEqual(esperado)
    })

    it('cada palabra por su lado: en el nombre o en cualquiera de sus piezas, en el orden que sea', async () => {
      // «María » se guarda con su espacio: el nombre del encargo queda con dos en medio.
      const maria = await crear(
        { pieces: [pieza({ title: 'Anillo  de compromiso' }), pieza({ title: 'Dije' })] },
        venueId,
        await cliente(venueId, { firstName: 'María ', lastName: 'López' }),
      )
      const otra = await crear(
        { pieces: [pieza({ title: 'Pulsera de plata' })] },
        venueId,
        await cliente(venueId, { firstName: 'María', lastName: 'Ruiz' }),
      )
      expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: maria } })).customerName).toBe('María  López')

      for (const q of ['María López', 'López María', 'anillo de compromiso', 'maría anillo', 'dije lopez', 'dije anillo', 'mar op ije'])
        expect([q, await ids({ q })]).toEqual([q, [maria]])
      expect(await ids({ q: 'maría de' })).toEqual([otra, maria])
      // Basta una que no esté en ningún lado; y lo que junta el final de una con el principio de otra no es una palabra.
      for (const q of ['maría lópez collar', 'zzz maría', 'maría lópez pulsera', 'lópezanillo', 'maría de compromiso anillo dije lópez zz'])
        expect([q, await ids({ q })]).toEqual([q, []])
    })

    it('cuentan todas las palabras que caben en 100 caracteres, también la última', async () => {
      const palabras = Array.from({ length: 33 }, (_, i) => 'abc'[Math.floor(i / 12)] + 'abcdefghijkl'[i % 12])
      expect(palabras.join(' ')).toHaveLength(98)
      const id = await crear({ pieces: [pieza({ title: palabras.join(' ') })] })
      await crear({ pieces: [pieza({ title: palabras.slice(0, -1).join(' ') })] })
      expect(await ids({ q: palabras.join(' ') })).toEqual([id])
      for (const cuantas of [7, 8, 32]) expect(await ids({ q: [...palabras.slice(0, cuantas), 'zz'].join(' ') })).toEqual([])
    })

    it('«%», «_» y «!» se buscan tal cual: no traen todo', async () => {
      const raro = await crear({ pieces: [pieza({ title: '100% lana_fina!' })] })
      await crear()
      for (const q of ['%', '_', '!', '0% l', 'a_f', 'A!']) expect([q, await ids({ q })]).toEqual([q, [raro]])
      expect(await ids({ q: '%%' })).toEqual([])
      expect(await ids({ q: 'l_na' })).toEqual([])
    })

    it('con filtros, el total es el exacto en cualquier página', async () => {
      await muchos(venueId, 7)
      await cancelarlo(await crear())
      await crear({ pieces: [pieza({ title: 'Reloj' })] })
      const pagina = (page: number) => lista({ q: 'pieza cliente', page, pageSize: 3 })
      const paginas = [await pagina(1), await pagina(2), await pagina(3), await pagina(4)]
      expect(paginas.map(p => [p.items.length, p.total])).toEqual([
        [3, 7],
        [3, 7],
        [1, 7],
        [0, 7],
      ])
      expect(new Set(paginas.flatMap(p => p.items.map(i => i.id))).size).toBe(7)
    })
  })

  it('una página trae a lo más 100, pida lo que pida', async () => {
    await muchos(venueId, 101)
    const { items, total, pageSize } = await lista({ pageSize: 100_000 })
    expect([items.length, total, pageSize]).toEqual([100, 101, 100])
  })

  it('un encargo de otra sucursal nunca sale, ni buscándolo', async () => {
    const otra = await sucursal()
    const ajeno = await aprobado({ pieces: [pieza({ title: 'Ajena' })], promisedOn: '2026-01-01' }, otra)
    const { stageId } = await prisma.workOrderItem.findFirstOrThrow({ where: { workOrderId: ajeno } })
    for (const o of [{ view: 'all' }, { view: 'overdue' }, { q: 'Ajena' }, { q: 'E-0001' }, { stageId: stageId! }] as const)
      expect(await lista(o)).toMatchObject({ items: [], total: 0, counts: { overdue: 0 } })
    expect(await ids({ q: 'Ajena' }, otra)).toEqual([ajeno])
  })
})
