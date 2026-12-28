/** hz:39ee10e9:D9 · `payroll_run`: a quién se le calcula, cuánto y qué queda en la contabilidad, dicho antes del «sí». */
import { registerAccountingTools } from '@/mcp/tools/accounting'
import { seedDefaultMappings } from '@/services/fiscal/accountMapping.service'
import { seedBaseChart } from '@/services/fiscal/chartOfAccounts.service'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente, porDentro } from './_mundo'

const mundo = mundoDelAsistente('nomina', registerAccountingTools)
const rfc = `NOM${Date.now().toString(36).slice(-8).toUpperCase()}0`

beforeAll(async () => {
  const { venueId } = mundo.m
  await prisma.venue.update({ where: { id: venueId }, data: { rfc } })
  await seedBaseChart(venueId, { staffId: null })
  await seedDefaultMappings(venueId, { staffId: null })
})
const borrar = async () => {
  const where = { organizationId: mundo.m.orgId }
  await prisma.payrollRun.deleteMany({ where })
  await prisma.journalEntry.deleteMany({ where })
  await prisma.employee.deleteMany({ where })
  await prisma.fiscalEmisor.deleteMany({ where: { venueId: mundo.m.venueId } })
  await prisma.accountingPeriodLock.deleteMany({ where })
}
afterEach(borrar)

const corrida = (deLaCorrida: Record<string, unknown>) => ({
  ok: true,
  polizaPosteada: true,
  nota: 'ESTIMACIÓN — el ISN usa la tasa estatal configurada en el emisor (0 si no la pusiste). Falta el cálculo fino del IMSS con el salario base de cotización y timbrar los recibos de nómina. Confírmalo con tu nominista.',
  ...deLaCorrida,
})
const persona = (nombre: string, pesos: number, periodicidadPago: 'MENSUAL' | 'QUINCENAL' | 'SEMANAL' = 'MENSUAL') =>
  prisma.employee.create({
    data: {
      organizationId: mundo.m.orgId,
      rfc,
      nombre,
      rfcEmpleado: `XX${Math.random().toString(36).slice(2, 13).toUpperCase()}`,
      salarioMensualBrutoCents: pesos * 100,
      periodicidadPago,
    },
  })
const pedir = (args: Record<string, unknown> = {}) => ({ venueId: mundo.m.venueId, fechaPago: '2026-07-31', period: '2026-07', ...args })
const correr = (args: Record<string, unknown> = {}) => mundo.c.call('payroll_run', pedir(args))
const si = (v: Record<string, any>) =>
  mundo.c.call('payroll_run', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })

const interno = (): NonNullable<Caso['interno']> => ({
  'PayrollLine.rfcEmpleado': 'el RFC de esa misma persona',
  ...porDentro('JournalEntry', ['type', 'source', 'concept', 'idempotencyKey'], 'cómo se reconoce la póliza de la nómina que se dijo'),
  JournalLine: 'los mismos importes, cada uno en su cuenta contable',
  'PayrollRun.status': ['POSTED', 'corrida y con su póliza, como se dijo'],
  'PayrollRun.createdById': [mundo.m.owner, 'quien la corre es quien confirma'],
  'JournalEntry.createdById': [mundo.m.owner, 'quien la corre es quien confirma'],
})
const FINAL = 'Es una estimación, el cálculo definitivo lo hace tu nominista, y ya corrida no se vuelve a calcular.'
const POLIZA = 'Se registra su póliza contable. Aquí no se le paga a nadie ni se timbran recibos.'
const c = (pesos: number) => Math.round(pesos * 100)
type Linea = { nombre: string; percepciones: number; subsidio: number; isrRetenido: number; imssObrero: number; neto: number }
const linea = (l: Linea): Efecto => ({
  tabla: 'PayrollLine',
  es: { nombre: l.nombre },
  a: {
    totalPercepcionesCents: c(l.percepciones),
    percepcionGravadaCents: c(l.percepciones),
    subsidioCents: c(l.subsidio),
    isrCents: c(l.isrRetenido),
    imssObreroCents: c(l.imssObrero),
    netoCents: c(l.neto),
  },
})
const poliza = (total: number, fecha: string): Efecto => ({
  tabla: 'JournalEntry',
  es: { organizationId: mundo.m.orgId },
  a: { rfc, date: fecha, totalDebitCents: c(total), totalCreditCents: c(total) },
})
const conocidos = async () => {
  const cuentas = await prisma.ledgerAccount.findMany({ where: { organizationId: mundo.m.orgId } })
  const personas = await prisma.employee.findMany({ where: { organizationId: mundo.m.orgId } })
  // 1 y 30: el folio de la póliza y los días por omisión del renglón, iguales en todas.
  return [1, 30, mundo.m.venueId, mundo.m.owner, mundo.m.orgId, ...cuentas.map(x => x.id), ...personas.map(x => x.id)]
}
const ANA: Linea = { nombre: 'Ana Prueba', percepciones: 20000, subsidio: 0, isrRetenido: 2383.65, imssObrero: 475, neto: 17141.35 }
const BETO: Linea = { nombre: 'Beto Prueba', percepciones: 9000, subsidio: 535.65, isrRetenido: 84.57, imssObrero: 213.75, neto: 8701.68 }

ensena('payroll_run', 'mensual', ['venueId', 'fechaPago', 'period', 'periodicidad=MENSUAL'], async () => {
  await persona('Ana Prueba', 20000)
  await persona('Beto Prueba', 9000)
  await persona('Caro Prueba', 9000, 'SEMANAL') // no es de esta nómina
  return {
    c: mundo.c,
    interno: interno(),
    conocidos: await conocidos(),
    pedir: pedir({ periodicidad: 'MENSUAL' }),
    mensaje: [
      {
        dice: `Se corre la nómina mensual de julio de 2026, con fecha de pago 31 de julio de 2026, para 2 personas de tu RFC ${rfc}: Ana Prueba ($17,141.35) y Beto Prueba ($8,701.68).`,
        guarda: [
          { tabla: 'PayrollRun', es: { rfc }, a: { period: '2026-07', fechaPago: '2026-07-31T12:00:00', empleados: 2, posted: true } },
          linea(ANA),
          linea(BETO),
        ],
      },
      {
        dice: 'Son $29,000.00 de sueldos, menos $2,468.22 de ISR (ya con $535.65 de subsidio para el empleo) y $688.75 del IMSS: quedan $25,843.03 a pagar.',
        guarda: {
          tabla: 'PayrollRun',
          es: { rfc },
          a: {
            totalPercepcionesCents: 2900000,
            totalIsrCents: 246822,
            totalSubsidioCents: 53565,
            totalImssObreroCents: 68875,
            totalNetoCents: 2584303,
          },
        },
      },
      { dice: POLIZA, guarda: poliza(29000, '2026-07-31T12:00:00') },
      { dice: FINAL, regla: 'una corrida por periodo: el caso «ya corrida»' },
    ],
    datos: {
      preview: {
        periodo: '2026-07',
        fechaPago: '2026-07-31',
        periodicidad: 'MENSUAL',
        rfc,
        empleados: 2,
        personas: [ANA, BETO],
        percepciones: 29000,
        subsidio: 535.65,
        isrRetenido: 2468.22,
        imssObrero: 688.75,
        neto: 25843.03,
        isn: 0,
      },
    },
    contesta: corrida({
      yaExistia: false,
      empleados: 2,
      percepciones: 29000,
      isrRetenido: 2468.22,
      imssObrero: 688.75,
      neto: 25843.03,
      isn: 0,
    }),
  }
})

ensena('payroll_run', 'quincenal, con impuesto sobre nómina', ['venueId', 'fechaPago', 'period', 'periodicidad=QUINCENAL'], async () => {
  await prisma.fiscalEmisor.create({
    data: { venueId: mundo.m.venueId, rfc, legalName: 'Prueba', regimenFiscal: '601', lugarExpedicion: '01000', isnRate: 0.03 },
  })
  await persona('Ana Prueba', 40000, 'QUINCENAL')
  const l: Linea = { nombre: 'Ana Prueba', percepciones: 20000, subsidio: 0, isrRetenido: 3377.91, imssObrero: 475, neto: 16147.09 }
  return {
    c: mundo.c,
    interno: interno(),
    conocidos: await conocidos(),
    pedir: pedir({ periodicidad: 'QUINCENAL', fechaPago: '2026-07-15' }),
    mensaje: [
      {
        dice: `Se corre la nómina quincenal de julio de 2026, con fecha de pago 15 de julio de 2026, para 1 persona de tu RFC ${rfc}: Ana Prueba ($16,147.09).`,
        guarda: [{ tabla: 'PayrollRun', es: { rfc }, a: { fechaPago: '2026-07-15T12:00:00', empleados: 1, posted: true } }, linea(l)],
      },
      {
        dice: 'Son $20,000.00 de sueldos, menos $3,377.91 de ISR y $475.00 del IMSS: quedan $16,147.09 a pagar.',
        guarda: {
          tabla: 'PayrollRun',
          es: { rfc },
          a: { totalPercepcionesCents: 2000000, totalIsrCents: 337791, totalImssObreroCents: 47500, totalNetoCents: 1614709 },
        },
      },
      { dice: POLIZA, guarda: poliza(20600, '2026-07-15T12:00:00') },
      {
        dice: 'Aparte, al negocio le tocan $600.00 de impuesto sobre nómina.',
        guarda: { tabla: 'JournalLine', es: {}, a: { debitCents: 60000 } },
      },
      { dice: FINAL, regla: 'una corrida por periodo: el caso «ya corrida»' },
    ],
    datos: {
      preview: {
        periodo: '2026-07',
        fechaPago: '2026-07-15',
        periodicidad: 'QUINCENAL',
        rfc,
        empleados: 1,
        personas: [l],
        percepciones: 20000,
        subsidio: 0,
        isrRetenido: 3377.91,
        imssObrero: 475,
        neto: 16147.09,
        isn: 600,
      },
    },
    contesta: corrida({
      yaExistia: false,
      empleados: 1,
      percepciones: 20000,
      isrRetenido: 3377.91,
      imssObrero: 475,
      neto: 16147.09,
      isn: 600,
    }),
  }
})

ensena('payroll_run', 'ya corrida, sólo le falta su póliza', ['venueId', 'fechaPago', 'period', 'periodicidad=SEMANAL'], async () => {
  await persona('Ana Prueba', 30000, 'SEMANAL')
  await si(await correr({ periodicidad: 'SEMANAL' }))
  const { totalNetoCents } = await prisma.payrollRun.findFirstOrThrow({ where: { rfc } })
  expect(totalNetoCents).toBe(570312)
  // La póliza falló después de guardar la corrida; mientras, alguien le cambió el sueldo.
  await prisma.journalEntry.deleteMany({ where: { rfc } })
  await prisma.payrollRun.updateMany({ where: { rfc }, data: { posted: false, status: 'DRAFT', journalEntryId: null } })
  await prisma.employee.updateMany({ where: { rfc }, data: { salarioMensualBrutoCents: 9900000 } })
  return {
    c: mundo.c,
    interno: { ...interno(), 'PayrollRun.journalEntryId': 'cuál es su póliza' },
    conocidos: await conocidos(),
    pedir: pedir({ periodicidad: 'SEMANAL', fechaPago: '2026-08-05' }),
    mensaje: [
      {
        dice: 'La nómina semanal de julio de 2026 ya se había corrido (1 persona, $5,703.12 a pagar), pero le faltó su póliza contable: se registra ahora con esos mismos importes y fecha del 31 de julio de 2026.',
        guarda: [
          poliza(6907.89, '2026-07-31T12:00:00'),
          { tabla: 'PayrollRun', es: { rfc, totalNetoCents: 570312 }, de: { posted: false }, a: { posted: true } },
          ...[570312, 104071, 16406].map(creditCents => ({ tabla: 'JournalLine', es: {}, a: { creditCents } })),
        ],
      },
      { dice: 'No se calcula otra vez.', sigueIgual: { tabla: 'Employee', es: { rfc } } },
    ],
    datos: {
      preview: {
        periodo: '2026-07',
        fechaPago: '2026-07-31',
        requestedFechaPago: '2026-08-05',
        periodicidad: 'SEMANAL',
        rfc,
        empleados: 1,
        personas: [],
        percepciones: 6907.89,
        subsidio: 0,
        isrRetenido: 1040.71,
        imssObrero: 164.06,
        neto: 5703.12,
        isn: 0,
      },
    },
    contesta: corrida({
      yaExistia: true,
      empleados: 1,
      percepciones: 6907.89,
      isrRetenido: 1040.71,
      imssObrero: 164.06,
      neto: 5703.12,
      isn: 0,
    }),
  }
})

it('ya corrida y con su póliza: lo dice, sin pedir el sí ni guardar nada', async () => {
  await persona('Ana Prueba', 20000)
  await si(await correr())
  const v = await correr()
  expect(v).toMatchObject({ ok: true, yaExistia: true, neto: 17141.35 })
  expect(v.mensaje).toBe('Esta nómina ya estaba corrida y con su póliza: no se calculó ni se registró otra vez.')
  expect(v.requiresConfirmation).toBeUndefined()
  expect(await prisma.payrollRun.count({ where: { rfc } })).toBe(1)
})

it('🔴 la póliza ya está y sólo faltó marcarla: no dice que falta ni que se registra ahora', async () => {
  await persona('Ana Prueba', 20000)
  await si(await correr())
  await prisma.payrollRun.updateMany({ where: { rfc }, data: { posted: false, status: 'DRAFT', journalEntryId: null } })
  const v = await correr()
  expect(v.message).toBe(
    'La nómina mensual de julio de 2026 ya se había corrido (1 persona, $17,141.35 a pagar) y su póliza contable ya está registrada: sólo falta marcarla como terminada. No se calcula ni se registra otra vez.',
  )
  expect(await si(v)).toMatchObject({ ok: true, yaExistia: true, polizaPosteada: true })
  expect(await prisma.journalEntry.count({ where: { rfc } })).toBe(1)
  expect(await prisma.payrollRun.findFirst({ where: { rfc }, select: { posted: true } })).toEqual({ posted: true })
})

it.each([
  ['al correrla', false],
  ['al terminar una que ya tenía su póliza', true],
])('🔴 %s, falló sólo su marca: dice que las dos están y que falta terminarla', async (_c, yaExistia) => {
  await persona('Ana Prueba', 20000)
  if (yaExistia) {
    await si(await correr())
    await prisma.payrollRun.updateMany({ where: { rfc }, data: { posted: false, status: 'DRAFT', journalEntryId: null } })
  }
  const v = await correr()
  const marca = jest.spyOn(prisma.payrollRun, 'update').mockRejectedValueOnce(new Error('se cayó la conexión'))
  const hecho = await si(v)
  marca.mockRestore()
  expect(hecho).toMatchObject({ ok: true, yaExistia, polizaPosteada: true, neto: 17141.35 })
  expect(hecho.mensaje).toBe(
    'La nómina está guardada y su póliza contable está registrada, pero no se pudo marcar como terminada. Pide otra vez esta misma nómina para terminarla: no se calcula ni se registra de nuevo.',
  )
  expect(await prisma.journalEntry.count({ where: { rfc } })).toBe(1)
})

it('con más de 10 personas nombra a 10, dice cuántas faltan y las trae a todas', async () => {
  for (let i = 1; i <= 22; i++) await persona(`P${String(i).padStart(2, '0')}`, 9000, 'SEMANAL')
  const v = await correr({ periodicidad: 'SEMANAL' })
  expect(v.message).toContain('para 22 personas de tu RFC')
  expect(v.message).toContain('P10 ($2,003.68) y 12 personas más. Antes de confirmar te puedo decir cuánto le toca a cada una.')
  expect(v.preview.empleados).toBe(22)
  expect(v.preview.personas.map((p: Linea) => [p.nombre, p.neto])).toEqual(
    Array.from({ length: 22 }, (_, i) => [`P${String(i + 1).padStart(2, '0')}`, 2003.68]),
  )
})

describe('con la contabilidad del mes cerrada, la nómina se guarda y su póliza no', () => {
  const CERRADA = 'La contabilidad de julio de 2026 está cerrada: primero hay que abrirla.'
  const cerrar = () =>
    prisma.accountingPeriodLock.create({
      data: { organizationId: mundo.m.orgId, rfc, period: '2026-07', status: 'CLOSED', closedAt: new Date() },
    })
  const quedo = () => prisma.payrollRun.findFirst({ where: { rfc }, select: { posted: true, totalNetoCents: true } })

  it('🔴 lo dice antes, y al terminar no parece que haya fallado todo', async () => {
    await persona('Ana Prueba', 20000)
    await cerrar()
    const v = await correr()
    expect(v.message).toContain(`Se guarda la nómina, pero su póliza contable queda pendiente. ${CERRADA} Aquí no se le paga a nadie`)
    expect(v.preview.polizaPendiente).toBe(CERRADA)
    const hecho = await si(v)
    expect(hecho).toMatchObject({ ok: true, yaExistia: false, polizaPosteada: false, neto: 17141.35 })
    expect(hecho.mensaje).toBe(
      `La nómina quedó guardada, pero falta su póliza contable. ${CERRADA} Cuando se pueda, pide otra vez esta misma nómina: sólo se registra la póliza, no se calcula de nuevo.`,
    )
    expect(await quedo()).toEqual({ posted: false, totalNetoCents: 1714135 })
    // Pedirla otra vez con el mes todavía cerrado no pide un «sí» que no puede cumplir.
    expect(await correr()).toEqual({
      ok: false,
      error: `La nómina mensual de julio de 2026 ya está corrida, pero su póliza contable todavía no se puede registrar. ${CERRADA}`,
    })
    await prisma.accountingPeriodLock.deleteMany({ where: { rfc } })
    expect(await si(await correr())).toMatchObject({ ok: true, yaExistia: true, polizaPosteada: true, neto: 17141.35 })
  })

  it('🔴 se cerró después de la vista previa: también lo dice', async () => {
    await persona('Ana Prueba', 20000)
    const v = await correr()
    expect(v.message).toContain(POLIZA)
    await cerrar()
    expect((await si(v)).mensaje).toContain(`La nómina quedó guardada, pero falta su póliza contable. ${CERRADA}`)
    expect(await quedo()).toEqual({ posted: false, totalNetoCents: 1714135 })
  })
})

it.each([
  ['cambió un sueldo', () => prisma.employee.updateMany({ where: { rfc }, data: { salarioMensualBrutoCents: 2100000 } })],
  ['entró otra persona', () => persona('Beto Prueba', 9000)],
  ['otra persona ya la corrió', async () => si(await correr())],
])('%s mientras se leía: no se corre', async (_, entretanto) => {
  await persona('Ana Prueba', 20000)
  await comprobarQueSeDetiene(mundo.c, 'payroll_run', { pedir: pedir(), entretanto })
})

it.each([
  ['sin empleados de esa periodicidad', async () => ({}), 'No se corrió la nómina: no hay empleados activos con pago MENSUAL.'],
  ['una fecha que no existe', async () => ({ fechaPago: '2026-02-31' }), 'La fecha de pago 2026-02-31 no existe.'],
])('%s: lo dice en vez de pedir el sí', async (_, args, error) => {
  expect(await correr(await args())).toMatchObject({ ok: false, error })
})
