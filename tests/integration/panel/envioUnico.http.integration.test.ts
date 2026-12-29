/**
 * Integración (base REAL desechable) — hz:dffff673:D9: un guardado del panel se hace una sola vez.
 *
 * El panel manda cada toque de «Guardar» con su número (`Idempotency-Key: envio_<uuid>`) por `/dashboard/una-vez/…` y, si se pierde la respuesta, pregunta
 * en `/envios/cerrar`; un cambio que choca con un corte lo repite además una vez, al segundo.
 * Primera parte: por las rutas reales del panel. Segunda: qué contesta la repetición en cada caso, con rutas de prueba detrás del mismo paso.
 */
import { createHash, randomUUID } from 'crypto'
import express, { type Request, type Response } from 'express'
import type { Server } from 'http'
import { connect, type AddressInfo } from 'net'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.setTimeout(60000)

import app from '@/app'
import { getCorsConfig } from '@/config/corsOptions'
import { McpRetentionJob } from '@/jobs/mcp-retention.job'
import { envioUnico, recibirEnvio, rutaDeUnaVez } from '@/middlewares/envioUnico.middleware'
import prisma from '@/utils/prismaClient'

const RUN = `${Date.now()}-${process.pid}`
const numeroNuevo = () => `envio_${randomUUID()}`
const estado = (r: { headers: Record<string, string> }) => r.headers['x-envio-estado']

let server: Server
let orgId: string
let venueId: string
let duena: string
let socia: string

const persona = async (nombre: string) =>
  (
    await prisma.staff.create({
      data: {
        email: `envio-${nombre}-${RUN}@example.test`,
        firstName: nombre,
        lastName: 'Prueba',
        organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'OWNER', active: true } },
      },
    })
  ).id

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `Envío ${RUN}`, email: `envio-${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `Envío ${RUN}`,
        slug: `envio-${RUN}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
  ).id
  duena = await persona('duena')
  socia = await persona('socia')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.panelEnvio.deleteMany({ where: { staffId: { in: [duena, socia] } } }))
  await step(() => prisma.modifierGroup.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

const sesion = (quien: string) =>
  `Bearer ${jwt.sign({ sub: quien, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })}`

const grupo = { required: false, allowMultiple: true, minSelections: 0, maxSelections: 3, active: true }
const crearGrupo = (nombre: string, llave?: string, quien = duena) => {
  const p = request(server).post(`/api/v1/dashboard/venues/${venueId}/modifier-groups`).set('Authorization', sesion(quien))
  if (llave) p.set('Idempotency-Key', llave)
  return p.send({ ...grupo, name: nombre })
}
const cuantos = (nombre: string) => prisma.modifierGroup.count({ where: { venueId, name: nombre } })

describe('por las rutas del panel', () => {
  it('el mismo número dos veces: un solo grupo y la misma respuesta', async () => {
    const numero = numeroNuevo()
    const uno = await crearGrupo('Repetido', numero)
    const dos = await crearGrupo('Repetido', numero)
    expect([uno.status, estado(uno)]).toEqual([201, 'nuevo'])
    expect([dos.status, estado(dos), dos.body]).toEqual([201, 'hecho', uno.body])
    expect(dos.headers['content-type']).toBe(uno.headers['content-type'])
    expect(await cuantos('Repetido')).toBe(1)
  })

  it('el mismo número 20 veces a la vez: uno solo; las demás, su respuesta o «en curso»', async () => {
    const numero = numeroNuevo()
    const todas = await Promise.all(Array.from({ length: 20 }, () => crearGrupo('Veinte', numero)))
    expect(await cuantos('Veinte')).toBe(1)
    expect(todas.filter(r => estado(r) === 'nuevo')).toHaveLength(1)
    for (const r of todas) expect([201, 409]).toContain(r.status)
    for (const r of todas.filter(x => x.status === 409)) expect([estado(r), r.body.code]).toEqual(['en-curso', 'ENVIO_EN_CURSO'])
    expect(estado(await crearGrupo('Veinte', numero))).toBe('hecho')
  })

  it('otro toque es otro número: se hace otra vez, aunque lo guardado sea idéntico', async () => {
    await crearGrupo('A propósito', numeroNuevo())
    await crearGrupo('A propósito', numeroNuevo())
    expect(await cuantos('A propósito')).toBe(2)
  })

  it('sin número, o con una llave que no es del panel, sale como siempre', async () => {
    const r = await crearGrupo('Como antes')
    expect([r.status, estado(r)]).toEqual([201, undefined])
    const llave = randomUUID()
    await crearGrupo('Llave ajena', llave)
    expect(estado(await crearGrupo('Llave ajena', llave))).toBeUndefined()
    expect(await cuantos('Llave ajena')).toBe(2)
  })

  it('de otra persona: no se hace y no se le enseña la respuesta', async () => {
    const numero = numeroNuevo()
    await crearGrupo('Ajeno', numero)
    const r = await crearGrupo('Ajeno', numero, socia)
    expect([r.status, estado(r), r.body.code]).toEqual([409, 'ajeno', 'ENVIO_AJENO'])
    expect(JSON.stringify(r.body)).not.toContain('"Ajeno"')
    expect(await cuantos('Ajeno')).toBe(1)
  })

  // `fichaJuntadaEnCuerpo` deja tal cual lo que trae `Idempotency-Key`: si viera el número, una ficha juntada se quedaría con el id viejo.
  it('toma el número antes de que nadie más mire el encabezado', () => {
    const pasos = (app as any)._router.stack.map((capa: { name: string }) => capa.name) as string[]
    expect(pasos.indexOf('recibirEnvio')).toBeGreaterThan(-1)
    expect(pasos.indexOf('recibirEnvio')).toBeLessThan(pasos.indexOf('fichaJuntadaEnCuerpo'))
  })

  it('el aviso va en toda respuesta de /dashboard, también sin sesión, y en ninguna otra', async () => {
    const con = await request(server).get(`/api/v1/dashboard/venues/${venueId}/modifier-groups`)
    const estadoDeSesion = await request(server).get('/api/v1/dashboard/auth/status')
    const movil = await request(server).get(`/api/v1/mobile/venues/${venueId}/orders`)
    expect([con.status, con.headers['x-envio-unico']]).toEqual([401, '1'])
    expect(estadoDeSesion.headers['x-envio-unico']).toBe('1')
    const leer = (quien: string) =>
      request(server).get(`/api/v1/dashboard/venues/${venueId}/modifier-groups`).set('Authorization', sesion(quien))
    const [suya, otraVez, deLaSocia] = [await leer(duena), await leer(duena), await leer(socia)].map(r => r.headers['x-envio-unico'])
    expect(suya).toMatch(/^[0-9a-f]{16}$/)
    expect([otraVez === suya, deLaSocia === suya]).toEqual([true, false])
    expect(movil.headers['x-envio-unico']).toBeUndefined()
  })

  // Codex código r14 #1: el panel la pide al regresar a la pestaña. Contestaba «1», y a quien acababa de entrar se le contaba lo de la anterior.
  it('🔴 `/auth/status` también dice de quién es la sesión, la misma que las demás; sin sesión, de nadie', async () => {
    const pide = (ruta: string, quien?: string) =>
      request(server)
        .get(`/api/v1/dashboard/${ruta}`)
        .set(quien ? { Cookie: `accessToken=${sesion(quien).slice(7)}`, Authorization: sesion(quien) } : {})
    const [suya, otra, nadie] = [await pide('auth/status', duena), await pide('auth/status', socia), await pide('auth/status')]
    expect([suya.body.authenticated, otra.body.authenticated, nadie.body.authenticated]).toEqual([true, true, false])
    expect(suya.headers['x-envio-unico']).toMatch(/^[0-9a-f]{16}$/)
    expect((await pide(`venues/${venueId}/modifier-groups`, duena)).headers['x-envio-unico']).toBe(suya.headers['x-envio-unico'])
    expect(otra.headers['x-envio-unico']).not.toBe(suya.headers['x-envio-unico'])
    expect(nadie.headers['x-envio-unico']).toBe('1')
  })

  it('apagado: ya no ofrece números, pero uno que ya salió se sigue respetando y se dice de quién es la sesión', async () => {
    const numero = numeroNuevo()
    const prendido = await crearGrupo('Apagado', numero)
    process.env.ENVIO_UNICO = 'off'
    try {
      const r = await crearGrupo('Apagado', numero)
      expect([r.headers['x-envio-unico'], estado(r)]).toEqual([`off_${prendido.headers['x-envio-unico']}`, 'hecho'])
    } finally {
      delete process.env.ENVIO_UNICO
    }
    expect(await cuantos('Apagado')).toBe(1)
  })

  // La versión anterior del SERVIDOR no conoce `/una-vez`: contesta 404 y no hace nada. Así ningún número lo puede atender quien lo ignora.
  it('por `/una-vez` llega a la misma ruta, con y sin repetirse', async () => {
    const numero = numeroNuevo()
    const mandar = (base: string) =>
      request(server)
        .post(`${base}/venues/${venueId}/modifier-groups?x=1`)
        .set('Authorization', sesion(duena))
        .set('Idempotency-Key', numero)
        .send({ ...grupo, name: 'Una vez' })
    const uno = await mandar('/api/v1/dashboard/una-vez')
    const dos = await mandar('/api/v1/dashboard/una-vez')
    const tres = await mandar('/api/v1/dashboard')
    expect([uno, dos, tres].map(r => [r.status, estado(r)])).toEqual([
      [201, 'nuevo'],
      [201, 'hecho'],
      [201, 'hecho'],
    ])
    expect(await cuantos('Una vez')).toBe(1)
  })

  it('nadie más ve `/una-vez`: ni el registro ni lo que decide por la dirección', () => {
    const pasos = (app as any)._router.stack.map((capa: { name: string }) => capa.name) as string[]
    expect(pasos.indexOf('rutaDeUnaVez')).toBeGreaterThan(-1)
    expect(pasos.indexOf('rutaDeUnaVez')).toBeLessThan(pasos.indexOf('eventLoopGuardMiddleware'))
    const ver = (url: string) => {
      const req = { url, originalUrl: url } as Request
      rutaDeUnaVez(req, {} as Response, () => undefined)
      return [req.url, req.originalUrl]
    }
    expect(ver('/api/v1/dashboard/una-vez/venues/v1/x?y=1')).toEqual(Array(2).fill('/api/v1/dashboard/venues/v1/x?y=1'))
    for (const otra of ['/api/v1/dashboard/venues/una-vez/x', '/api/v1/dashboard/una-vezx', '/api/v1/mobile/una-vez/x']) {
      expect(ver(otra)).toEqual([otra, otra])
    }
  })

  it('cerrar: exige sesión y número, y el que se cerró ya no entra', async () => {
    const cerrar = (numero?: string) => {
      const p = request(server).post('/api/v1/dashboard/envios/cerrar').set('Authorization', sesion(duena))
      return numero ? p.set('Idempotency-Key', numero) : p
    }
    expect((await request(server).post('/api/v1/dashboard/envios/cerrar').set('Idempotency-Key', numeroNuevo())).status).toBe(401)
    expect((await cerrar()).status).toBe(400)

    const nunca = numeroNuevo()
    const cerrado = await cerrar(nunca)
    expect([cerrado.status, estado(cerrado), cerrado.body.code]).toEqual([409, 'cerrado', 'ENVIO_CERRADO'])
    const tarde = await crearGrupo('Llegó tarde', nunca)
    expect([tarde.status, estado(tarde), await cuantos('Llegó tarde')]).toEqual([409, 'cerrado', 0])

    const numero = numeroNuevo()
    const uno = await crearGrupo('Sí llegó', numero)
    const pregunta = await cerrar(numero)
    expect([pregunta.status, estado(pregunta), pregunta.body]).toEqual([201, 'hecho', uno.body])
    expect(await cuantos('Sí llegó')).toBe(1)
  })

  it('el navegador puede leer los dos encabezados', () => {
    expect(getCorsConfig('production').exposedHeaders).toEqual(expect.arrayContaining(['X-Envio-Unico', 'X-Envio-Estado']))
    expect(getCorsConfig('production').allowedHeaders).toContain('Idempotency-Key')
  })
})

describe('qué contesta la repetición', () => {
  const GRANDE = 'x'.repeat(5 * 1024 * 1024 + 1)
  let hechas = 0
  let soltar: () => void = () => undefined
  let pasar: () => void = () => undefined
  let enLaPuerta = 0
  let rutas: Server

  const casos: Record<string, (req: Request, res: Response) => unknown> = {
    json: (req, res) => res.status(201).json({ vez: hechas, llave: req.get('Idempotency-Key') ?? null }),
    vacio: (_req, res) => res.status(204).send(),
    rechazo: (_req, res) => res.status(400).json({ message: 'El nombre es obligatorio' }),
    falla: (_req, res) => res.status(500).json({ message: `Falló ${hechas}` }),
    texto: (_req, res) => res.type('text/plain').send(`Listo ${hechas}`),
    archivo: (_req, res) => res.type('application/pdf').send(Buffer.from([0, 255, 13, 10, hechas])),
    partes: (_req, res) => {
      res.write('a')
      res.end('b')
    },
    grande: (_req, res) => res.send(GRANDE),
    lento: async (_req, res) => {
      await new Promise<void>(listo => (soltar = listo))
      res.status(201).json({ vez: hechas })
    },
    contestaYTruena: (_req, res) => {
      res.status(201).json({ vez: hechas })
      throw new Error('después de contestar')
    },
  }

  beforeAll(async () => {
    const chica = express()
    chica.use(recibirEnvio)
    // Lo que tarda en revisar la sesión: el envío ya llegó y todavía no se aparta.
    chica.use((req, res, next) => {
      const como = req.get('x-revisando')
      if (!como) return next()
      enLaPuerta++
      if (como === 'rechaza') return res.status(429).json({ message: 'Demasiadas peticiones' })
      pasar = next
    })
    chica.use((req, _res, next) => {
      const actor = req.get('x-actor')
      req.authContext = {
        userId: req.get('x-quien') ?? duena,
        realUserId: actor ?? req.get('x-quien') ?? duena,
        orgId,
        venueId: req.get('x-sucursal') ?? venueId,
        role: 'OWNER',
      } as any
      next()
    })
    // Dos veces a propósito: hay rutas del panel que revisan la sesión dos veces en la misma petición.
    chica.use(envioUnico, envioUnico)
    chica.all('/:caso', (req, res, next) => {
      hechas++
      Promise.resolve()
        .then(() => casos[req.params.caso](req, res))
        .catch(next)
    })
    chica.use((_error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
      if (!res.headersSent) res.status(500).json({ message: 'segunda respuesta' })
    })
    rutas = chica.listen(0, '127.0.0.1')
    await new Promise<void>(listo => rutas.once('listening', () => listo()))
  })
  afterAll(() => new Promise<void>(listo => void rutas.close(() => listo())))
  beforeEach(() => {
    hechas = 0
  })
  afterEach(() => jest.restoreAllMocks())

  const mandar = (caso: string, numero: string, cabeceras: Record<string, string> = {}) =>
    request(rutas).post(`/${caso}`).set('Idempotency-Key', numero).set(cabeceras).buffer(true)
  const fila = (numero: string) => prisma.panelEnvio.findUniqueOrThrow({ where: { id: createHash('sha256').update(numero).digest('hex') } })

  it.each(['json', 'vacio', 'rechazo', 'falla', 'texto', 'archivo', 'contestaYTruena'])(
    '%s: la misma respuesta, sin volver a hacerlo',
    async caso => {
      const numero = numeroNuevo()
      const uno = await mandar(caso, numero)
      const dos = await mandar(caso, numero)
      expect([estado(uno), estado(dos), hechas]).toEqual(['nuevo', 'hecho', 1])
      expect(dos.status).toBe(uno.status)
      expect(dos.headers['content-type']).toBe(uno.headers['content-type'])
      expect([dos.body, dos.text]).toEqual([uno.body, uno.text])
    },
  )

  it('la ruta no ve el número: para ella es una petición sin llave', async () => {
    expect((await mandar('json', numeroNuevo())).body).toEqual({ vez: 1, llave: null })
    const ajena = randomUUID()
    expect((await mandar('json', ajena)).body).toEqual({ vez: 2, llave: ajena })
  })

  it('leer no aparta nada', async () => {
    const numero = numeroNuevo()
    const r = await request(rutas).get('/json').set('Idempotency-Key', numero)
    expect([estado(r), r.body.llave]).toEqual([undefined, numero])
  })

  it('mientras se está haciendo: «en curso»; al terminar, su respuesta', async () => {
    const numero = numeroNuevo()
    const primera = mandar('lento', numero).then(r => r)
    while (hechas === 0) await new Promise(r => setTimeout(r, 5))
    const encima = await mandar('lento', numero)
    expect([encima.status, estado(encima), encima.body.code]).toEqual([409, 'en-curso', 'ENVIO_EN_CURSO'])
    soltar()
    expect((await primera).status).toBe(201)
    const despues = await mandar('lento', numero)
    expect([despues.status, estado(despues), hechas]).toEqual([201, 'hecho', 1])
  })

  it('se corta la conexión antes de contestar: igual queda anotado', async () => {
    const numero = numeroNuevo()
    const cliente = connect((rutas.address() as AddressInfo).port, '127.0.0.1')
    let recibido = ''
    cliente.on('data', d => (recibido += d))
    cliente.write(`POST /lento HTTP/1.1\r\nHost: x\r\nIdempotency-Key: ${numero}\r\nContent-Length: 0\r\n\r\n`)
    while (hechas === 0) await new Promise(r => setTimeout(r, 5))
    cliente.destroy()
    await new Promise(r => setTimeout(r, 50)) // que el SERVIDOR lo note
    soltar()
    let r = await mandar('lento', numero)
    for (let i = 0; i < 100 && estado(r) === 'en-curso'; i++) {
      await new Promise(listo => setTimeout(listo, 10))
      r = await mandar('lento', numero)
    }
    expect([r.status, estado(r), r.body, hechas, recibido]).toEqual([201, 'hecho', { vez: 1 }, 1, ''])
  })

  it.each(['partes', 'grande'])('%s: no se anota, y la repetición lo dice sin volver a hacerlo', async caso => {
    const numero = numeroNuevo()
    const uno = await mandar(caso, numero)
    expect([uno.status, estado(uno)]).toEqual([200, 'nuevo'])
    const dos = await mandar(caso, numero)
    expect([dos.status, estado(dos), dos.body.code, hechas]).toEqual([409, 'sin-saber', 'ENVIO_SIN_SABER', 1])
  })

  it.each([
    ['de otro proceso, hace 1 minuto', 'otro-proceso', 60_000, 'en-curso'],
    ['de otro proceso, hace 4 minutos', 'otro-proceso', 240_000, 'sin-saber'],
  ])('tomado y sin terminar, %s: %s', async (_nombre, arranque, hace, esperado) => {
    const numero = numeroNuevo()
    await mandar('json', numero)
    const { id } = await fila(numero)
    await prisma.panelEnvio.update({
      where: { id },
      data: { arranque, status: null, cuerpo: null, tipo: null, createdAt: new Date(Date.now() - hace) },
    })
    const r = await mandar('json', numero)
    expect([r.status, estado(r), hechas]).toEqual([409, esperado, 1])
  })

  const cerrar = (numero: string, cabeceras: Record<string, string> = {}) => mandar('envios/cerrar', numero, cabeceras)

  it('cerrar mientras se hace: «en curso»; al terminar, su respuesta', async () => {
    const numero = numeroNuevo()
    const primera = mandar('lento', numero).then(r => r)
    while (hechas === 0) await new Promise(r => setTimeout(r, 5))
    expect(estado(await cerrar(numero))).toBe('en-curso')
    soltar()
    await primera
    const r = await cerrar(numero)
    expect([r.status, estado(r), r.body, hechas]).toEqual([201, 'hecho', { vez: 1 }, 1])
  })

  it('cerrar y el original a la vez, 40 veces: o se hizo y nunca dice «cerrado», o dice «cerrado» y no se hizo', async () => {
    const parejas = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const numero = numeroNuevo()
        // `then` es lo que la manda: así la mitad de las veces sale primero el cierre.
        const mandarOriginal = () => mandar('json', numero).then(r => r)
        const mandarCierre = () => cerrar(numero).then(r => r)
        const enOrden = i % 2 ? [mandarOriginal(), mandarCierre()] : [mandarCierre(), mandarOriginal()].reverse()
        const [original, cierre] = await Promise.all(enOrden)
        return { seHizo: estado(original) === 'nuevo', cierre: estado(cierre), alFinal: estado(await cerrar(numero)) }
      }),
    )
    for (const p of parejas) {
      expect(p.alFinal).toBe(p.seHizo ? 'hecho' : 'cerrado')
      expect(p.seHizo ? ['hecho', 'en-curso'] : ['cerrado']).toContain(p.cierre)
    }
    const seHicieron = parejas.filter(p => p.seHizo).length
    expect(hechas).toBe(seHicieron)
    // Se cruzaron de verdad: ganaron unas y otras.
    expect(seHicieron).toBeGreaterThan(0)
    expect(seHicieron).toBeLessThan(40)
  })

  // Codex código r1 #7: arriba cada pareja trae su número; aquí todos pelean por el mismo.
  it('20 originales y 20 cierres del MISMO número a la vez: se hace una vez o ninguna, y al final todos cuentan lo mismo', async () => {
    const desenlaces: string[] = []
    for (let vuelta = 0; vuelta < 12; vuelta++) {
      hechas = 0
      const numero = numeroNuevo()
      const todas = await Promise.all(
        Array.from({ length: 40 }, (_, i) => ((i + vuelta) % 2 ? mandar('json', numero) : cerrar(numero)).then(r => estado(r)!)),
      )
      const { status, arranque } = await fila(numero)
      desenlaces.push(hechas ? 'se hizo' : 'cerrado')
      expect(hechas).toBe(todas.filter(e => e === 'nuevo').length)
      if (hechas) {
        expect([hechas, status]).toEqual([1, 201])
        for (const e of todas) expect(['nuevo', 'hecho', 'en-curso']).toContain(e)
      } else {
        expect([status, arranque]).toEqual([null, 'cerrado'])
        // «En curso»: preguntó mientras el que lo cierra todavía iba a la base. La siguiente pregunta ya sabe.
        for (const e of todas) expect(['cerrado', 'en-curso']).toContain(e)
      }
      expect(estado(await cerrar(numero))).toBe(hechas ? 'hecho' : 'cerrado')
    }
    expect(new Set(desenlaces).size).toBe(2) // ganaron unos y otros
  })

  // Codex código r12 #3: se cortaba la conexión mientras se revisaba la sesión, la pregunta llegaba antes de apartarlo y lo cerraba.
  it('🔴 ya llegó y se está revisando su sesión: preguntar no lo cierra', async () => {
    enLaPuerta = 0
    const numero = numeroNuevo()
    const original = mandar('json', numero, { 'x-revisando': 'tarda' }).then(r => r)
    while (enLaPuerta === 0) await new Promise(r => setTimeout(r, 5))
    expect(estado(await cerrar(numero))).toBe('en-curso')
    pasar()
    expect([estado(await original), hechas]).toEqual(['nuevo', 1])
    expect(estado(await cerrar(numero))).toBe('hecho')
  })

  // Codex código r13 #3: el rechazo de la repetición borraba también la marca del primer intento, y la pregunta lo cerraba.
  it('🔴 el primero sigue en la puerta y la repetición se rechaza: preguntar todavía no lo cierra', async () => {
    enLaPuerta = 0
    const numero = numeroNuevo()
    const original = mandar('json', numero, { 'x-revisando': 'tarda' }).then(r => r)
    while (enLaPuerta === 0) await new Promise(r => setTimeout(r, 5))
    expect((await mandar('json', numero, { 'x-revisando': 'rechaza' })).status).toBe(429)
    expect(estado(await cerrar(numero))).toBe('en-curso')
    pasar()
    expect([estado(await original), hechas]).toEqual(['nuevo', 1])
    expect(estado(await cerrar(numero))).toBe('hecho')
  })

  it('llegó y lo rechazaron antes de empezar: preguntar sí lo cierra', async () => {
    const numero = numeroNuevo()
    expect((await mandar('json', numero, { 'x-revisando': 'rechaza' })).status).toBe(429)
    expect([estado(await cerrar(numero)), hechas]).toEqual(['cerrado', 0])
  })

  it('el que se cerró con la sesión de otra persona, para quien lo pidió también está cerrado', async () => {
    const numero = numeroNuevo()
    expect(estado(await cerrar(numero, { 'x-quien': socia }))).toBe('cerrado')
    expect([estado(await cerrar(numero)), estado(await mandar('json', numero)), hechas]).toEqual(['cerrado', 'cerrado', 0])
  })

  it('cerrar el de otra persona no lo cierra ni lo enseña', async () => {
    const numero = numeroNuevo()
    await mandar('json', numero)
    const r = await cerrar(numero, { 'x-quien': socia })
    expect([r.status, estado(r), r.body.vez]).toEqual([409, 'ajeno', undefined])
  })

  it('cerrar con la base caída no dice nada del envío: 503', async () => {
    const numero = numeroNuevo()
    const espia = jest.spyOn(prisma.panelEnvio, 'createMany').mockRejectedValue(new Error('sin base') as never)
    expect(estado(await cerrar(numero))).toBe('no-disponible')
    espia.mockRestore()
    expect([estado(await mandar('json', numero)), hechas]).toEqual(['nuevo', 1])
  })

  // Todo intento lleva a la persona que tocó «Guardar»: si mientras tanto entró otra en ese navegador, no se hace a su nombre.
  it('sólo se hace con la persona que lo pidió, esté en la sucursal que esté; el cierre no lo exige', async () => {
    const suya = (await request(rutas).get('/json')).headers['x-envio-unico'].slice(0, 8)
    hechas = 0
    const numero = `${numeroNuevo()}_${suya}`
    const otra = await mandar('json', numero, { 'x-quien': socia })
    expect([otra.status, estado(otra), hechas]).toEqual([409, 'ajeno', 0])
    const deOtraSucursal = await mandar('json', numero, { 'x-sucursal': 'otra' })
    expect([deOtraSucursal.status, estado(deOtraSucursal), hechas]).toEqual([201, 'nuevo', 1])
    expect([estado(await mandar('json', numero)), estado(await cerrar(numero)), hechas]).toEqual(['hecho', 'hecho', 1])
    expect(estado(await cerrar(`${numeroNuevo()}_${suya}`, { 'x-quien': socia }))).toBe('cerrado')
  })

  it('sin HTTPS el navegador hace el número sin guiones: también vale', async () => {
    const numero = `envio_${randomUUID().replace(/-/g, '')}`
    expect([estado(await mandar('json', numero)), estado(await mandar('json', numero)), hechas]).toEqual(['nuevo', 'hecho', 1])
  })

  it('la huella de la sesión cambia al entrar en «Ver como»', async () => {
    const huella = async (cabeceras: Record<string, string>) => (await request(rutas).get('/json').set(cabeceras)).headers['x-envio-unico']
    const sola = await huella({ 'x-quien': socia })
    expect(await huella({ 'x-quien': socia })).toBe(sola)
    expect(await huella({ 'x-quien': duena, 'x-actor': socia })).not.toBe(sola)
  })

  // El panel no le cuenta a quien entra después lo que dejó otra persona (hz:dffff673:D9, Codex código r8 #4).
  it('la primera mitad de la huella es la persona, en cualquier sucursal y también en «Ver como»; la otra, su sesión', async () => {
    const huella = async (cabeceras: Record<string, string>) => {
      const h = (await request(rutas).get('/json').set(cabeceras)).headers['x-envio-unico']
      return [h.slice(0, 8), h.slice(8)]
    }
    const [persona, sesionSuya] = await huella({ 'x-quien': socia })
    for (const otraSesion of [
      { 'x-quien': socia, 'x-sucursal': 'otra' },
      { 'x-quien': duena, 'x-actor': socia },
    ] as Record<string, string>[]) {
      const [p, s] = await huella(otraSesion)
      expect([p === persona, s === sesionSuya]).toEqual([true, false])
    }
    expect((await huella({ 'x-quien': duena }))[0]).not.toBe(persona)
  })

  it('la base no deja apartarlo: 503 y no se hace', async () => {
    jest.spyOn(prisma.panelEnvio, 'createMany').mockRejectedValue(new Error('sin base') as never)
    const r = await mandar('json', numeroNuevo())
    expect([r.status, estado(r), r.body.code, hechas]).toEqual([503, 'no-disponible', 'ENVIO_NO_DISPONIBLE', 0])
  })

  it('anotar falla una vez: se reintenta; falla las dos: contesta igual y la repetición dice que no se sabe', async () => {
    const real = prisma.panelEnvio.updateMany.bind(prisma.panelEnvio)
    let fallas = 1
    jest
      .spyOn(prisma.panelEnvio, 'updateMany')
      .mockImplementation(((datos: any) => (fallas-- > 0 ? Promise.reject(new Error('sin base')) : real(datos))) as never)
    const una = numeroNuevo()
    expect((await mandar('json', una)).status).toBe(201)
    expect(estado(await mandar('json', una))).toBe('hecho')

    fallas = 2
    const dos = numeroNuevo()
    expect((await mandar('json', dos)).status).toBe(201)
    expect(estado(await mandar('json', dos))).toBe('sin-saber')
    expect(hechas).toBe(2)
  })

  it('«Ver como»: el número es de la persona de verdad', async () => {
    const numero = numeroNuevo()
    await mandar('json', numero, { 'x-quien': duena, 'x-actor': socia })
    expect(estado(await mandar('json', numero, { 'x-quien': duena }))).toBe('ajeno')
    expect(estado(await mandar('json', numero, { 'x-quien': duena, 'x-actor': socia }))).toBe('hecho')
  })

  it('la fila no trae ni el número ni lo contestado a la vista, y se borra a las 24 h', async () => {
    const numero = numeroNuevo()
    await mandar('rechazo', numero)
    const guardada = await fila(numero)
    expect(JSON.stringify({ ...guardada, cuerpo: null })).not.toContain(numero.slice(6))
    expect(Buffer.from(guardada.cuerpo!).toString('latin1')).not.toContain('obligatorio')

    const job = new McpRetentionJob()
    await job.purgePanelEnvios(new Date(guardada.createdAt.getTime() + 23 * 3_600_000))
    expect(await prisma.panelEnvio.count({ where: { id: guardada.id } })).toBe(1)
    await job.purgePanelEnvios(new Date(guardada.createdAt.getTime() + 25 * 3_600_000))
    expect(await prisma.panelEnvio.count({ where: { id: guardada.id } })).toBe(0)
  })
})
