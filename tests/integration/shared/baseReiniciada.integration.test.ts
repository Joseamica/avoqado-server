/**
 * La base se reinicia y el SERVIDOR no se queda con las conexiones muertas (hz:17c2d399:D1).
 *
 * Prisma 6 sólo revisa una conexión al prestarla si lleva 15 s sin revisarla: tras un reinicio, todo lo que tomaba una de las muertas fallaba
 * ~14 s con P1017, con la base ya arriba. Aquí se matan las conexiones de ESTE archivo (por su `application_name`), que deja el mismo estado.
 * Lo que se vigila de verdad: que nada se repita y que limpiar no corte una transacción sana.
 */
import { Client } from 'pg'
import logger from '@/config/logger'
import { runWithContext, type RequestCancellation } from '@/observability/executionContext'

const APLICACION = `base-reiniciada-${process.pid}`
const TABLA = '"_PruebaBaseReiniciada"'

let prisma: typeof import('@/utils/prismaClient').default
let veces: () => number
let admin: Client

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

/** Con tope: en el CI cargado una espera fija se quedaba corta y la prueba fallaba a ratos (hz:10fba840:D3). */
async function hasta(listo: () => boolean | Promise<boolean>) {
  for (const tope = Date.now() + 10_000; !(await listo()); await espera(20)) if (Date.now() > tope) throw new Error('no llegó a tiempo')
}

/** La limpieza corre aparte: se espera a que termine la última que empezó (al terminar lo dice en el log). */
const terminadas = () => (logger.warn as jest.Mock).mock.calls.filter(([texto]) => String(texto).startsWith('[base-reiniciada]')).length
async function yaLimpio() {
  await espera(150)
  await hasta(() => terminadas() === veces())
}

/** Cierra las conexiones de ESTE archivo que cumplan el filtro y espera a que se hayan ido de verdad. */
async function cerrar(filtro = 'true', ...valores: unknown[]) {
  const { rows } = await admin.query(
    `SELECT pid, pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND ${filtro}`,
    [APLICACION, ...valores],
  )
  const pids = rows.map(f => f.pid)
  await hasta(async () => (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1)`, [pids])).rowCount === 0)
  await espera(50) // que el cierre llegue a este proceso
  return pids.length
}

/** Llena el juego de conexiones y las mata cuando ya están en reposo: lo que deja un reinicio de la base. */
async function reiniciarLaBase(cuantas = 4) {
  await Promise.all(Array.from({ length: cuantas }, () => prisma.$queryRaw`SELECT pg_sleep(0.15)::text`))
  await cerrar(`state = 'idle'`)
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
  veces = (await import('@/utils/baseReiniciada')).vecesLimpiado
})
beforeEach(async () => {
  await admin.query(`TRUNCATE ${TABLA}`)
  // Cada prueba empieza con el juego sano: una transacción que no pudo empezar sólo saca SU conexión.
  while ((await codigo(prisma.venue.count())) !== 'bien') await yaLimpio()
  await yaLimpio()
})
afterAll(async () => {
  await prisma?.$disconnect()
  await admin?.query(`DROP TABLE IF EXISTS ${TABLA}`)
  await admin?.end()
})

describe('tras un reinicio de la base', () => {
  it('lo primero contesta su error, y lo que sigue ya sale bien', async () => {
    const antes = veces()
    await reiniciarLaBase(6)
    await expect(codigo(prisma.venue.count())).resolves.toBe('P1017')
    await yaLimpio()
    expect(veces()).toBe(antes + 1)
    const r = await Promise.all(Array.from({ length: 24 }, () => codigo(prisma.venue.count())))
    expect(new Set(r)).toEqual(new Set(['bien']))
    expect(veces()).toBe(antes + 1)
  })

  it('muchas fallan a la vez: una sola limpieza', async () => {
    const antes = veces()
    await reiniciarLaBase(6)
    const r = await Promise.all(Array.from({ length: 6 }, () => codigo(prisma.venue.count())))
    expect(r).toContain('P1017')
    await yaLimpio()
    expect(veces()).toBe(antes + 1)
    for (let i = 0; i < 12; i++) await expect(codigo(prisma.$queryRaw`SELECT 1`)).resolves.toBe('bien')
  })

  // Lo que hacía fallar a ratos a las vecinas (hz:10fba840:D3): la despedida de Postgres (57P01) no se reconocía, y una sana recién usada
  // tapaba a las muertas de abajo. Aquí se arma siempre igual: cuatro muertas, una sana encima y la limpieza la dispara un 57P01.
  it('con una sana encima de las muertas, la limpieza las saca todas y seis a la vez salen bien', async () => {
    const antes = veces()
    await Promise.all(Array.from({ length: 6 }, () => prisma.$queryRaw`SELECT pg_sleep(0.15)::text`))
    const cortada = Promise.resolve(prisma.$queryRaw`SELECT pg_sleep(20)::text`).then(() => 'bien', String)
    await espera(50)
    const [{ sana }] = await prisma.$queryRaw<{ sana: number }[]>`SELECT pg_backend_pid() AS sana`
    await expect(cerrar(`state = 'idle' AND pid <> $2`, sana)).resolves.toBe(4)
    await cerrar(`state = 'active'`)
    await expect(cortada).resolves.toContain('57P01')
    await yaLimpio()
    expect(veces()).toBe(antes + 1)
    const r = await Promise.all(Array.from({ length: 6 }, () => codigo(prisma.venue.count())))
    expect(r).toEqual(Array(6).fill('bien'))
  })

  it('una escritura suelta contesta su error, no se repite, y la siguiente entra una vez', async () => {
    await reiniciarLaBase()
    await expect(codigo(escribir(prisma, 'a'))).resolves.toBe('P1017')
    expect(await guardado()).toEqual([])
    await yaLimpio()
    await escribir(prisma, 'b')
    expect(await guardado()).toEqual(['b'])
  })

  it('una transacción que no alcanzó a empezar contesta su error sin correr su trabajo', async () => {
    await reiniciarLaBase()
    const trabajo = jest.fn(async (tx: any) => escribir(tx, 'venta'))
    await expect(codigo(prisma.$transaction(trabajo))).resolves.toBe('P1017')
    expect(trabajo).not.toHaveBeenCalled()
    expect(await guardado()).toEqual([])
  })

  it('una transacción que ya había empezado NO se repite ni guarda la mitad; lo siguiente sale bien', async () => {
    const trabajo = jest.fn(async (tx: any) => {
      await escribir(tx, 'primera mitad')
      await cerrar()
      await escribir(tx, 'segunda mitad')
    })
    await expect(codigo(prisma.$transaction(trabajo))).resolves.not.toBe('bien')
    expect(trabajo).toHaveBeenCalledTimes(1)
    expect(await guardado()).toEqual([])
    await yaLimpio()
    for (let i = 0; i < 8; i++) await expect(codigo(prisma.venue.count())).resolves.toBe('bien')
  })

  it('un lote contesta su error, no se repite, y el siguiente entra una vez', async () => {
    await reiniciarLaBase()
    const lote = () => prisma.$transaction([escribir(prisma, 'l1'), escribir(prisma, 'l2')])
    await expect(codigo(lote())).resolves.toBe('P1017')
    expect(await guardado()).toEqual([])
    await yaLimpio()
    await lote()
    expect(await guardado()).toEqual(['l1', 'l2'])
  })
})

describe('limpiar no toca lo que va sano', () => {
  it('una transacción a medias y una consulta larga terminan, y un lote preparado antes de la limpieza entra entero', async () => {
    let seguir!: () => void
    const pausa = new Promise<void>(r => (seguir = r))
    let dentro!: () => void
    const yaEmpezo = new Promise<void>(r => (dentro = r))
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
    const preparada = escribir(prisma, 'lote 1')
    await espera(50)
    const antes = veces()
    // Mueren sólo las que están en reposo; otra persona se topa con una.
    await reiniciarLaBase(3)
    await Promise.all(Array.from({ length: 3 }, () => codigo(prisma.venue.count())))
    await yaLimpio()
    expect(veces()).toBe(antes + 1)
    await expect(prisma.$transaction([preparada, prisma.$queryRawUnsafe('SELECT * FROM no_existe')])).rejects.toThrow()
    expect(await guardado()).toEqual([])
    seguir()
    await cobro
    await expect(larga).resolves.toBe('bien')
    expect(await guardado()).toEqual(['cobro 1', 'cobro 2'])
    expect(await conexiones()).toBeLessThanOrEqual(6)
  })

  it('con el juego lleno de trabajo sano, la limpieza no le quita su turno a nadie', async () => {
    const antes = veces()
    await reiniciarLaBase(1)
    await expect(codigo(prisma.venue.count())).resolves.toBe('P1017')
    const cobros = Array.from({ length: 24 }, (_, i) =>
      codigo(
        prisma.$transaction(async tx => {
          await escribir(tx, `cobro ${String(i).padStart(2, '0')}`)
          await espera(60)
        }),
      ),
    )
    const r = await Promise.all(cobros)
    // Los que tocaron una muerta antes de que saliera contestan P1017, como siempre; ninguno se queda sin turno (P2028).
    expect(r.filter(c => c !== 'bien' && c !== 'P1017')).toEqual([])
    expect(r.filter(c => c === 'P1017').length).toBeLessThanOrEqual(6)
    expect(await guardado()).toHaveLength(r.filter(c => c === 'bien').length)
    expect(veces()).toBe(antes + 1)
  })

  it('una petición del MCP cancelada recibe el error de su lectura: no se repite y no sigue a escribir', async () => {
    await reiniciarLaBase()
    const controller = new AbortController()
    const cancellation: RequestCancellation = { signal: controller.signal, hasWritten: false, refused: false, activeWork: 0 }
    await runWithContext({ correlationId: 'base-reiniciada', source: 'http', entrypoint: 'POST /mcp prueba', cancellation }, async () => {
      const lectura = codigo(prisma.venue.count())
      await new Promise(r => setImmediate(r)) // ya pasó el freno y va en camino a la base
      controller.abort()
      await expect(lectura).resolves.toBe('P1017')
    })
    expect(await guardado()).toEqual([])
  })

  it('un error que no es de conexión no limpia nada', async () => {
    const antes = veces()
    await expect(codigo(prisma.$queryRawUnsafe('SELECT * FROM no_existe'))).resolves.toBe('P2010')
    expect(veces()).toBe(antes)
  })
})
