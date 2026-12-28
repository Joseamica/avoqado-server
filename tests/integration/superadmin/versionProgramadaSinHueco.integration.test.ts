/**
 * Programar un costo de proveedor o un plazo de depósito para una fecha futura NUNCA deja un instante sin versión
 * (hz:a2645786:D1).
 *
 * Ninguna alta le pone fin a la anterior: rige la más nueva que ya empezó (founder, 28-dic).
 *
 * Antes, `createProviderCostStructure` apagaba la vigente en cuanto se programaba la siguiente (los cobros se quedaban sin costo
 * hasta esa fecha), y las dos altas le ponían a la anterior un fin de «un día antes»: un día entero sin costo o sin plazo.
 *
 * Se mide con los LECTORES reales del cobro (`findActiveProviderCostStructure` / `findActiveSettlementConfig`). Las dos líneas
 * tienen la misma promesa, así que corren los mismos casos. `valor` es un número que dice qué versión rige (la tasa de débito en
 * centésimas, o los días del plazo).
 *
 * Contra base real: TEST_DATABASE_URL=postgresql://…/avoqado_<tarea>_test_<fecha> npx jest --selectProjects=integration \
 *   --runInBand --testPathPattern versionProgramadaSinHueco --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { findActiveProviderCostStructure } from '@/services/payments/transactionCost.service'
import { findActiveSettlementConfig, plazosDeHoy } from '@/services/payments/settlementCalculation.service'
import { getCostStructureAnalysis, guardarCostoDeLaCuenta } from '@/services/dashboard/cost-management.service'
import { inicioDeVigencia } from '@/utils/datetime'
import { autoCreateProviderCostStructure } from '@/services/superadmin/merchantAccount.service'
import * as costos from '@/services/superadmin/providerCostStructure.service'
import * as plazos from '@/services/superadmin/settlementConfiguration.service'

const llave = `programada-${randomUUID().slice(0, 8)}`
const DIA = 24 * 60 * 60 * 1000
const mas = (fecha: Date, ms: number) => new Date(fecha.getTime() + ms)
/** Como lo manda el panel: 'YYYY-MM-DD' ⇒ medianoche UTC. */
const enDias = (n: number) =>
  new Date(
    mas(new Date(), n * DIA)
      .toISOString()
      .slice(0, 10),
  )
const hoyDelPanel = () => new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
const SIEMPRE = new Date('2026-01-01T00:00:00Z')

let providerId: string
let cuentaId: string

beforeAll(async () => {
  const proveedor = await prisma.paymentProvider.create({
    data: { code: llave, name: 'Proveedor prueba', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  providerId = proveedor.id
  cuentaId = (await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: llave, credentialsEncrypted: {} } })).id
})

afterAll(async () => {
  if (!providerId || !cuentaId) return // si `beforeAll` falló, un filtro `undefined` borraría de toda la base
  await prisma.settlementConfiguration.deleteMany({ where: { merchantAccountId: cuentaId } })
  await prisma.providerCostStructure.deleteMany({ where: { merchantAccountId: cuentaId } })
  await prisma.merchantAccount.deleteMany({ where: { id: cuentaId } })
  await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
})

const tasas = (valor: number) => ({
  debitRate: valor / 100,
  creditRate: valor / 100,
  amexRate: valor / 100,
  internationalRate: valor / 100,
})
const plazo = (valor: number) => ({
  cardType: 'AMEX' as const,
  settlementDays: valor,
  settlementDayType: 'BUSINESS_DAYS' as const,
  cutoffTime: '23:00',
  cutoffTimezone: 'America/Mexico_City',
})

const lineas = [
  {
    nombre: 'costo del proveedor',
    limpiar: () => prisma.providerCostStructure.deleteMany({ where: { merchantAccountId: cuentaId } }),
    sembrar: (valor: number, effectiveFrom: Date, effectiveTo: Date | null = null) =>
      prisma.providerCostStructure.create({
        data: { providerId, merchantAccountId: cuentaId, ...tasas(valor), effectiveFrom, effectiveTo },
      }),
    crear: (valor: number, effectiveFrom: Date) =>
      costos.createProviderCostStructure({ merchantAccountId: cuentaId, ...tasas(valor), effectiveFrom }),
    /** Pasa las validaciones y truena al insertar. */
    crearQueTruena: (effectiveFrom: Date) =>
      costos.createProviderCostStructure({ merchantAccountId: cuentaId, ...tasas(9), effectiveFrom, fixedCostPerTransaction: 1e9 }),
    borrar: (id: string) => costos.deleteProviderCostStructure(id),
    mover: (id: string, effectiveFrom: Date) => costos.updateProviderCostStructure(id, { effectiveFrom }),
    ponerFin: (id: string, effectiveTo: Date) => costos.updateProviderCostStructure(id, { effectiveTo }),
    lista: async (conProgramados: boolean) =>
      (await costos.getProviderCostStructures(cuentaId, false, conProgramados)).map(c => Math.round(Number(c.debitRate) * 100)),
    valorEn: async (fecha: Date) => {
      const fila = await findActiveProviderCostStructure(cuentaId, fecha)
      return fila ? Math.round(Number(fila.debitRate) * 100) : null
    },
    filas: () => prisma.providerCostStructure.count({ where: { merchantAccountId: cuentaId } }),
    programadas: () =>
      prisma.providerCostStructure.findMany({ where: { merchantAccountId: cuentaId, active: true, effectiveFrom: { gt: new Date() } } }),
    apagar: (id: string): Promise<unknown> => costos.deactivateCostStructure(id),
  },
  {
    nombre: 'plazo de depósito',
    limpiar: () => prisma.settlementConfiguration.deleteMany({ where: { merchantAccountId: cuentaId } }),
    sembrar: (valor: number, effectiveFrom: Date, effectiveTo: Date | null = null) =>
      prisma.settlementConfiguration.create({ data: { merchantAccountId: cuentaId, ...plazo(valor), effectiveFrom, effectiveTo } }),
    crear: (valor: number, effectiveFrom: Date) =>
      plazos.createSettlementConfiguration({ merchantAccountId: cuentaId, ...plazo(valor), effectiveFrom }),
    crearQueTruena: (effectiveFrom: Date) =>
      plazos.createSettlementConfiguration({
        merchantAccountId: cuentaId,
        ...plazo(9),
        settlementDayType: 'NO_EXISTE' as any,
        effectiveFrom,
      }),
    borrar: (id: string) => plazos.deleteSettlementConfiguration(id),
    mover: (id: string, effectiveFrom: Date) => plazos.updateSettlementConfiguration(id, { effectiveFrom }),
    ponerFin: (id: string, effectiveTo: Date) => plazos.updateSettlementConfiguration(id, { effectiveTo }),
    lista: async (conProgramados: boolean) =>
      (await plazos.getSettlementConfigurations({ merchantAccountId: cuentaId }, false, conProgramados)).map(c => c.settlementDays),
    valorEn: async (fecha: Date) => (await findActiveSettlementConfig(cuentaId, 'AMEX', fecha))?.settlementDays ?? null,
    filas: () => prisma.settlementConfiguration.count({ where: { merchantAccountId: cuentaId } }),
    programadas: () =>
      prisma.settlementConfiguration.findMany({ where: { merchantAccountId: cuentaId, effectiveFrom: { gt: new Date() } } }),
    apagar: (id: string): Promise<unknown> => plazos.deleteSettlementConfiguration(id), // los plazos no se apagan: se borran
  },
]

describe.each(lineas)('$nombre: programar sin hueco', linea => {
  /** Qué rige alrededor de un cambio: un segundo antes, un ms antes, en el instante exacto y un segundo después. */
  const alrededorDe = async (dia: Date) => Promise.all([-1000, -1, 0, 1000].map(ms => linea.valorEn(mas(inicioDeVigencia(dia), ms))))

  beforeEach(async () => {
    await linea.limpiar()
    await linea.sembrar(1, SIEMPRE)
  })

  it('programar una futura: la de hoy rige hasta el último instante y la nueva desde el instante exacto', async () => {
    const inicio = enDias(10)
    await linea.crear(2, inicio)

    expect(await linea.valorEn(new Date())).toBe(1)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 2, 2])
    expect(await linea.valorEn(mas(inicio, 365 * DIA))).toBe(2)
  })

  it('crear una que empieza hoy reemplaza a la de hoy', async () => {
    const inicio = new Date()
    await linea.crear(2, inicio)

    expect(await linea.valorEn(inicio)).toBe(2)
    expect(await linea.valorEn(mas(inicio, 365 * DIA))).toBe(2)
  })

  it('repetir el alta de hoy con la misma fecha del panel avisa y deja rigiendo la que ya estaba (antes la apagaba y fallaba)', async () => {
    await linea.crear(2, hoyDelPanel())
    await expect(linea.crear(3, hoyDelPanel())).rejects.toThrow(/Ya hay un .* que empieza en esa fecha/)

    expect(await linea.valorEn(new Date())).toBe(2)
  })

  it('crear para hoy con la fecha del panel también reemplaza a la que se guardó hoy con hora', async () => {
    await linea.crear(2, new Date())
    await linea.crear(3, hoyDelPanel())

    expect(await linea.valorEn(new Date())).toBe(3)
  })

  it('crear para hoy no cancela la programada: entra en su fecha', async () => {
    const inicio = enDias(10)
    await linea.crear(2, inicio)
    await linea.crear(3, new Date())

    expect(await linea.valorEn(new Date())).toBe(3)
    expect(await alrededorDe(inicio)).toEqual([3, 3, 2, 2])
  })

  it('dos altas a la vez con la misma fecha: una queda y la otra lo dice', async () => {
    const inicio = enDias(10)
    const res = await Promise.allSettled([linea.crear(2, inicio), linea.crear(3, inicio)])

    expect(res.filter(r => r.status === 'rejected').map(r => (r as PromiseRejectedResult).reason.message)).toEqual([
      expect.stringMatching(/Ya hay un .* que empieza en esa fecha/),
    ])
    expect(await linea.filas()).toBe(2)
  })

  it('volver a programar la misma fecha se rechaza y lo dice, sin cambiar nada', async () => {
    const inicio = enDias(10)
    await linea.crear(2, inicio)
    await expect(linea.crear(3, inicio)).rejects.toThrow(/Ya hay un .* que empieza en esa fecha/)

    expect(await alrededorDe(inicio)).toEqual([1, 1, 2, 2])
    expect(await linea.filas()).toBe(2)
  })

  // Codex r1 de esta tarjeta: lo que se rompía al ir escribiendo fechas de fin en las vecinas.
  it('Codex r1 #3, r4 #3, r5 #1 y #4: ninguna versión lleva fecha de fin, ni la programada ni la que rige', async () => {
    const { id } = await linea.crear(2, enDias(10))
    await expect(linea.ponerFin(id, enDias(20))).rejects.toThrow(/no lleva fecha de fin/)
    const hoy = await linea.crear(3, new Date())
    await expect(linea.ponerFin(hoy.id, enDias(5))).rejects.toThrow(/no lleva fecha de fin/)

    expect(await alrededorDe(enDias(10))).toEqual([3, 3, 2, 2])
    expect(await linea.valorEn(enDias(25))).toBe(2)
  })

  it('programar, cambiar hoy, mover y quitar en cualquier orden: siempre rige la más nueva que ya empezó', async () => {
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n // la misma serie en cada corrida
    const dias = [3, 6, 9, 12, 15].map(enDias)
    const instantes = [...dias.flatMap(d => [mas(inicioDeVigencia(d), -1), inicioDeVigencia(d)]), enDias(40)]
    for (let serie = 0; serie < 40; serie++) {
      await linea.limpiar()
      const primera = await linea.sembrar(1, SIEMPRE)
      // El modelo no sabe de fechas de fin: qué versiones existen y desde cuándo.
      let modelo = [{ id: primera.id, desde: SIEMPRE, valor: 1 }]
      const debeRegir = (en: Date) =>
        modelo.filter(v => v.desde <= en).sort((a, b) => b.desde.getTime() - a.desde.getTime())[0]?.valor ?? null
      const pasos: string[] = []
      for (let paso = 0; paso < 8; paso++) {
        const programadas = await linea.programadas()
        const una = programadas[azar(programadas.length || 1)]
        const dia = dias[azar(dias.length)]
        const accion = una ? azar(7) : azar(3)
        const valor = paso + 2
        pasos.push(`${accion} ${una?.effectiveFrom.toISOString().slice(0, 10)} ${dia.toISOString().slice(0, 10)}`)
        const alta = (desde: Date) =>
          linea.crear(valor, desde).then(f => void modelo.push({ id: f.id, desde: inicioDeVigencia(desde), valor }))
        const quitarUna = () => void (modelo = modelo.filter(v => v.id !== una.id))
        const hacer = [
          () => alta(dia),
          () => alta(dia),
          () => alta(new Date()),
          () => linea.mover(una.id, dia).then(() => void (modelo.find(v => v.id === una.id)!.desde = inicioDeVigencia(dia))),
          () => linea.borrar(una.id).then(quitarUna),
          () => linea.apagar(una.id).then(quitarUna),
          // Quitar la que rige deja la cuenta sin ninguna hasta la siguiente: no revive una vieja.
          async () => {
            const ahora = new Date()
            const rige = modelo.filter(v => v.desde <= ahora).sort((a, b) => b.desde.getTime() - a.desde.getTime())[0]
            if (rige) await linea.apagar(rige.id)
            modelo = modelo.filter(v => v.desde > ahora)
          },
        ][accion]
        await hacer().catch(error => {
          if (!/Ya hay un/.test(error.message)) throw error
        })
        const todos = [new Date(), ...instantes]
        const reales = await Promise.all(todos.map(linea.valorEn))
        const mal = reales.findIndex((v, k) => v !== debeRegir(todos[k]))
        if (mal >= 0) {
          throw new Error(`En ${todos[mal].toISOString()} rige ${reales[mal]} y debía ${debeRegir(todos[mal])}, tras: ${pasos.join(' · ')}`)
        }
      }
    }
  }, 180_000)

  it('la que ya rige no se puede retrasar, y cambiarle otra cosa el mismo día conserva su instante', async () => {
    const { id, effectiveFrom } = await linea.crear(2, new Date())
    await expect(linea.mover(id, enDias(5))).rejects.toThrow(/ya rige: no se puede retrasar/)
    const igual = await linea.mover(id, new Date(effectiveFrom.toISOString().slice(0, 10)))

    expect(igual.effectiveFrom).toEqual(effectiveFrom)
    expect(await linea.valorEn(new Date())).toBe(2)
  })

  it('ponerle una fecha en la que otra le seguiría ganando se rechaza y lo dice', async () => {
    await linea.sembrar(2, mas(new Date(), -5 * DIA))
    const { id } = await linea.crear(3, enDias(10))
    await expect(linea.mover(id, mas(new Date(), -8 * DIA))).rejects.toThrow(/empezó el .* y seguiría rigiendo/)

    expect(await alrededorDe(enDias(10))).toEqual([2, 2, 3, 3])
  })

  it('corregir desde una pantalla vieja la que ya fue reemplazada se rechaza', async () => {
    const vieja = await linea.sembrar(2, mas(new Date(), -5 * DIA))
    await linea.crear(3, new Date())
    await expect(linea.mover(vieja.id, mas(new Date(), -6 * DIA))).rejects.toThrow(/ya no es el que rige/)
  })

  it('una programada que se quitó deja libre su fecha, para programar y para mover', async () => {
    const primera = await linea.crear(2, enDias(10))
    await linea.apagar(primera.id)
    const segunda = await linea.crear(3, enDias(10))
    await linea.apagar(segunda.id)
    const { id } = await linea.crear(4, enDias(20))
    await linea.mover(id, enDias(10))

    expect(await alrededorDe(enDias(10))).toEqual([1, 1, 4, 4])
  })

  it('Codex r5 #9: mover una al día que otra ocupa a medianoche UTC se rechaza', async () => {
    const dia = new Date(enDias(10).toISOString().slice(0, 10))
    await linea.sembrar(2, dia)
    const { id } = await linea.crear(3, enDias(20))
    await expect(linea.mover(id, dia)).rejects.toThrow(/Ya hay un/)
  })

  it('Codex r5 y r6 #8: una programada con hora (alta hecha desde Cancún) que se corrige a un día ocupado se rechaza', async () => {
    const dia = new Date(enDias(10).toISOString().slice(0, 10))
    const { id } = await linea.sembrar(2, mas(dia, 5 * 3_600_000)) // 0:00 de Cancún: todavía la víspera en CDMX
    await linea.crear(4, dia)
    await expect(linea.mover(id, dia)).rejects.toThrow(/Ya hay un/)
    await linea.borrar((await linea.programadas()).find(p => p.id !== id)!.id)
    await linea.mover(id, dia)

    expect(await alrededorDe(dia)).toEqual([1, 1, 2, 2])
  })

  it('corregir desde qué día aplicó la que rige: los días de antes son de la anterior', async () => {
    const { id } = await linea.sembrar(2, mas(new Date(), -20 * DIA))
    await linea.mover(id, mas(new Date(), -5 * DIA))

    expect(await linea.valorEn(mas(new Date(), -10 * DIA))).toBe(1)
    expect(await linea.valorEn(new Date())).toBe(2)
  })

  it('mover una programada al día de otra se rechaza', async () => {
    await linea.crear(2, enDias(10))
    const { id } = await linea.crear(3, enDias(20))
    await expect(linea.mover(id, enDias(10))).rejects.toThrow(/Ya hay un/)
  })

  it('la lista de siempre manda sólo la que rige; con las programadas, todas', async () => {
    await linea.crear(2, new Date())
    await linea.crear(3, enDias(10))

    expect(await linea.lista(false)).toEqual([2])
    expect(await linea.lista(true)).toEqual([3, 2, 1])
  })

  it('dos personas programan a la vez, o una quita mientras otra programa: tampoco falta', async () => {
    const [primera, segunda] = [enDias(10), enDias(20)]
    const [{ id }] = await Promise.all([linea.crear(3, segunda), linea.crear(2, primera)])
    await Promise.all([linea.borrar(id), linea.crear(4, enDias(15))])

    for (const fecha of [primera, enDias(15), segunda]) expect(await alrededorDe(fecha)).not.toContain(null)
    expect(await linea.valorEn(new Date())).toBe(1)
  })

  it('si la nueva no se puede guardar, no cambia nada', async () => {
    const inicio = enDias(10)
    await expect(linea.crearQueTruena(inicio)).rejects.toThrow()

    expect(await linea.valorEn(new Date())).toBe(1)
    expect(await linea.valorEn(mas(inicio, DIA))).toBe(1)
  })

  it('borrar la programada le regresa su tramo a la de hoy', async () => {
    const inicio = enDias(10)
    const { id } = await linea.crear(2, inicio)
    await linea.borrar(id)

    expect(await alrededorDe(inicio)).toEqual([1, 1, 1, 1])
  })

  it('mover la fecha de la programada: la de hoy rige hasta la fecha nueva', async () => {
    const [antes, inicio, despues] = [enDias(5), enDias(10), enDias(20)]
    const { id } = await linea.crear(2, inicio)

    await linea.mover(id, despues)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 1, 1])
    expect(await alrededorDe(despues)).toEqual([1, 1, 2, 2])

    await linea.mover(id, antes)
    expect(await alrededorDe(antes)).toEqual([1, 1, 2, 2])
  })
})

describe('costo del proveedor: activos', () => {
  beforeEach(async () => {
    await lineas[0].limpiar()
    await lineas[0].sembrar(1, SIEMPRE)
  })

  it('desactivar la programada le regresa su tramo al costo de hoy', async () => {
    const inicio = enDias(10)
    const { id } = await lineas[0].crear(2, inicio)
    await costos.deactivateCostStructure(id)

    expect(await lineas[0].valorEn(new Date())).toBe(1)
    expect(await lineas[0].valorEn(mas(inicio, DIA))).toBe(1)
  })

  it('apagar la programada al editarla (`active: false`) también', async () => {
    const inicio = enDias(10)
    const { id } = await lineas[0].crear(2, inicio)
    await costos.updateProviderCostStructure(id, { active: false })

    expect(await lineas[0].valorEn(mas(inicio, DIA))).toBe(1)
  })

  it('el análisis enseña el que rige, no el programado, y ninguno si ya no rige ninguno', async () => {
    const enElAnalisis = async () =>
      (await getCostStructureAnalysis()).flatMap(p => p.merchantAccounts).find(m => m.id === cuentaId)?.currentCosts.debitRate
    await lineas[0].crear(3, enDias(10))
    expect(await enElAnalisis()).toBe(0.01)
    const [{ id }] = await costos.getProviderCostStructures(cuentaId)
    await costos.deactivateCostStructure(id)
    expect(await enElAnalisis()).toBeUndefined()
  })

  it('el alta con un costo sólo programado crea el de hoy y el programado se queda; con uno vigente no crea nada', async () => {
    await lineas[0].limpiar()
    await lineas[0].crear(5, enDias(10))
    const alta = () => autoCreateProviderCostStructure(cuentaId, providerId, { venueType: 'RESTAURANT' })
    const creados = (await Promise.all([alta(), alta()])).filter(Boolean)

    expect(creados).toHaveLength(1)
    expect(await lineas[0].valorEn(new Date())).not.toBeNull()
    expect(await lineas[0].valorEn(enDias(11))).toBe(5)
  })

  it('desactivar el costo que ya rige lo apaga, como siempre', async () => {
    const { id } = await lineas[0].crear(2, new Date())
    await costos.deactivateCostStructure(id)

    expect(await lineas[0].valorEn(new Date())).toBeNull()
  })

  it.each([
    ['desactivarlo', (id: string) => costos.deactivateCostStructure(id)],
    ['editarlo con `active: false`', (id: string) => costos.updateProviderCostStructure(id, { active: false })],
  ])('Codex r1 #7 y r3 #5: %s, si entró por estar programado, no revive el que reemplazó y deja configurar otro', async (_, apagar) => {
    const febrero = await lineas[0].sembrar(2, mas(new Date(), -DIA))
    await apagar(febrero.id)

    expect(await lineas[0].valorEn(new Date())).toBeNull()
    expect(await autoCreateProviderCostStructure(cuentaId, providerId, { venueType: 'RESTAURANT' })).not.toBeNull()
  })

  it('Codex r3 #1: desactivar uno que ya venció no apaga el que rige', async () => {
    const vencido = await lineas[0].sembrar(2, mas(new Date(), -5 * DIA), mas(new Date(), -DIA))
    await costos.deactivateCostStructure(vencido.id)

    expect(await lineas[0].valorEn(new Date())).toBe(1)
  })

  it('Codex r3 #4: la tarjeta del panel no reescribe la de hoy si otra ya la reemplazó', async () => {
    const hoy = hoyDelPanel()
    await lineas[0].crear(2, hoy)
    await lineas[0].sembrar(3, mas(new Date(), -1000)) // una con hora, que ya entró
    await expect(
      guardarCostoDeLaCuenta({ merchantAccountId: cuentaId, providerId, ...tasas(4), effectiveFrom: hoy.toISOString().slice(0, 10) }),
    ).rejects.toMatchObject({ code: 'VERSION_QUE_YA_RIGIO' })

    expect(await lineas[0].valorEn(new Date())).toBe(3)
  })

  it('apagar y volver a prender el que rige lo regresa, como siempre', async () => {
    const [fila] = await prisma.providerCostStructure.findMany({ where: { merchantAccountId: cuentaId } })
    await costos.updateProviderCostStructure(fila.id, { active: false })
    expect(await lineas[0].valorEn(new Date())).toBeNull()
    await costos.updateProviderCostStructure(fila.id, { active: true })

    expect(await lineas[0].valorEn(new Date())).toBe(1)
  })

  it('apagar uno que ya fue reemplazado no toca el que rige', async () => {
    const [viejo] = await prisma.providerCostStructure.findMany({ where: { merchantAccountId: cuentaId } })
    await lineas[0].sembrar(2, mas(new Date(), -DIA))
    await costos.deactivateCostStructure(viejo.id)

    expect(await lineas[0].valorEn(new Date())).toBe(2)
  })

  it('Codex r5 #2: apagar el de hoy y dar de alta otro con la misma fecha avisa y no cambia nada', async () => {
    const hoy = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    const { id } = await lineas[0].crear(2, hoy)
    await lineas[0].apagar(id)
    await expect(lineas[0].crear(3, hoy)).rejects.toThrow(/Ya hay un costo/)
    expect(await lineas[0].valorEn(new Date())).toBeNull()
  })

  it('Codex r5 #3: un costo apagado que ya se usó en un cobro no se borra para reusar su fecha', async () => {
    const org = await prisma.organization.create({ data: { name: llave, email: `${llave}@prueba.mx`, phone: '5500000000' } })
    const venue = await prisma.venue.create({ data: { organizationId: org.id, name: llave, slug: llave } })
    const usado = await lineas[0].crear(2, enDias(10))
    await lineas[0].apagar(usado.id)
    const order = await prisma.order.create({
      data: { venueId: venue.id, orderNumber: llave, subtotal: 100, taxAmount: 0, total: 100 },
    })
    const payment = await prisma.payment.create({
      data: {
        venueId: venue.id,
        orderId: order.id,
        amount: 100,
        method: 'CREDIT_CARD',
        splitType: 'FULLPAYMENT',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 100,
      },
    })
    await prisma.transactionCost.create({
      data: {
        paymentId: payment.id,
        merchantAccountId: cuentaId,
        providerCostStructureId: usado.id,
        transactionType: 'CREDIT',
        amount: 100,
        providerRate: 0.02,
        providerCostAmount: 2,
        venueRate: 0.03,
        venueChargeAmount: 3,
        grossProfit: 1,
        profitMargin: 0.33,
      },
    })
    await expect(lineas[0].crear(3, enDias(10))).rejects.toThrow(/Ya hay un costo/)
    expect(await prisma.providerCostStructure.count({ where: { id: usado.id } })).toBe(1)

    await prisma.payment.deleteMany({ where: { id: payment.id } })
    await prisma.order.deleteMany({ where: { id: order.id } })
    await prisma.venue.deleteMany({ where: { id: venue.id } })
    await prisma.organization.deleteMany({ where: { id: org.id } })
  })

  it('Codex r5 #10: sin ninguno que rija, la lista no enseña uno vencido', async () => {
    await lineas[0].limpiar()
    await lineas[0].sembrar(1, SIEMPRE, mas(new Date(), -DIA))
    expect(await lineas[0].lista(false)).toEqual([])
  })

  it('Codex r2 #1: repetir la baja de una programada ya cancelada no apaga el que rige cuando pasa su fecha', async () => {
    const ayer = await lineas[0].sembrar(2, mas(new Date(), -DIA))
    await prisma.providerCostStructure.update({ where: { id: ayer.id }, data: { active: false } })
    await expect(costos.updateProviderCostStructure(ayer.id, { active: false })).rejects.toThrow(/ya no es el que rige/)

    expect(await lineas[0].valorEn(new Date())).toBe(1)
  })
})

describe('plazo de depósito: filas que ya existen', () => {
  const plazoLinea = lineas[1]
  const HACE_CINCO = mas(new Date(), -5 * DIA)
  beforeEach(() => plazoLinea.limpiar())

  it('cambiarlo hoy no le quita su plazo a los cobros de ayer', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    const inicio = new Date()
    await plazoLinea.crear(2, inicio)

    expect(await plazoLinea.valorEn(mas(inicio, -DIA / 2))).toBe(1)
    expect(await plazoLinea.valorEn(mas(inicio, -1))).toBe(1)
    expect(await plazoLinea.valorEn(inicio)).toBe(2)
  })

  it('varias abiertas a la vez (las altas que no cierran la anterior): el cambio de hoy es el que rige', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.sembrar(2, mas(SIEMPRE, DIA))
    await plazoLinea.crear(3, new Date())

    expect(await plazoLinea.valorEn(new Date())).toBe(3)
  })

  it('Codex #4: editar sólo la nota de una programada que nunca iba a regir no la revive', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.sembrar(2, enDias(10))
    const muerta = await plazoLinea.sembrar(5, enDias(20), mas(enDias(10), -DIA))
    await plazos.updateSettlementConfiguration(muerta.id, { notes: 'sólo la nota' })

    expect(await plazoLinea.valorEn(enDias(25))).toBe(2)
  })

  it.each([
    ['con fecha de fin', enDias(20)],
    ['abierto', null],
  ])('Codex r2 #2 y r3 #3: uno con fecha pasada no toca a otro posterior %s: avisa que ése seguiría rigiendo', async (_, fin) => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.sembrar(3, mas(new Date(), -5 * DIA), fin)
    await expect(plazoLinea.crear(5, mas(new Date(), -10 * DIA))).rejects.toThrow(/Otro plazo empezó el .* y seguiría rigiendo/)

    expect(await plazoLinea.valorEn(new Date())).toBe(3)
  })

  it('Codex #5: repetir el alta de una fecha pasada no quita el que ya rige', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.sembrar(3, mas(new Date(), -DIA))
    await expect(plazoLinea.crear(1, SIEMPRE)).rejects.toThrow(/Ya hay un plazo/)

    expect(await plazoLinea.valorEn(new Date())).toBe(3)
  })

  it('Codex #8: «el plazo de hoy» que enseñan las pantallas es el que usa el cobro, no el programado', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.crear(5, enDias(10))
    await plazoLinea.crear(2, new Date())

    expect(await plazosDeHoy([cuentaId])).toEqual([
      { merchantAccountId: cuentaId, cardType: 'AMEX', settlementDays: 2, settlementDayType: 'BUSINESS_DAYS' },
    ])
  })

  it('una programada que el error viejo dejó muerta (termina antes de empezar) no le pone fin a la nueva', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.sembrar(2, enDias(20), mas(new Date(), -DIA))
    await plazoLinea.crear(3, new Date())

    expect(await plazoLinea.valorEn(enDias(30))).toBe(3)
  })

  it('Codex r5 #6: borrar el que rige no le pone el plazo viejo a los cobros que él ya cubrió', async () => {
    await plazoLinea.sembrar(1, SIEMPRE)
    const { id } = await plazoLinea.sembrar(5, mas(new Date(), -15 * DIA))
    await plazoLinea.borrar(id)

    expect(await plazoLinea.valorEn(mas(new Date(), -10 * DIA))).toBeNull()
    expect(await plazoLinea.valorEn(new Date())).toBeNull()
    expect(await plazoLinea.valorEn(mas(new Date(), -16 * DIA))).toBe(1)
  })

  it.each([
    ['otra posterior seguiría rigiendo', mas(HACE_CINCO, -5 * DIA), /Otro plazo empezó/],
    ['esa fecha ya está ocupada', HACE_CINCO, /Ya hay un plazo/],
  ])('Codex r5 #7: las cinco tarjetas de una vez, si en una %s no se guarda ninguna', async (_, desde, texto) => {
    await prisma.settlementConfiguration.create({
      data: { merchantAccountId: cuentaId, ...plazo(1), cardType: 'DEBIT', effectiveFrom: HACE_CINCO },
    })
    const cinco = (['CREDIT', 'DEBIT', 'AMEX', 'INTERNATIONAL', 'OTHER'] as const).map(cardType => ({ ...plazo(3), cardType }))
    await expect(plazos.bulkCreateSettlementConfigurations(cuentaId, cinco, desde)).rejects.toThrow(texto)

    expect(await plazoLinea.filas()).toBe(1)
  })

  it('cambiar el plazo de una tarjeta no toca el de las demás', async () => {
    const debito = await prisma.settlementConfiguration.create({
      data: { merchantAccountId: cuentaId, ...plazo(1), cardType: 'DEBIT', effectiveFrom: SIEMPRE },
    })
    await plazoLinea.sembrar(1, SIEMPRE)
    await plazoLinea.crear(2, new Date())

    expect(await prisma.settlementConfiguration.findUnique({ where: { id: debito.id } })).toEqual(debito)
  })
})
