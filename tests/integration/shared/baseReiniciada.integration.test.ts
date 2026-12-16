/**
 * La base se reinicia y el SERVIDOR no se queda con las conexiones muertas (hz:17c2d399:D1).
 *
 * Prisma 6 sólo revisa una conexión al prestarla si lleva 15 s sin revisarla: tras un reinicio, todo lo que tomaba una de las muertas fallaba
 * ~14 s con P1017, con la base ya arriba. Aquí se matan las conexiones de ESTE archivo (por su `application_name`), que deja el mismo estado.
 * Lo que se vigila de verdad: que nada se escriba dos veces y que renovar no corte una transacción sana.
 */
import { Client } from 'pg'

const APLICACION = `base-reiniciada-${process.pid}`
const TABLA = '"_PruebaBaseReiniciada"'

let prisma: typeof import('@/utils/prismaClient').default
let veces: () => number
let admin: Client
let reloj: jest.SpyInstance
let ahora = 0

const espera = (ms: number) => new Promise(r => setTimeout(r, ms))
const codigo = (p: PromiseLike<unknown>) =>
  Promise.resolve(p).then(
    () => 'bien',
    e => e?.code ?? String(e),
  )
const escribir = (c: Pick<typeof prisma, '$executeRawUnsafe'>, n: string) => c.$executeRawUnsafe(`INSERT INTO ${TABLA}(n) VALUES ($1)`, n)
const guardado = async () => (await admin.query(`SELECT n FROM ${TABLA} ORDER BY n`)).rows.map(r => r.n)
const conexiones = async () =>
  Number((await admin.query(`SELECT count(*) FROM pg_stat_activity WHERE application_name = $1`, [APLICACION])).rows[0].count)

/** Llena el juego de conexiones y las mata cuando ya están en reposo: lo que deja un reinicio de la base. */
async function reiniciarLaBase(cuantas = 4) {
  await Promise.all(Array.from({ length: cuantas }, () => prisma.$queryRaw`SELECT pg_sleep(0.15)::text`))
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle'`, [APLICACION])
  await espera(50)
}

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!)
  url.searchParams.set('application_name', APLICACION)
  url.searchParams.set('connection_limit', '6')
  process.env.DATABASE_URL = url.toString()
  admin = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  await admin.query(`CREATE TABLE IF NOT EXISTS ${TABLA}(n text NOT NULL)`)
  prisma = (await import('@/utils/prismaClient')).default
  veces = (await import('@/utils/baseReiniciada')).vecesRenovado
  const real = Date.now.bind(Date)
  reloj = jest.spyOn(Date, 'now').mockImplementation(() => real() + ahora)
})
beforeEach(async () => {
  ahora += 60_000 // cada prueba empieza lejos de la renovación anterior
  await admin.query(`TRUNCATE ${TABLA}`)
})
afterAll(async () => {
  reloj?.mockRestore()
  await prisma?.$disconnect()
  await admin?.query(`DROP TABLE IF EXISTS ${TABLA}`)
  await admin?.end()
})

describe('tras un reinicio de la base', () => {
  it('una lectura suelta se repite sola y lo que sigue sale bien', async () => {
    const antes = veces()
    await reiniciarLaBase()
    await expect(prisma.venue.count()).resolves.toEqual(expect.any(Number))
    expect(veces()).toBe(antes + 1)
    for (let i = 0; i < 12; i++) await expect(codigo(prisma.$queryRaw`SELECT 1`)).resolves.toBe('bien')
  })

  it('muchas a la vez: ninguna lectura falla y hay un solo cambio', async () => {
    const antes = veces()
    await reiniciarLaBase(6)
    const r = await Promise.all(Array.from({ length: 18 }, () => codigo(prisma.venue.count())))
    expect(new Set(r)).toEqual(new Set(['bien']))
    expect(veces()).toBe(antes + 1)
  })

  it('una escritura suelta contesta su error, no se repite, y la siguiente entra una vez', async () => {
    await reiniciarLaBase()
    await expect(codigo(escribir(prisma, 'a'))).resolves.toBe('P1017')
    expect(await guardado()).toEqual([])
    await escribir(prisma, 'b')
    expect(await guardado()).toEqual(['b'])
  })

  it('una consulta en SQL no se repite: puede escribir', async () => {
    await reiniciarLaBase()
    await expect(codigo(prisma.$queryRaw`SELECT 1`)).resolves.toBe('P1017')
    await expect(codigo(prisma.$queryRaw`SELECT 1`)).resolves.toBe('bien')
  })

  it('una transacción que no alcanzó a empezar se repite: su trabajo corre una sola vez', async () => {
    await reiniciarLaBase()
    const trabajo = jest.fn(async (tx: any) => escribir(tx, 'venta'))
    await expect(prisma.$transaction(trabajo)).resolves.toBe(1)
    expect(trabajo).toHaveBeenCalledTimes(1)
    expect(await guardado()).toEqual(['venta'])
  })

  it('una transacción que ya había empezado NO se repite ni guarda la mitad; lo siguiente sale bien', async () => {
    const trabajo = jest.fn(async (tx: any) => {
      await escribir(tx, 'primera mitad')
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [APLICACION])
      await espera(50)
      await escribir(tx, 'segunda mitad')
    })
    await expect(codigo(prisma.$transaction(trabajo))).resolves.not.toBe('bien')
    expect(trabajo).toHaveBeenCalledTimes(1)
    expect(await guardado()).toEqual([])
    for (let i = 0; i < 8; i++) await expect(codigo(prisma.venue.count())).resolves.toBe('bien')
  })

  it('un lote contesta su error, no se repite, y el siguiente entra una vez', async () => {
    await reiniciarLaBase()
    const lote = () => prisma.$transaction([escribir(prisma, 'l1'), escribir(prisma, 'l2')])
    await expect(codigo(lote())).resolves.toBe('P1017')
    expect(await guardado()).toEqual([])
    await lote()
    expect(await guardado()).toEqual(['l1', 'l2'])
  })
})

describe('renovar no toca lo que va sano', () => {
  it('una transacción a medias y una consulta larga terminan, y el juego viejo se cierra solo', async () => {
    await reiniciarLaBase(6)
    const antes = veces()
    let seguir!: () => void
    const pausa = new Promise<void>(r => (seguir = r))
    let dentro!: () => void
    const yaEmpezo = new Promise<void>(r => (dentro = r))
    // Se abre una conexión sana en el juego vigente y se deja a medias.
    await prisma.venue.count()
    ahora += 60_000
    const cobro = prisma.$transaction(
      async tx => {
        await escribir(tx, 'cobro 1')
        dentro()
        await pausa
        await escribir(tx, 'cobro 2')
      },
      { timeout: 20_000 },
    )
    await yaEmpezo
    const larga = codigo(prisma.$queryRaw`SELECT pg_sleep(0.8)::text`)
    await espera(50)
    // Muere sólo una en reposo; otra persona se topa con ella y renueva.
    await Promise.all(Array.from({ length: 3 }, () => prisma.$queryRaw`SELECT pg_sleep(0.1)::text`))
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle'`, [APLICACION])
    await espera(50)
    await Promise.all(Array.from({ length: 4 }, () => prisma.venue.count()))
    expect(veces()).toBeGreaterThan(antes + 1)
    seguir()
    await cobro
    await expect(larga).resolves.toBe('bien')
    expect(await guardado()).toEqual(['cobro 1', 'cobro 2'])
    await espera(1_000)
    expect(await conexiones()).toBeLessThanOrEqual(6)
  })

  it('un error que no es de conexión no renueva nada', async () => {
    const antes = veces()
    await expect(codigo(prisma.$queryRawUnsafe('SELECT * FROM no_existe'))).resolves.toBe('P2010')
    expect(veces()).toBe(antes)
  })
})
