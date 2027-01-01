import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { ajustesParaEscribir, guardarAjustes, leerAjustes } from '@/services/workOrders/ajustes.service'
import type { AjustesInput } from '@/services/workOrders/tipos'

/** Encargos, bloque 1a-1: los ajustes de la sucursal y sus etapas. */
describe('Encargos: ajustes', () => {
  const venueIds: string[] = []
  let orgId: string | undefined
  let staffId = ''
  let venueId = ''
  let folio = 0

  const sucursal = async () => {
    const nombre = `itest-encargos-${randomUUID()}`
    const { id } = await prisma.venue.create({
      data: { organizationId: orgId!, name: nombre, slug: nombre, timezone: 'America/Mexico_City' },
    })
    venueIds.push(id)
    return id
  }

  const entrada = (cambios: Partial<AjustesInput> = {}): AjustesInput => ({
    enabled: false,
    preset: 'general',
    itemNoun: 'pieza',
    depositPercent: 50,
    validityDays: 7,
    ivaTratamiento: 'IVA_16',
    terms: null,
    howToPay: null,
    contactPhone: null,
    satProductKey: null,
    satUnitKey: null,
    fields: [],
    stages: [{ name: 'Por empezar' }, { name: 'En proceso' }, { name: 'Terminado' }],
    expectedVersion: 0,
    ...cambios,
  })
  const guardar = (cambios: Partial<AjustesInput> = {}, verCostos = true) =>
    guardarAjustes(venueId, entrada(cambios), { staffId, verCostos })
  const ver = (verCostos = true) => leerAjustes(venueId, { verCostos })

  /** Un encargo con piezas vivas en las etapas que se digan. */
  const encargo = async (status: 'QUOTED' | 'ACCEPTED' | 'DELIVERED' | 'CANCELLED', stageIds: string[] = []) => {
    const cliente = await prisma.customer.create({ data: { venueId, firstName: 'Cliente' } })
    return prisma.workOrder.create({
      data: {
        venueId,
        customerId: cliente.id,
        customerName: 'Cliente',
        number: ++folio,
        publicToken: randomUUID(),
        altaKey: randomUUID(),
        ivaTratamiento: 'IVA_16',
        status,
        items: { create: stageIds.map(stageId => ({ title: 'Pieza', stageId, addedAt: new Date() })) },
      },
      include: { items: true },
    })
  }

  beforeAll(async () => {
    const sufijo = randomUUID()
    orgId = (
      await prisma.organization.create({
        data: { name: `ITEST Encargos ${sufijo}`, email: `itest-encargos-${sufijo}@example.test`, phone: '5550000000' },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: { email: `itest-encargos-staff-${sufijo}@example.test`, firstName: 'Prueba', lastName: 'Encargos' },
      })
    ).id
  })

  beforeEach(async () => {
    venueId = await sucursal()
  })

  afterAll(async () => {
    // Sin fixture no se limpia nada: un filtro con ids undefined borraría tablas enteras.
    if (orgId && venueIds.length > 0) {
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.workOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  })

  it('sin fila: apagada, plantilla general, 50 / 30 / 7 y configured=false', async () => {
    const ajustes = await ver()
    expect(ajustes).toEqual({
      configured: false,
      enabled: false,
      hasLive: false,
      version: 0,
      preset: 'general',
      itemNoun: 'pieza',
      depositPercent: 50,
      markupPercent: 30,
      validityDays: 7,
      ivaTratamiento: 'IVA_16',
      terms: null,
      howToPay: null,
      contactPhone: null,
      satProductKey: null,
      satUnitKey: null,
      fields: [
        { key: 'medidas', label: 'Medidas', visibleToCustomer: false },
        { key: 'color', label: 'Color', visibleToCustomer: false },
      ],
      stages: [],
      presets: expect.any(Array),
    })
    expect(ajustes.presets.map(p => p.key)).toEqual(['general', 'jewelry', 'bakery', 'auto'])
    expect(await prisma.workOrderSettings.count({ where: { venueId } })).toBe(0)
  })

  it('la primera vez que se guarda crea la fila y las etapas en el orden recibido', async () => {
    // Los datos que se enseñaron sin fila regresan con su clave: también cuentan como conocidos.
    const { fields } = await ver()
    const guardados = await guardar({ enabled: true, markupPercent: 41.5, contactPhone: '55 1234 5678', terms: 'Sin cambios.', fields })
    expect(guardados.fields).toEqual(fields)
    expect(guardados).toMatchObject({ configured: true, enabled: true, version: 1, markupPercent: 41.5, contactPhone: '+525512345678' })
    expect(guardados.stages.map(e => [e.name, e.position])).toEqual([
      ['Por empezar', 0],
      ['En proceso', 1],
      ['Terminado', 2],
    ])
    expect(await ver()).toEqual(guardados)

    // La bitácora dice quién y qué cambió; el porcentaje de ganancia, nunca.
    const [bitacora] = await prisma.activityLog.findMany({ where: { venueId }, take: 2 })
    expect(bitacora).toMatchObject({ action: 'WORK_ORDER_SETTINGS_UPDATED', entity: 'WorkOrderSettings', staffId })
    expect((bitacora.data as { cambios: string[] }).cambios).toEqual(['enabled', 'markupPercent', 'terms', 'contactPhone', 'stages'])
    expect(JSON.stringify(bitacora.data)).not.toContain('41.5')
  })

  it('el primer guardado sin ganancia deja la de fábrica, también si la mandó quien no ve costos', async () => {
    const { markupPercent } = await ver()
    await guardar({ markupPercent: 5 }, false)
    expect((await ver()).markupPercent).toBe(markupPercent)
  })

  it('un teléfono que no se entiende → 400 y no se guarda nada', async () => {
    await expect(guardar({ contactPhone: '12345' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Escribe un teléfono de 10 dígitos.',
    })
    expect(await ver()).toMatchObject({ configured: false, stages: [] })
  })

  it('la clave de producto y la de unidad del SAT van las dos o ninguna; con una sola → 400 y no se guarda nada', async () => {
    const juntas = { satProductKey: '54101600', satUnitKey: 'H87' }
    const falta = {
      statusCode: 400,
      message: 'Pon la clave de producto y la clave de unidad del SAT, o deja las dos vacías.',
    }
    for (const sola of [{ satUnitKey: null }, { satProductKey: null }])
      await expect(guardar({ ...juntas, ...sola })).rejects.toMatchObject(falta)
    expect(await ver()).toMatchObject({ configured: false, stages: [] })

    expect(await guardar(juntas)).toMatchObject({ version: 1, ...juntas })
    await expect(guardar({ satUnitKey: 'H87', expectedVersion: 1 })).rejects.toMatchObject(falta)
    expect(await ver()).toMatchObject({ version: 1, ...juntas })
    expect(await guardar({ expectedVersion: 1 })).toMatchObject({ version: 2, satProductKey: null, satUnitKey: null })
  })

  it('sin ninguna etapa, prendido o con encargos vivos → 400 «Deja al menos una etapa.»', async () => {
    const sinEtapas = { statusCode: 400, message: 'Deja al menos una etapa.' }
    await expect(guardar({ enabled: true, stages: [] })).rejects.toMatchObject(sinEtapas)
    expect((await guardar({ stages: [] })).stages).toEqual([])

    const cotizado = await encargo('QUOTED')
    expect(await ver()).toMatchObject({ enabled: false, hasLive: true })
    await expect(guardar({ stages: [], expectedVersion: 1 })).rejects.toMatchObject(sinEtapas)
    await prisma.workOrder.update({ where: { id: cotizado.id }, data: { status: 'CANCELLED' } })
    expect(await guardar({ stages: [], expectedVersion: 1 })).toMatchObject({ version: 2, hasLive: false, stages: [] })
  })

  it('la etapa que falta se archiva y deja de salir en ajustes; 10 vivas con 25 archivadas ocupadas contesta 10', async () => {
    for (let i = 0; i < 25; i++) {
      const vieja = await prisma.workOrderStage.create({ data: { venueId, name: `Vieja ${i}`, position: 0, archivedAt: new Date() } })
      await encargo('ACCEPTED', [vieja.id])
    }
    const diez = await guardar({ enabled: true, stages: Array.from({ length: 10 }, (_, i) => ({ name: `Etapa ${i}` })) })
    expect(diez.stages.map(e => e.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Etapa ${i}`))
    expect((await ver()).stages).toHaveLength(10)

    const [primera, ...resto] = diez.stages
    const { items } = await encargo('ACCEPTED', [primera.id])
    const nueve = await guardar({ enabled: true, expectedVersion: 1, stages: resto })
    expect(nueve.stages.map(e => [e.id, e.position])).toEqual(resto.map((e, i) => [e.id, i]))
    // Se archiva, no se borra: la pieza que tenía adentro sigue ahí.
    expect((await prisma.workOrderStage.findUniqueOrThrow({ where: { id: primera.id } })).archivedAt).not.toBeNull()
    expect((await prisma.workOrderItem.findUniqueOrThrow({ where: { id: items[0].id } })).stageId).toBe(primera.id)
    // Y una archivada no se revive mandando otra vez su id.
    await expect(guardar({ enabled: true, expectedVersion: 2, stages: diez.stages })).rejects.toMatchObject({ statusCode: 400 })
    expect((await ver()).stages).toHaveLength(9)
  })

  it('pieces cuenta sólo las piezas vivas de encargos aprobados', async () => {
    const [{ id }] = (await guardar()).stages
    const { items } = await encargo('ACCEPTED', [id, id, id, id])
    await prisma.workOrderItem.update({ where: { id: items[0].id }, data: { readyAt: new Date() } })
    await prisma.workOrderItem.update({ where: { id: items[1].id }, data: { removedAt: new Date() } })
    for (const status of ['QUOTED', 'DELIVERED', 'CANCELLED'] as const) await encargo(status, [id])
    expect((await ver()).stages.map(e => e.pieces)).toEqual([2, 0, 0])
  })

  it('renombrar conserva el id; mandar el id de una etapa de otra sucursal → 400', async () => {
    const mia = await guardar()
    const [a, b, c] = mia.stages
    const renombrada = await guardar({ expectedVersion: 1, stages: [{ id: c.id, name: 'Listo' }, a, b] })
    expect(renombrada.stages.map(e => [e.id, e.name])).toEqual([
      [c.id, 'Listo'],
      [a.id, 'Por empezar'],
      [b.id, 'En proceso'],
    ])

    const mio = venueId
    venueId = await sucursal()
    await expect(guardar({ stages: [{ id: a.id, name: 'Robada' }] })).rejects.toMatchObject({ statusCode: 400 })
    expect(await ver()).toMatchObject({ configured: false, stages: [] })
    venueId = mio
    expect((await ver()).stages).toEqual(renombrada.stages)
  })

  it('dos etapas con el mismo nombre, sin contar mayúsculas ni acentos → 400', async () => {
    await expect(guardar({ stages: [{ name: 'Diseño y corte' }, { name: 'DISENO Y CORTÉ' }] })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Hay dos etapas con el mismo nombre.',
    })
  })

  it('11 etapas → 400 «Puedes tener hasta 10 etapas.»; 13 datos → 400', async () => {
    await expect(guardar({ stages: Array.from({ length: 11 }, (_, i) => ({ name: `Etapa ${i}` })) })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Puedes tener hasta 10 etapas.',
    })
    const datos = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Dato ${i}`, visibleToCustomer: false }))
    await expect(guardar({ fields: datos(13) })).rejects.toMatchObject({ statusCode: 400, message: 'Puedes pedir hasta 12 datos.' })
    expect((await guardar({ fields: datos(12) })).fields).toHaveLength(12)
  })

  it('dos guardados con la misma version: uno entra y el otro 409 WORK_ORDER_SETTINGS_CHANGED', async () => {
    for (const expectedVersion of [0, 1]) {
      const intentos = await Promise.allSettled([
        guardar({ expectedVersion, itemNoun: 'pastel', stages: [{ name: `A${expectedVersion}` }] }),
        guardar({ expectedVersion, itemNoun: 'vehículo', stages: [{ name: `B${expectedVersion}` }] }),
      ])
      const entro = intentos.filter(i => i.status === 'fulfilled')
      const [rebotado] = intentos.filter(i => i.status === 'rejected')
      expect(entro).toHaveLength(1)
      expect(rebotado.reason).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_SETTINGS_CHANGED' })
      expect(await ver()).toEqual(entro[0].value)
    }
  })

  it('sin permiso de costos markupPercent sale null y guardar no lo cambia', async () => {
    await guardar({ markupPercent: 45 })
    expect((await ver(false)).markupPercent).toBeNull()
    expect((await guardar({ expectedVersion: 1, markupPercent: 5 }, false)).markupPercent).toBeNull()
    expect((await ver()).markupPercent).toBe(45)
    // Y quien sí los ve pero no lo manda, tampoco lo cambia.
    expect((await guardar({ expectedVersion: 2 })).markupPercent).toBe(45)
  })

  it('un dato conserva su key al renombrarse', async () => {
    const { fields } = await guardar({
      fields: [
        { label: 'Talla', visibleToCustomer: false },
        { label: 'Metal', visibleToCustomer: true },
      ],
    })
    expect(fields.map(f => f.key)).toEqual(['talla', 'metal'])
    const cambiados = await guardar({
      expectedVersion: 1,
      fields: [
        { key: 'talla', label: 'Medida', visibleToCustomer: true },
        { label: 'Talla', visibleToCustomer: false },
      ],
    })
    expect(cambiados.fields).toEqual([
      { key: 'talla', label: 'Medida', visibleToCustomer: true },
      { key: 'talla-2', label: 'Talla', visibleToCustomer: false },
    ])
    for (const key of ['metal', 'inventada'])
      await expect(guardar({ expectedVersion: 2, fields: [{ key, label: 'X', visibleToCustomer: false }] })).rejects.toMatchObject({
        statusCode: 400,
      })
    const repetido = { key: 'talla', label: 'X', visibleToCustomer: false }
    await expect(guardar({ expectedVersion: 2, fields: [repetido, repetido] })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('mientras otra operación tiene los ajustes para escoger etapa, guardar espera', async () => {
    expect(await prisma.$transaction(tx => ajustesParaEscribir(tx, venueId))).toBeNull()
    await guardar({ enabled: true })

    let guardado = false
    let pendiente: Promise<unknown> | undefined
    await prisma.$transaction(async tx => {
      expect(await ajustesParaEscribir(tx, venueId)).toMatchObject({ venueId, enabled: true, version: 1 })
      pendiente = guardar({ expectedVersion: 1, stages: [{ name: 'Única' }] }).then(() => (guardado = true))
      await new Promise(listo => setTimeout(listo, 400))
      expect(guardado).toBe(false)
    })
    await pendiente
    expect((await ver()).stages.map(e => e.name)).toEqual(['Única'])
  })

  it('quitar las etapas mientras nace un encargo espera y ya lo ve: 400 «Deja al menos una etapa.»', async () => {
    await guardar({ enabled: true })
    const cliente = await prisma.customer.create({ data: { venueId, firstName: 'Cliente' } })

    let contesto = false
    let pendiente: Promise<unknown> | undefined
    await prisma.$transaction(async tx => {
      await ajustesParaEscribir(tx, venueId)
      await tx.workOrder.create({
        data: {
          venueId,
          customerId: cliente.id,
          customerName: 'Cliente',
          number: ++folio,
          publicToken: randomUUID(),
          altaKey: randomUUID(),
          ivaTratamiento: 'IVA_16',
        },
      })
      pendiente = guardar({ expectedVersion: 1, stages: [] })
        .catch(error => error)
        .finally(() => (contesto = true))
      await new Promise(listo => setTimeout(listo, 400))
      expect(contesto).toBe(false)
    })
    expect(await pendiente).toMatchObject({ statusCode: 400, message: 'Deja al menos una etapa.' })
    expect((await ver()).stages).toHaveLength(3)
  })
})
