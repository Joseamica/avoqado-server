// Ola 9 (dirección de Astra tras la Codex b1d r9), contra Postgres de verdad: el conciliador del tier deja `Venue.planTier` (lo que
// leen las apps viejas) igual al plan que manda en TODOS los negocios con contratos nuevos, sin importar quién lo escribió mal ni
// cuándo terminó su último contrato local. Sólo repara la copia: nunca termina contratos, audita, registra avisos ni manda correos.
// No se simula nada: el conciliador no habla con Stripe ni con el correo.
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { conciliarTiers } from '@/services/planesLibres/conciliadorDelTier.service'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { enCadaCliente } from '../../__helpers__/cadaCliente'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 800_000 + ((Date.now() + 37_000) % 90_000)
let n = 0
const unico = (p: string) => `${p}-o9${stamp}-${++n}`
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  oferta: '',
  features: [] as string[],
  pro: '',
  premium: '',
  rotas: [] as string[],
}
const BASICO = { planId: 'BASICO_2', featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'], seatCap: 3 }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'o9-test' },
  })
  ids.oferta = v.id
  for (const code of ['PLAN_PRO', 'PLAN_PREMIUM']) {
    if (await prisma.feature.findUnique({ where: { code } })) continue
    const f = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
  ids.pro = (await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })).id
  ids.premium = (await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PREMIUM' } })).id
})

afterAll(async () => {
  const deEstos = { venueId: { in: ids.venues } }
  await prisma.avisoDelPlan.deleteMany({ where: deEstos })
  await prisma.activityLog.deleteMany({ where: deEstos })
  await prisma.venueFeature.deleteMany({ where: deEstos })
  await prisma.capabilityGrant.deleteMany({ where: deEstos })
  await prisma.contratoLocal.deleteMany({ where: deEstos })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.planOfferVersion.deleteMany({ where: { id: { in: [ids.oferta, ...ids.rotas] } } })
  await prisma.$disconnect()
})

/**
 * Un negocio. `local`: «vivo» = una cortesía Básico vigente; «terminado» = la misma, terminada hoy; «hace-meses» = una que venció hace
 * meses (fila escrita directo, sin escritor: así queda un negocio que ningún escritor vuelve a tocar). Sin `local`, sin la marca.
 */
async function negocio(local?: 'vivo' | 'terminado' | 'hace-meses') {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  if (local === 'hace-meses') {
    await prisma.contratoLocal.create({
      data: {
        venueId: venue.id,
        tipo: 'CORTESIA',
        ofertaNumero: OFERTA,
        ...BASICO,
        startsAt: new Date(Date.now() - 200 * DIA),
        endsAt: new Date(Date.now() - 150 * DIA),
        inicioProcesadoEn: new Date(Date.now() - 200 * DIA),
      },
    })
    await prisma.venue.update({ where: { id: venue.id }, data: { conContratosNuevos: true, planTier: 'GRATIS' } })
  } else if (local) {
    const c = await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId: venue.id,
        tipo: 'CORTESIA',
        ofertaNumero: OFERTA,
        ...BASICO,
        startsAt: new Date(Date.now() - 2 * DIA),
        endsAt: new Date(Date.now() + 5 * DIA),
      }),
    )
    if (local === 'terminado') await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, new Date()))
  }
  return venue.id
}

/** Una fila clásica vigente (o que termina en `endDate`), escrita directo: el conciliador no depende de quién la escribió. */
const filaClasica = (venueId: string, plan: 'PRO' | 'PREMIUM', endDate: Date | null = null) =>
  prisma.venueFeature.create({
    data: {
      venueId,
      featureId: plan === 'PRO' ? ids.pro : ids.premium,
      active: true,
      monthlyPrice: 999,
      startDate: new Date(Date.now() - 40 * DIA),
      endDate,
    },
  })
/** La copia mal escrita (por quien sea: el alta de antes, un aviso viejo…). */
const copia = (venueId: string, planTier: 'GRATIS' | 'PRO' | 'PREMIUM') =>
  prisma.venue.update({ where: { id: venueId }, data: { planTier } })
const tier = async (venueId: string) => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier
const foto = async (venueIds: string[]) => ({
  venues: await prisma.venue.findMany({
    where: { id: { in: venueIds } },
    select: { id: true, planTier: true, updatedAt: true },
    orderBy: { id: 'asc' },
  }),
  contratos: await prisma.contratoLocal.findMany({
    where: { venueId: { in: venueIds } },
    select: { id: true, endedAt: true, updatedAt: true },
    orderBy: { id: 'asc' },
  }),
  filas: await prisma.venueFeature.findMany({ where: { venueId: { in: venueIds } }, select: { id: true, active: true, updatedAt: true } }),
  auditorias: await prisma.activityLog.count({ where: { venueId: { in: venueIds } } }),
  avisos: await prisma.avisoDelPlan.count({ where: { venueId: { in: venueIds } } }),
  grants: await prisma.capabilityGrant.count({ where: { venueId: { in: venueIds } } }),
})

describe('ola 9 · el conciliador del tier (tabla de Astra §5③)', () => {
  it('con la marca, copia PRO equivocada y sin cobertura → GRATIS; sólo la copia cambia', async () => {
    const venueId = await negocio('terminado')
    await copia(venueId, 'PRO')
    const antes = await foto([venueId])

    const r = await conciliarTiers()

    expect(await tier(venueId)).toBe('GRATIS')
    expect(r.reparados).toContain(venueId)
    const despues = await foto([venueId])
    expect([despues.contratos, despues.filas, despues.auditorias, despues.avisos]).toEqual([
      antes.contratos,
      antes.filas,
      antes.auditorias,
      antes.avisos,
    ])
  })

  it('copia GRATIS equivocada con un Pro clásico vigente → PRO', async () => {
    const venueId = await negocio('terminado')
    await filaClasica(venueId, 'PRO')
    await copia(venueId, 'GRATIS')

    await conciliarTiers()
    expect(await tier(venueId)).toBe('PRO')
  })

  it('el contrato local terminó hace meses y hay un Premium clásico vigente → PREMIUM (ningún escritor lo vuelve a tocar)', async () => {
    const venueId = await negocio('hace-meses')
    await filaClasica(venueId, 'PREMIUM')

    await conciliarTiers()
    expect(await tier(venueId)).toBe('PREMIUM')
  })

  it('un Básico vivo que no cubre el Pro viejo → GRATIS, y el Básico sigue con sus funciones', async () => {
    const venueId = await negocio('vivo')
    await copia(venueId, 'PRO')
    const antes = await foto([venueId])

    await conciliarTiers()

    expect(await tier(venueId)).toBe('GRATIS')
    const despues = await foto([venueId])
    expect(despues.contratos).toEqual(antes.contratos)
    expect(despues.contratos[0].endedAt).toBeNull()
    expect(despues.grants).toBe(antes.grants)
    expect(antes.grants).toBe(2)
  })

  it('la cobertura cambia a media página: manda el ganador de AHORA (releído bajo los candados), nunca el de la lectura', async () => {
    const venueId = await negocio('terminado')
    // A la hora de la lectura (hace 1 h) el Pro cubre; a la hora de reparar ya terminó (hace 30 min).
    await filaClasica(venueId, 'PRO', new Date(Date.now() - 30 * 60_000))
    await copia(venueId, 'PREMIUM')

    await conciliarTiers(new Date(Date.now() - 60 * 60_000))
    expect(await tier(venueId)).toBe('GRATIS')

    // Y si al reparar la copia ya quedó bien, no escribe.
    const otro = await negocio('terminado')
    await filaClasica(otro, 'PRO', new Date(Date.now() - 30 * 60_000))
    const antes = (await foto([otro])).venues
    const r = await conciliarTiers(new Date(Date.now() - 60 * 60_000))
    expect(r.reparados).not.toContain(otro)
    expect((await foto([otro])).venues).toEqual(antes)
  })

  it('un negocio sin la marca no se toca, aunque su copia no cuadre con su clásico', async () => {
    const venueId = await negocio()
    await filaClasica(venueId, 'PRO')
    await copia(venueId, 'GRATIS')
    const antes = (await foto([venueId])).venues

    const r = await conciliarTiers()
    expect((await foto([venueId])).venues).toEqual(antes)
    expect(r.reparados).not.toContain(venueId)
    expect(r.pendientes.map(p => p.venueId)).not.toContain(venueId)
  })

  it('la segunda pasada sin cambios: cero escrituras, cero auditorías, cero avisos, cero cortes', async () => {
    const a = await negocio('terminado')
    const b = await negocio('vivo')
    const c = await negocio('hace-meses')
    await filaClasica(c, 'PRO')
    await copia(a, 'PREMIUM')
    await conciliarTiers()
    const antes = await foto([a, b, c])
    expect(antes.venues.map(v => v.planTier).sort()).toEqual(['GRATIS', 'GRATIS', 'PRO'])

    const r = await conciliarTiers()
    expect(await foto([a, b, c])).toEqual(antes)
    for (const id of [a, b, c]) {
      expect(r.reparados).not.toContain(id)
      expect(r.pendientes.map(p => p.venueId)).not.toContain(id)
    }
  })

  it('varias páginas: con lote de 2 recorre a todos los marcados (en orden de id) y repara los de cada página', async () => {
    const negocios = [await negocio('terminado'), await negocio('terminado'), await negocio('terminado'), await negocio('vivo')]
    for (const id of negocios) await copia(id, 'PREMIUM')

    const r = await conciliarTiers(new Date(), { lote: 2 })

    for (const id of negocios) expect(await tier(id)).toBe('GRATIS')
    expect(r.revisados).toBeGreaterThanOrEqual(negocios.length)
    expect(r.reparados).toEqual(expect.arrayContaining(negocios))
  })

  it('candado del plan ocupado: se salta (pendiente), no frena a los demás y la siguiente pasada lo repara', async () => {
    const ocupado = await negocio('terminado')
    const libre = await negocio('terminado')
    await copia(ocupado, 'PRO')
    await copia(libre, 'PRO')

    let soltar!: () => void
    let tomado!: () => void
    const yaLoTiene = new Promise<void>(r => (tomado = r))
    const retenido = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${ocupado}`}))::text`
        tomado()
        await new Promise<void>(r => (soltar = r))
      },
      { timeout: 60_000 },
    )
    await yaLoTiene
    try {
      const r = await conciliarTiers()
      expect(r.pendientes).toContainEqual({ venueId: ocupado, motivo: 'CANDADO' })
      expect(await tier(ocupado)).toBe('PRO')
      expect(await tier(libre)).toBe('GRATIS')
    } finally {
      soltar()
      await retenido
    }

    await conciliarTiers()
    expect(await tier(ocupado)).toBe('GRATIS')
  })

  it('una lectura que se pasa de su tope no repara con datos incompletos: queda pendiente y se registra', async () => {
    const venueId = await negocio()
    await prisma.contratoLocal.createMany({
      data: Array.from({ length: 501 }, () => ({
        venueId,
        tipo: 'CORTESIA',
        ofertaNumero: OFERTA,
        ...BASICO,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 5 * DIA),
        inicioProcesadoEn: new Date(),
      })),
    })
    await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true, planTier: 'PRO' } })

    // Con páginas de 1, el tope del lote es el piso de 500 locales (ola 11): 501 lo pasan, también leyéndolo solo.
    const r = await conciliarTiers(new Date(), { lote: 1 })
    expect(r.pendientes).toContainEqual({ venueId, motivo: 'LECTURA_INCOMPLETA' })
    expect(await tier(venueId)).toBe('PRO')
  })

  it('se recupera de una falla: la reparación que truena queda pendiente, las demás siguen y la siguiente pasada la repara', async () => {
    const a = await negocio('terminado')
    const b = await negocio('terminado')
    await copia(a, 'PREMIUM')
    await copia(b, 'PREMIUM')

    // La primera transacción es la lectura de la página; la segunda, la primera reparación.
    const deVerdad = prisma.$transaction.bind(prisma)
    const espia = jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce(deVerdad as never)
      .mockImplementationOnce((() => Promise.reject(new Error('base caída'))) as never)
    const r = await conciliarTiers().finally(() => espia.mockRestore())
    expect(r.pendientes.filter(p => p.motivo === 'ERROR')).toHaveLength(1)

    await conciliarTiers()
    expect([await tier(a), await tier(b)]).toEqual(['GRATIS', 'GRATIS'])
  })
})

// Ola 10 (Codex b1d r10 #2): un contrato vivo cuya versión falta o no se puede interpretar no cuenta para el acceso (como siempre), pero
// el conciliador no repara con eso: la copia no baja a Gratis por un dato que no pudo leer.
describe('ola 10 · el conciliador no repara con un contrato vivo que no puede leer', () => {
  /** Un negocio marcado con la copia en PRO y una cortesía viva que nombra `ofertaNumero`. */
  async function conContratoVivo(ofertaNumero: number) {
    const venueId = await negocio()
    await prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'CORTESIA',
        ofertaNumero,
        ...BASICO,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 5 * DIA),
        inicioProcesadoEn: new Date(),
      },
    })
    await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    return venueId
  }
  const gritoDe = (venueId: string) =>
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('el contrato nombra un plan que su versión no trae'),
      expect.objectContaining({ venueId }),
    )

  it('la versión del contrato no existe: no escribe, queda pendiente y se grita', async () => {
    const venueId = await conContratoVivo(2_000_000_000 - (Number(stamp.slice(-6)) % 1_000_000))
    const antes = await foto([venueId])

    const r = await conciliarTiers()

    expect(r.pendientes).toContainEqual({ venueId, motivo: 'LECTURA_INCOMPLETA' })
    expect(r.reparados).not.toContain(venueId)
    expect(await foto([venueId])).toEqual(antes)
    gritoDe(venueId)
  })

  it('la versión existe pero su definición no se puede leer: no escribe, queda pendiente y se grita', async () => {
    const numero = OFERTA + 95_000
    const rota = await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: numero, definition: { schemaVersion: 2, basura: true }, createdById: 'o10-test' },
    })
    ids.rotas.push(rota.id)
    const venueId = await conContratoVivo(numero)
    const antes = await foto([venueId])

    const r = await conciliarTiers()

    expect(r.pendientes).toContainEqual({ venueId, motivo: 'LECTURA_INCOMPLETA' })
    expect(await foto([venueId])).toEqual(antes)
    gritoDe(venueId)
  })

  it('los demás negocios de la misma página sí se reparan', async () => {
    const roto = await conContratoVivo(2_000_000_000 - 1 - (Number(stamp.slice(-6)) % 1_000_000))
    const sano = await negocio('terminado')
    await copia(sano, 'PREMIUM')

    const r = await conciliarTiers()

    expect(r.reparados).toContain(sano)
    expect(await tier(sano)).toBe('GRATIS')
    expect(await tier(roto)).toBe('PRO')
  })

  // B4 P5 (ronda 1): los ilegibles del estado común se releen JUNTOS para el tier; uno por uno, sólo si ese lote no quedó completo.
  const VERSION_QUE_NO_EXISTE = 1_700_000_000 - (Number(stamp.slice(-6)) % 1_000_000)
  /** Una pasada sobre SÓLO estos negocios (la base trae los de las demás pruebas), y cuántas consultas del lector hizo. */
  async function pasadaDe(venueIds: string[]) {
    const pagina = await prisma.venue.findMany({
      where: { id: { in: venueIds } },
      select: { id: true, planTier: true },
      orderBy: { id: 'asc' },
      take: venueIds.length,
    })
    const espias: jest.SpyInstance[] = []
    const transacciones = enCadaCliente(db => {
      for (const tabla of [db.contratoLocal, db.hybridContract, db.venueFeature, db.planOfferVersion])
        espias.push(jest.spyOn(tabla as typeof db.contratoLocal, 'findMany'))
    })
    const venues = jest.spyOn(prisma.venue, 'findMany').mockImplementationOnce((async () => pagina) as never)
    try {
      const r = await conciliarTiers()
      return { r, consultas: espias.reduce((suma, e) => suma + e.mock.calls.length, 0) }
    } finally {
      for (const espia of [venues, transacciones, ...espias]) espia.mockRestore()
    }
  }
  /** Ilegible para la foto (un contrato FUTURO sin su versión), pero qué plan manda hoy sí se puede leer. */
  async function conFuturoIlegible() {
    const venueId = await negocio('vivo')
    await prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'PREPAGO',
        ofertaNumero: VERSION_QUE_NO_EXISTE,
        ...BASICO,
        startsAt: new Date(Date.now() + 5 * DIA),
        endsAt: new Date(Date.now() + 35 * DIA),
      },
    })
    await copia(venueId, 'PREMIUM')
    return venueId
  }
  /** En la siguiente `pasadaDe`, truena toda lectura que incluya a `venueId`, como con un dato corrupto; las demás van a la base. */
  function truenaAlLeer(venueId: string) {
    return enCadaCliente(db => {
      const deVerdad = db.contratoLocal.findMany.bind(db.contratoLocal)
      jest
        .spyOn(db.contratoLocal, 'findMany')
        .mockImplementation(((q: { where: { venueId: { in: string[] } } }) =>
          q.where.venueId.in.includes(venueId) ? Promise.reject(new Error('dato corrupto')) : deVerdad(q as never)) as never)
    })
  }

  it('muchos ilegibles en la página se releen juntos: las consultas no crecen con cuántos sean', async () => {
    const rotos: string[] = []
    for (let i = 0; i < 6; i++) rotos.push(await conContratoVivo(VERSION_QUE_NO_EXISTE))

    const conUno = await pasadaDe(rotos.slice(0, 1))
    const conSeis = await pasadaDe(rotos)

    expect(conUno.consultas).toBeGreaterThan(0)
    expect(conSeis.consultas).toBe(conUno.consultas)
    expect(conSeis.r.pendientes).toEqual(rotos.map(venueId => ({ venueId, motivo: 'LECTURA_INCOMPLETA' })))
  })

  it('si ese lote se pasa de un tope, se ven uno por uno: el que se pasa queda pendiente y el otro se repara', async () => {
    const pasado = await conContratoVivo(OFERTA)
    // El tope de un lote de dos es 1,000 locales: estos lo pasan solos.
    await prisma.contratoLocal.createMany({
      data: Array.from({ length: 1000 }, () => ({
        venueId: pasado,
        tipo: 'CORTESIA',
        ofertaNumero: OFERTA,
        ...BASICO,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 5 * DIA),
        inicioProcesadoEn: new Date(),
      })),
    })
    const futuro = await conFuturoIlegible()

    const { r } = await pasadaDe([pasado, futuro])
    expect(r).toMatchObject({ pendientes: [{ venueId: pasado, motivo: 'LECTURA_INCOMPLETA' }], reparados: [futuro] })
  })

  it('una relectura que truena queda pendiente con ERROR y no corta la pasada: los que siguen en la página se reparan', async () => {
    const [truena, futuro, sano] = [await negocio('terminado'), await conFuturoIlegible(), await negocio('terminado')]
    for (const id of [truena, sano]) await copia(id, 'PREMIUM')
    truenaAlLeer(truena)

    const { r } = await pasadaDe([truena, futuro, sano])

    expect(r).toMatchObject({ pendientes: [{ venueId: truena, motivo: 'ERROR' }], reparados: [futuro, sano] })
    expect([await tier(truena), await tier(futuro), await tier(sano)]).toEqual(['PREMIUM', 'GRATIS', 'GRATIS'])
  })

  it('si en la relectura lo que no contesta es la base, la pasada termina ahí y lo dice: nunca «pendiente» negocio por negocio', async () => {
    const [futuro, sano] = [await conFuturoIlegible(), await negocio('terminado')]
    await copia(sano, 'PREMIUM')
    // La lectura de la página va en su transacción; la relectura, fuera, y ahí la base ya no contesta.
    jest
      .spyOn(prisma.contratoLocal, 'findMany')
      .mockImplementation((() => Promise.reject(Object.assign(new Error('sin conexión'), { code: 'P1001' }))) as never)

    await expect(pasadaDe([futuro, sano])).rejects.toMatchObject({ code: 'P1001' })
    expect([await tier(futuro), await tier(sano)]).toEqual(['PREMIUM', 'PREMIUM'])
  })
})

// B4 (P5 T1): la misma pasada deja `FotoDelPlan`, lo que leen las listas y los envíos del equipo de Avoqado.
describe('B4 P5 · la foto del plan la escribe la pasada', () => {
  const fotoDelPlan = (venueId: string) => prisma.fotoDelPlan.findUnique({ where: { venueId } })
  const MINUTO = 60_000
  const VACIA = {
    nivel: null,
    planId: null,
    nombre: null,
    condicion: null,
    yaPago: false,
    cobroTipo: null,
    cobroPlanId: null,
    cobroNombre: null,
    cobroNivel: null,
    cobroIntervalo: null,
    cobroCents: null,
    cobroEstado: null,
  }
  const CORTESIA_BASICO = { ...VACIA, nivel: 'OTRO', planId: 'BASICO_2', nombre: 'Básico', condicion: 'CORTESIA' }

  it('una fila por negocio con la marca, con la hora de la lectura; sin la marca, ninguna; al borrar el negocio se va', async () => {
    const [vivo, terminado, sinMarca] = [await negocio('vivo'), await negocio('terminado'), await negocio()]
    const ahora = new Date()
    await conciliarTiers(ahora)
    expect(await fotoDelPlan(vivo)).toEqual({ venueId: vivo, leidaEn: ahora, legible: true, ...CORTESIA_BASICO })
    expect(await fotoDelPlan(terminado)).toEqual({ venueId: terminado, leidaEn: ahora, legible: true, ...VACIA })
    expect(await fotoDelPlan(sinMarca)).toBeNull()

    await prisma.capabilityGrant.deleteMany({ where: { venueId: vivo } })
    await prisma.contratoLocal.deleteMany({ where: { venueId: vivo } })
    await prisma.activityLog.deleteMany({ where: { venueId: vivo } })
    await prisma.venue.delete({ where: { id: vivo } })
    expect(await fotoDelPlan(vivo)).toBeNull()
  })

  it('dos pasadas sin cambios sólo mueven `leidaEn`; al terminar el contrato, la siguiente cambia lo demás', async () => {
    const venueId = await negocio('vivo')
    const t0 = new Date()
    await conciliarTiers(t0)
    const t1 = new Date(t0.getTime() + 5 * MINUTO)
    await conciliarTiers(t1)
    expect(await fotoDelPlan(venueId)).toEqual({ venueId, leidaEn: t1, legible: true, ...CORTESIA_BASICO })

    // Entra a sus 3 días sin que nadie escriba nada: la condición la mueve la fecha.
    const enGracia = new Date(Date.now() + 6 * DIA)
    await conciliarTiers(enGracia)
    expect(await fotoDelPlan(venueId)).toMatchObject({ leidaEn: enGracia, nivel: 'OTRO', condicion: 'POR_RENOVAR' })
    const despues = new Date(Date.now() + 9 * DIA)
    await conciliarTiers(despues)
    expect(await fotoDelPlan(venueId)).toEqual({ venueId, leidaEn: despues, legible: true, ...VACIA })
  })

  it('una pasada vieja que termina después no pisa a la nueva', async () => {
    const venueId = await negocio('vivo')
    const nueva = new Date()
    await conciliarTiers(nueva)
    const antes = await fotoDelPlan(venueId)
    // La vieja decidió hace 3 días, cuando su cortesía todavía no empezaba: la vería sin plan.
    await conciliarTiers(new Date(nueva.getTime() - 3 * DIA))
    expect(await fotoDelPlan(venueId)).toEqual(antes)
    expect(antes).toMatchObject({ leidaEn: nueva, planId: 'BASICO_2' })

    // Y cuatro a la vez (el job y quien la corre antes de mandar algo): ninguna falla y queda la que leyó al último.
    const horas = [1, 4, 2, 3].map(m => new Date(nueva.getTime() + m * MINUTO))
    const pasadas = await Promise.all(horas.map(h => conciliarTiers(h)))
    expect(pasadas.map(p => p.fotosSinGuardar)).toEqual([0, 0, 0, 0])
    expect(await fotoDelPlan(venueId)).toMatchObject({ leidaEn: horas[1], planId: 'BASICO_2' })
  })

  it('ilegible: sin fila previa nace ilegible; con una buena la vacía (el plan de ayer no se afirma) y al leerse otra vez regresa', async () => {
    const [nuevo, conocido] = [await negocio('vivo'), await negocio('vivo')]
    const versionQueNoExiste = { ofertaNumero: 1_900_000_000 - (Number(stamp.slice(-6)) % 1_000_000) }
    await prisma.contratoLocal.updateMany({ where: { venueId: nuevo }, data: versionQueNoExiste })
    const t0 = new Date()
    await conciliarTiers(t0)
    expect(await fotoDelPlan(nuevo)).toEqual({ venueId: nuevo, leidaEn: t0, legible: false, ...VACIA })
    expect(await fotoDelPlan(conocido)).toMatchObject({ legible: true, planId: 'BASICO_2' })

    await prisma.contratoLocal.updateMany({ where: { venueId: conocido }, data: versionQueNoExiste })
    const t1 = new Date(t0.getTime() + 5 * MINUTO)
    await conciliarTiers(t1)
    expect(await fotoDelPlan(conocido)).toEqual({ venueId: conocido, leidaEn: t1, legible: false, ...VACIA })

    await prisma.contratoLocal.updateMany({ where: { venueId: conocido }, data: { ofertaNumero: OFERTA } })
    const t2 = new Date(t0.getTime() + 10 * MINUTO)
    await conciliarTiers(t2)
    expect(await fotoDelPlan(conocido)).toEqual({ venueId: conocido, leidaEn: t2, legible: true, ...CORTESIA_BASICO })
  })

  it('un contrato FUTURO que no se puede leer deja la foto por confirmar, pero la copia del tier se repara igual que siempre', async () => {
    const venueId = await negocio('vivo')
    await prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'PREPAGO',
        ofertaNumero: 1_800_000_000 - (Number(stamp.slice(-6)) % 1_000_000),
        ...BASICO,
        startsAt: new Date(Date.now() + 5 * DIA),
        endsAt: new Date(Date.now() + 35 * DIA),
      },
    })
    await copia(venueId, 'PREMIUM')
    const r = await conciliarTiers()
    expect(r.reparados).toContain(venueId)
    expect(r.pendientes.map(p => p.venueId)).not.toContain(venueId)
    expect(await tier(venueId)).toBe('GRATIS')
    expect(await fotoDelPlan(venueId)).toMatchObject({ legible: false, planId: null })
  })

  it('un negocio borrado a media pasada no deja sin foto a los demás de su página', async () => {
    const venueId = await negocio('vivo')
    const espia = jest.spyOn(prisma.venue, 'findMany').mockImplementationOnce((async () => [
      { id: 'cborrado0000000000000000a', planTier: 'GRATIS' },
      { id: venueId, planTier: 'GRATIS' },
    ]) as never)
    const ahora = new Date()
    await conciliarTiers(ahora).finally(() => espia.mockRestore())
    expect(await fotoDelPlan(venueId)).toMatchObject({ leidaEn: ahora, legible: true })
    expect(await fotoDelPlan('cborrado0000000000000000a')).toBeNull()
  })

  it('si la foto no se puede guardar, el tier se repara igual, se grita y la pasada lo dice; la siguiente la escribe', async () => {
    const venueId = await negocio('terminado')
    await copia(venueId, 'PRO')
    const espia = jest.spyOn(prisma, '$executeRaw').mockImplementationOnce((() => Promise.reject(new Error('base caída'))) as never)
    const r = await conciliarTiers().finally(() => espia.mockRestore())
    expect(await tier(venueId)).toBe('GRATIS')
    expect(r.fotosSinGuardar).toBeGreaterThan(0)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no se guardó la foto del plan'), expect.anything())

    expect((await conciliarTiers()).fotosSinGuardar).toBe(0)
    expect(await fotoDelPlan(venueId)).toMatchObject({ legible: true, nivel: null })
  })
})

// Codex P5 r4 #1: la página se leía con la hora del INICIO de la pasada y en varias consultas sueltas. Un cambio de contrato en medio
// dejaba fuera al viejo (ya terminado) y al nuevo (empieza después de esa hora): «Gratis», legible, de quien nunca dejó de pagar.
describe('B4 P5 · cada página se lee en un solo instante, con la hora de ese instante', () => {
  const fotoDelPlan = (venueId: string) => prisma.fotoDelPlan.findUniqueOrThrow({ where: { venueId } })
  const prepago = (venueId: string, planId: 'BASICO_2' | 'PRO') =>
    prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId,
        tipo: 'PREPAGO',
        ofertaNumero: OFERTA,
        ...BASICO,
        planId,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 30 * DIA),
      }),
    )
  async function conPrepagoBasico() {
    const venueId = await negocio()
    const { id } = await prepago(venueId, 'BASICO_2')
    /** Lo que hace SOPORTE: termina el prepago de Básico y en el mismo momento empieza el de Pro. */
    const cambiarAPro = async () => {
      await prisma.$transaction(tx => terminarContratoLocal(tx, id, new Date()))
      await new Promise(r => setTimeout(r, 5)) // el nuevo empieza, sin duda, después de cualquier hora tomada antes del cambio
      await prepago(venueId, 'PRO')
    }
    return { venueId, cambiarAPro }
  }
  /** Corre `cambio` una vez, cuando la pasada ya empezó y tiene su página de negocios, pero todavía no lee sus planes. */
  function conLaPasadaEnMarcha(cambio: () => Promise<unknown>) {
    const deVerdad = prisma.venue.findMany.bind(prisma.venue)
    jest.spyOn(prisma.venue, 'findMany').mockImplementationOnce((async (q: never) => {
      const pagina = await deVerdad(q)
      await cambio()
      return pagina
    }) as never)
  }

  afterEach(() => jest.restoreAllMocks())

  it('🔴 cambia de un prepago a otro entre el inicio de la pasada y la lectura de su página: nunca «sin plan»', async () => {
    const { venueId, cambiarAPro } = await conPrepagoBasico()
    conLaPasadaEnMarcha(cambiarAPro)
    await conciliarTiers()
    expect(await fotoDelPlan(venueId)).toMatchObject({ legible: true, planId: 'PRO', yaPago: true })
  })

  it('🔴 cambia justo antes de la consulta que fija la foto de la base: la hora se toma después, y el nuevo ya empezó', async () => {
    const { venueId, cambiarAPro } = await conPrepagoBasico()
    let yaCambio = false
    enCadaCliente(db => {
      const deVerdad = db.$queryRaw.bind(db) as (...a: unknown[]) => Promise<unknown>
      jest.spyOn(db, '$queryRaw').mockImplementation((async (...a: unknown[]) => {
        if (!yaCambio) {
          yaCambio = true
          await cambiarAPro()
        }
        return deVerdad(...a)
      }) as never)
    })
    await conciliarTiers()
    expect(yaCambio).toBe(true)
    expect(await fotoDelPlan(venueId)).toMatchObject({ legible: true, planId: 'PRO', yaPago: true })
  })

  it('🔴 dos pasadas cruzadas: gana la que LEYÓ después, aunque haya empezado antes', async () => {
    const { venueId, cambiarAPro } = await conPrepagoBasico()
    conLaPasadaEnMarcha(async () => {
      await conciliarTiers()
      expect(await fotoDelPlan(venueId)).toMatchObject({ planId: 'BASICO_2' })
      await cambiarAPro()
    })
    await conciliarTiers()
    expect(await fotoDelPlan(venueId)).toMatchObject({ legible: true, planId: 'PRO' })
  })

  it('un dato que Postgres rechaza deja la transacción inservible: la página se lee como antes, y sólo ese negocio queda por confirmar', async () => {
    const [roto, sano] = [await negocio('vivo'), await negocio('vivo')]
    await conciliarTiers()
    const antes = await fotoDelPlan(sano)
    enCadaCliente(db => {
      const deVerdad = db.contratoLocal.findMany.bind(db.contratoLocal)
      jest
        .spyOn(db.contratoLocal, 'findMany')
        .mockImplementation(((q: { where: { venueId: { in: string[] } } }) =>
          q.where.venueId.in.includes(roto) ? db.$queryRaw`SELECT 1 / 0` : deVerdad(q as never)) as never)
    })
    const r = await conciliarTiers()
    expect(r.fotosSinGuardar).toBe(0)
    expect(await fotoDelPlan(roto)).toMatchObject({ legible: false, planId: null })
    const despues = await fotoDelPlan(sano)
    expect(despues).toMatchObject({ legible: true, planId: 'BASICO_2' })
    expect(despues.leidaEn.getTime()).toBeGreaterThan(antes.leidaEn.getTime())
  })
})

describe('ola 9 · regresiones de la Codex b1d r9', () => {
  it('r9 #1: el alta ya no pisa el tier de un negocio con la marca; y si algo lo pisa, el conciliador lo corrige', async () => {
    const venueId = await negocio('terminado')
    // La escritura del alta de hoy (condicionada): con la marca no escribe.
    const { count } = await prisma.venue.updateMany({ where: { id: venueId, conContratosNuevos: false }, data: { planTier: 'PRO' } })
    expect(count).toBe(0)
    expect(await tier(venueId)).toBe('GRATIS')

    // La de antes (sin condición): la copia queda mal hasta la siguiente pasada.
    await copia(venueId, 'PRO')
    await conciliarTiers()
    expect(await tier(venueId)).toBe('GRATIS')
  })

  it('r9 #2: un Pro clásico que se recuperó tras la limpieza de la cancelación deja PRO en la siguiente pasada', async () => {
    const venueId = await negocio('terminado')
    // La limpieza pasó con la fila suspendida (GRATIS) y luego el pago se recuperó sin que nadie recalculara la copia.
    await filaClasica(venueId, 'PRO')
    await copia(venueId, 'GRATIS')

    await conciliarTiers()
    expect(await tier(venueId)).toBe('PRO')
  })
})
