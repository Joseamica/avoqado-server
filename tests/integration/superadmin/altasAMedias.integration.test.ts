/**
 * Planes editables B3 (Task 3): el aviso de cada mañana contra Postgres REAL. Sólo la base prueba que:
 *   · los filtros y los dos sellos de «terminó» van ANTES del tope de 50 (501 terminadas y una a medias ⇒ total 1, r2 #10, r3 #12);
 *   · un dueño dado de baja no regresa como contacto: ni por la organización ni por el teléfono que escribió en el asistente (r3 #9);
 *   · dos vueltas a la vez, con la lista de destinatarios cambiando mientras esperan, apartan UNA sola tanda y con la lista que
 *     había DESPUÉS del candado (r2 #9, r3 #11). El cruce se fuerza y se comprueba en `pg_stat_activity`, no por tiempos.
 *
 * El correo es un doble: nunca se llama a Resend. Higiene: todo nace en un día viejo ELEGIDO AL AZAR (2001–2019) y se borra por los
 * ids, el día y los correos que crea este archivo; nunca lo que no creó. La fila de los ajustes de la plataforma se deja como estaba:
 * se borra sólo si esta prueba la creó (lo marca al crearla) y, si ya existía, se le regresan sus destinatarios. Las vueltas reales
 * barren y retoman avisos de TODA la base: antes de correrlas se guarda todo aviso ajeno y después se regresa EXACTO.
 */
import { Prisma } from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { addDays } from '@/services/superadmin/platform-charges/schedule'
import { altasAMediasDelDia, runAvisoAltasAMedias } from '@/services/superadmin/altasAMedias.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendEmailWithResult: jest.fn().mockResolvedValue({ ok: true, transient: false }) },
}))

const send = emailService.sendEmailWithResult as jest.Mock
const TZ = 'America/Mexico_City'
const MIN = 60_000
const DIA_MS = 86_400_000
const suffix = `b3a${Date.now()}`
/** El día de los registros y el siguiente, en que sale el aviso. */
const DIA = new Date(Date.UTC(2001, 0, 1) + Math.floor(Math.random() * 6900) * DIA_MS).toISOString().slice(0, 10)
const SIGUIENTE = addDays(DIA, 1)
const enElDia = (minutos: number) => new Date(fromZonedTime(`${DIA}T07:00:00.000`, TZ).getTime() + minutos * MIN)
const A_LAS_OCHO_Y_MEDIA = fromZonedTime(`${SIGUIENTE}T08:30:00.000`, TZ)

const organizationIds: string[] = []
const staffIds: string[] = []
let aMedias: string
/** `creados` = la fila `default` no existía y la creó esta prueba; `antes` = sus destinatarios si ya existía (se leen al tocarla). */
const ajustes: { creados: boolean; antes: string[] | null } = { creados: false, antes: null }

const ENV = ['NODE_ENV', 'RENDER_SERVICE_NAME', 'ALTAS_A_MEDIAS_SANDBOX', 'ALTAS_A_MEDIAS_SANDBOX_TO'] as const
const original = Object.fromEntries(ENV.map(k => [k, process.env[k]]))
const restaurar = () => {
  for (const k of ENV) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
}

async function destinatarios(correos: string[]) {
  const fila = await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { avisosDelAltaCorreos: true } })
  if (!fila) {
    await prisma.platformSettings.create({ data: { id: 'default', avisosDelAltaCorreos: correos } })
    ajustes.creados = true
    return
  }
  if (!ajustes.creados && ajustes.antes === null) ajustes.antes = fila.avisosDelAltaCorreos
  await prisma.platformSettings.update({ where: { id: 'default' }, data: { avisosDelAltaCorreos: correos } })
}

/** Todo aviso que no sea de las vueltas de esta prueba (el barrido y la retoma podrían tocarlo), para regresarlo EXACTO después. */
async function guardarAjenos() {
  const filas = await prisma.avisoAltasAMedias.findMany({ where: { NOT: { day: SIGUIENTE, correo: { contains: suffix } } }, take: 1000 })
  if (filas.length === 1000) throw new Error('Demasiados avisos ajenos para guardarlos y regresarlos: la prueba no corre')
  return filas
}
async function regresarAjenos(filas: Awaited<ReturnType<typeof guardarAjenos>>) {
  for (const { day, correo, content, ...resto } of filas) {
    await prisma.avisoAltasAMedias.update({
      where: { day_correo: { day, correo } },
      data: { ...resto, content: content as Prisma.InputJsonValue },
    })
  }
}

describe('El aviso de cada mañana (Postgres)', () => {
  beforeAll(async () => {
    // 501 altas propias que SÍ terminaron, repartidas en la mañana del día: llenan de sobra el tope de 50.
    const terminadas = await prisma.organization.createManyAndReturn({
      data: Array.from({ length: 501 }, (_, i) => ({
        name: `Org ${suffix}t${i}`,
        email: `t${i}-${suffix}@test.mx`,
        phone: '5555555555',
        createdAt: enElDia(i),
        onboardingCompletedAt: enElDia(i),
      })),
      select: { id: true, createdAt: true },
    })
    organizationIds.push(...terminadas.map(o => o.id))
    await prisma.onboardingProgress.createMany({
      data: terminadas.map(o => ({
        organizationId: o.id,
        completedSteps: [],
        acquisitionSource: 'landing_oferta',
        startedAt: o.createdAt,
        step2_onboardingType: 'REAL',
        completedAt: o.createdAt,
      })),
    })

    // La única a medias, al FINAL del día (después de las 501): si el tope fuera antes que los filtros, no saldría. Su dueño está
    // dado de baja y la organización trae su mismo correo y teléfono: ninguno debe salir como contacto.
    const correoDelDueno = `dueno-${suffix}@test.mx`
    const org = await prisma.organization.create({
      data: { name: 'Nuevo Negocio', email: correoDelDueno, phone: '5512340000', createdAt: enElDia(16 * 60) },
    })
    aMedias = org.id
    organizationIds.push(org.id)
    await prisma.onboardingProgress.create({
      data: {
        organizationId: org.id,
        completedSteps: [],
        acquisitionSource: 'landing_oferta',
        startedAt: org.createdAt,
        step2_onboardingType: 'REAL',
        wizardVersion: 2,
        // El teléfono que escribió en el asistente tampoco sale: sin dueño activo, el renglón va sin contacto (codex-b3-code r1 #1).
        v2SetupData: { step2: { businessName: 'Florería de prueba', phone: '5512340000' } },
      },
    })
    const dueno = await prisma.staff.create({
      data: { email: correoDelDueno, phone: '5512340000', firstName: 'Dueño', lastName: 'Baja', active: false },
    })
    staffIds.push(dueno.id)
    await prisma.staffOrganization.create({ data: { staffId: dueno.id, organizationId: org.id, role: 'OWNER', isPrimary: true } })
  })

  afterEach(restaurar)

  afterAll(async () => {
    restaurar()
    await prisma.avisoAltasAMedias.deleteMany({ where: { correo: { contains: suffix } } })
    if (ajustes.creados) await prisma.platformSettings.deleteMany({ where: { id: 'default' } })
    else if (ajustes.antes !== null) {
      await prisma.platformSettings.update({ where: { id: 'default' }, data: { avisosDelAltaCorreos: ajustes.antes } })
    }
    await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: organizationIds } } })
    await prisma.onboardingProgress.deleteMany({ where: { organizationId: { in: organizationIds } } })
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } })
    if (staffIds.length) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  })

  it('501 terminadas y una a medias el mismo día: total 1, y sin dueño activo no sale ningún contacto (ni el del asistente)', async () => {
    const { altas, total } = await altasAMediasDelDia(DIA)
    expect(total).toBe(1)
    expect(altas).toHaveLength(1)
    expect(altas[0]).toMatchObject({
      organizationId: aMedias,
      negocio: 'Florería de prueba',
      paso: 'Puso el nombre del negocio',
      nombre: null,
      correo: null,
      telefono: null,
      whatsapp: null,
    })
  })

  it('dos vueltas a la vez, con la lista cambiando mientras esperan el candado, apartan UNA tanda: la lista de después del candado', async () => {
    process.env.NODE_ENV = 'production'
    process.env.RENDER_SERVICE_NAME = 'avoqado-server'
    delete process.env.ALTAS_A_MEDIAS_SANDBOX
    const antes = [`a1-${suffix}@ejemplo.test`, `a2-${suffix}@ejemplo.test`]
    const despues = [`b1-${suffix}@ejemplo.test`, `b2-${suffix}@ejemplo.test`]
    await destinatarios(antes)
    send.mockClear()

    // Otra conexión toma el candado del día y lo detiene: las dos vueltas tienen que quedarse esperándolo.
    let soltar!: () => void
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar!: (pid: number) => void
    const pidDelBloqueo = new Promise<number>(r => (avisar = r))
    const bloqueo = prisma.$transaction(
      async tx => {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`altas-a-medias:${SIGUIENTE}`}, 0))`)
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await puedeSoltar
      },
      { timeout: 30_000 },
    )
    const bloqueador = await aTiempo(pidDelBloqueo, 10_000, 'el bloqueo no tomó el candado')

    // Un aviso de OTRA prueba, viejo y a medias: el barrido de la vuelta lo alcanza. Después de las vueltas tiene que estar igual.
    const vecino = await prisma.avisoAltasAMedias.create({
      data: {
        day: addDays(DIA, -3),
        correo: `vecino-${suffix}@ejemplo.test`,
        modo: 'REAL',
        status: 'APARTADO',
        attempts: 1,
        reservedAt: enElDia(-3 * 24 * 60),
        createdAt: enElDia(-3 * 24 * 60),
        content: { subject: 'Guardado', html: '<p>guardado</p>', text: 'guardado' },
      },
    })

    const ajenos = await guardarAjenos()
    const vueltas = [runAvisoAltasAMedias(A_LAS_OCHO_Y_MEDIA), runAvisoAltasAMedias(A_LAS_OCHO_Y_MEDIA)]
    try {
      const primera = await esperarBloqueado(prisma, { bloqueadoPor: [bloqueador], consulta: /hashtextextended/ })
      expect(primera).not.toBeNull()
      const segunda = await esperarBloqueado(prisma, {
        bloqueadoPor: [bloqueador],
        consulta: /hashtextextended/,
        excepto: [primera!.pid],
      })
      expect(segunda).not.toBeNull()
      // Las dos ya leyeron la lista de altas y esperan el candado: alguien cambia a quién se manda.
      await destinatarios(despues)
    } finally {
      soltar()
      await bloqueo
      await Promise.allSettled(vueltas)
      await regresarAjenos(ajenos)
    }
    await Promise.all(vueltas)

    const renglones = await prisma.avisoAltasAMedias.findMany({ where: { day: SIGUIENTE }, orderBy: { correo: 'asc' }, take: 20 })
    expect(renglones.map(r => [r.correo, r.modo, r.status])).toEqual(despues.map(c => [c, 'REAL', 'ENVIADO']))
    expect(renglones.every(r => JSON.stringify(r.content) === '{}')).toBe(true)
    expect(send.mock.calls.map(([o]) => o.to).sort()).toEqual(despues)
    const [a, b] = send.mock.calls.map(([o]) => o)
    expect([b.subject, b.html, b.text]).toEqual([a.subject, a.html, a.text])
    // Lo ajeno queda EXACTO (también su `updatedAt`): la prueba no altera lo que no creó para ella.
    expect(await prisma.avisoAltasAMedias.findUnique({ where: { day_correo: { day: vecino.day, correo: vecino.correo } } })).toEqual(vecino)
  })
})
