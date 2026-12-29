/**
 * D19 POR HTTP, como la tableta: `POST /api/v1/mobile/auth/refresh` contra la app real (supertest) y un Postgres real y
 * desechable. Es el recorrido de la Sunmi OrderPAD 3 del 3-nov (sesión cmw10ct72006jwalgs3inxnyv): el aparato renovó con
 * R0, el servidor rotó a S y la respuesta se perdió con el WiFi apagado; al volver la red mandó R0 otra vez.
 *
 * Lo que tiene que pasar (diseño auditado por Codex, `Avoqado/docs/audit/2026-11-03-d19-sesion-respuesta-perdida/`):
 * - R0 tardío → 200 con un refresh NUEVO (ni R0 ni S) y un access que sí entra a una ruta autenticada;
 * - S presentado después (el anulado) → 401, la sesión queda revocada y ese access deja de servir;
 * - si la renovación espera el candado de su familia más que el presupuesto de la transacción → 503
 *   `SESSION_REFRESH_RETRY` (ANDROID e iOS lo tratan como «reintenta»), nada cambia y el reintento entra.
 */
import type { Server } from 'http'
import { StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { hashToken } from '@/services/auth/refreshGrant.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(60_000)

const SUF = `refhttp_${Date.now()}`
const CORREO = `${SUF}@test.local`
const CONTRASENA = 'Clave-de-prueba-1'

/** UN servidor en 127.0.0.1 (patrón de `tests/integration/mobile/kdsCapacidades.test.ts`): supertest no levanta otro. */
let server: Server
let orgId: string
let venueId: string
let staffId: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  orgId = (await prisma.organization.create({ data: { name: `Org ${SUF}`, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V ${SUF}`, slug: `v-${SUF}`, status: 'ACTIVE' } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: CORREO,
        firstName: 'Caja',
        lastName: 'Sunmi',
        password: await bcrypt.hash(CONTRASENA, 4),
        emailVerified: true,
        active: true,
      },
    })
  ).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.CASHIER, active: true } })
})

afterAll(async () => {
  // Sin venue no se creó nada de este archivo: ningún deleteMany corre con filtros vacíos.
  if (!venueId) return
  if (staffId) {
    await prisma.session.deleteMany({ where: { staffId } }) // sus RefreshGrant caen en cascada
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
  }
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

async function entrar(): Promise<{ access: string; refresh: string }> {
  const res = await request(server).post('/api/v1/mobile/auth/login').send({ email: CORREO, password: CONTRASENA })
  expect({ status: res.status, body: res.status === 200 ? null : res.body }).toEqual({ status: 200, body: null })
  return { access: res.body.accessToken, refresh: res.body.refreshToken }
}

const renovar = (refreshToken: string, venueId?: string, sucursalDeLaCaja?: string) =>
  request(server).post('/api/v1/mobile/auth/refresh').send({ refreshToken, venueId, sucursalDeLaCaja })

/** Una ruta autenticada cualquiera del POS (exige `sid` vivo). */
const rutaAutenticada = (access: string) => request(server).get('/api/v1/mobile/auth/passkeys').set('Authorization', `Bearer ${access}`)

/** El SQL del candado de la familia, tal como lo toma `rotateGrant` (lo que se busca en `pg_stat_activity`). */
const SQL_DEL_CANDADO = /pg_advisory_xact_lock\(hashtextextended\('refreshGrant:'/

const grantDe = (refresh: string) => prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(refresh) } })
const sesion = (id: string) => prisma.session.findUniqueOrThrow({ where: { id } })

it('la respuesta se perdió: R0 tardío → 200 con refresh NUEVO que sirve; S presentado después → 401 y la sesión queda revocada', async () => {
  const { refresh: r0 } = await entrar()
  const { sessionId } = await grantDe(r0)

  // 1. Renueva con R0: el servidor rota y contesta S… pero la respuesta nunca llega al aparato.
  const perdida = await renovar(r0)
  expect(perdida.status).toBe(200)
  const s: string = perdida.body.refreshToken

  // 2. El aparato pasa 5 minutos sin red: el consumo de R0 queda fuera de los 60 s.
  await prisma.refreshGrant.update({
    where: { tokenHash: hashToken(r0) },
    data: { consumedAt: new Date(Date.now() - 5 * 60_000), successorEncExpiresAt: new Date(Date.now() - 4 * 60_000) },
  })

  // 3. Vuelve la red y renueva otra vez con R0: 200, misma forma de siempre, con un refresh NUEVO.
  const tardia = await renovar(r0)
  expect({ status: tardia.status, body: tardia.body }).toEqual({
    status: 200,
    // hz:ddfcd1d0:D5: campo nuevo y opcional con la marca de venta de cada sucursal; lo de siempre no cambia.
    body: { success: true, accessToken: expect.any(String), refreshToken: expect.any(String), marcasDeSucursal: expect.any(Array) },
  })
  const n: string = tardia.body.refreshToken
  expect(n).not.toBe(r0)
  expect(n).not.toBe(s)
  expect((await rutaAutenticada(tardia.body.accessToken)).status).toBe(200)
  expect((await sesion(sessionId)).revokedAt).toBeNull()
  // S quedó anulado: consumido y sin sucesor.
  expect(await grantDe(s)).toMatchObject({ rotatedToId: null, revokedAt: null, consumedAt: expect.any(Date) })

  // 4. Alguien presenta S (el anulado): 401, y se revoca la sesión entera…
  expect((await renovar(s)).status).toBe(401)
  expect(await sesion(sessionId)).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'refresh_reuse_detected' })
  // …así que el access que salió del eco tardío ya no sirve, y N tampoco renueva.
  expect((await rutaAutenticada(tardia.body.accessToken)).status).toBe(401)
  expect((await renovar(n)).status).toBe(401)
})

it('si la renovación espera el candado de su familia más de 5 s: 503 SESSION_REFRESH_RETRY, nada cambia y el reintento entra', async () => {
  const { refresh: r0 } = await entrar()
  const { familyId, sessionId } = await grantDe(r0)

  // Otra operación de la MISMA familia toma su candado (y nada más) y lo retiene.
  let soltar: () => void = () => undefined
  const suelto = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pidDelRetenedor = new Promise<number>(r => (avisar = r))
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('refreshGrant:' || ${familyId}, 0))::text`
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(pid))
      await suelto
    },
    { timeout: 30_000 },
  )
  let respuesta: Awaited<ReturnType<typeof renovar>> | undefined
  try {
    const retiene = await aTiempo(pidDelRetenedor, 10_000, 'el retenedor no tomó el candado')
    const enCurso = renovar(r0).then(r => r) // `then` la manda ya
    enCurso.catch(() => undefined)

    // 🔴 Inequívoco (Codex código r2): la renovación YA tiene conexión y está DENTRO de su transacción, bloqueada en el
    // candado de esa familia por el retenedor. Un 503 por falta de conexión del pool (P2028 de `maxWait`) no pasaría
    // por aquí: nunca llegaría a ejecutar el SQL del candado.
    const espera = await esperarBloqueado(prisma, { bloqueadoPor: [retiene], consulta: SQL_DEL_CANDADO, ms: 5_000 })
    expect(espera).toMatchObject({ waitEventType: 'Lock', waitEvent: 'advisory' })
    const desde = Date.now()

    // Se mantiene el candado hasta que vence el presupuesto de la transacción (5 s), con margen…
    await new Promise(r => setTimeout(r, 6_000))
    // …y la renovación SIGUE ahí, esperando ese mismo candado: el tiempo se le fue en la fila del candado.
    const sigue = await esperarBloqueado(prisma, { bloqueadoPor: [retiene], consulta: SQL_DEL_CANDADO, ms: 1_000 })
    expect(sigue?.pid).toBe(espera!.pid)
    expect(Date.now() - desde).toBeGreaterThan(5_000)

    soltar()
    respuesta = await enCurso
  } finally {
    soltar()
    await retenedor
  }

  expect({ status: respuesta?.status, code: respuesta?.body.code }).toEqual({ status: 503, code: 'SESSION_REFRESH_RETRY' })
  // Nada cambió: ni se consumió R0 ni se cerró la sesión…
  expect(await grantDe(r0)).toMatchObject({ consumedAt: null, revokedAt: null })
  expect((await sesion(sessionId)).revokedAt).toBeNull()
  // …y el reintento del aparato, con el MISMO R0, entra.
  expect((await renovar(r0)).status).toBe(200)
})

// hz:4c6cc82a:D19 (Codex r2 #3 y r3 #1): el eco de 60 s devuelve la llave que ya se había emitido, aunque la caja pida ahora OTRA sucursal.
it('la respuesta se perdió y la caja se cambió de sucursal: si le quitan la anterior, sigue en la nueva; si regresa y se la quitan, sale', async () => {
  const norte = await prisma.venue.create({ data: { organizationId: orgId, name: `N ${SUF}`, slug: `n-${SUF}`, status: 'ACTIVE' } })
  await prisma.staffVenue.create({ data: { staffId, venueId: norte.id, role: StaffRole.CASHIER, active: true } })
  const acceso = (enVenue: string, active: boolean) =>
    prisma.staffVenue.updateMany({ where: { staffId, venueId: enVenue }, data: { active } })
  const cuentas = (access: string, enVenue: string) =>
    request(server).get(`/api/v1/mobile/venues/${enVenue}/orders`).set('Authorization', `Bearer ${access}`)
  const desdeLaCaja = (peticion: request.Test) => peticion.set('X-Device-Id', `caja-${SUF}`).set('X-Device-Platform', 'ANDROID')
  const cambiarse = async (refresh: string, a: string) => {
    const r = await desdeLaCaja(renovar(refresh, a))
    expect({ status: r.status, cuentas: (await cuentas(r.body.accessToken, a)).status }).toEqual({ status: 200, cuentas: 200 })
    return r.body.refreshToken as string
  }
  /** Se pierde la respuesta de la renovación automática y, antes de 60 s, se cambia: acceso de `a` con la llave de donde estaba. */
  const cambiarseConLaLlaveAtrasada = async (refresh: string, a: string) => {
    expect((await renovar(refresh)).status).toBe(200) // esta respuesta nunca llega
    return cambiarse(refresh, a)
  }
  try {
    const entrada = await desdeLaCaja(request(server).post('/api/v1/mobile/auth/login')).send({ email: CORREO, password: CONTRASENA })
    const enNorte = await cambiarseConLaLlaveAtrasada(await cambiarse(entrada.body.refreshToken, venueId), norte.id)

    await acceso(venueId, false)
    const sigue = await renovar(enNorte)
    expect({ status: sigue.status, message: sigue.body.message }).toEqual({ status: 200, message: undefined })
    expect((await cuentas(sigue.body.accessToken, norte.id)).status).toBe(200)

    // De regreso a la primera, también con la llave atrasada: ahora le quitan la otra y sigue; le quitan ésta y sale con el motivo.
    await acceso(venueId, true)
    const deRegreso = await cambiarseConLaLlaveAtrasada(sigue.body.refreshToken, venueId)
    await acceso(norte.id, false)
    const conLaSuya = await renovar(deRegreso)
    expect((await cuentas(conLaSuya.body.accessToken, venueId)).status).toBe(200)

    await acceso(norte.id, true)
    await acceso(venueId, false)
    const sale = await renovar(conLaSuya.body.refreshToken)
    expect({ status: sale.status, code: sale.body.code }).toEqual({ status: 401, code: 'VENUE_NOT_OPERATIONAL' })
  } finally {
    await acceso(venueId, true)
    await prisma.terminal.deleteMany({ where: { venueId: { in: [venueId, norte.id] } } })
    await prisma.staffVenue.deleteMany({ where: { staffId, venueId: norte.id } })
  }
})

// hz:4c6cc82a:D19 (Codex, ronda de dirección): llave de A, última entrada en A y acceso sólo en B. Sin que la caja lo diga son el mismo caso.
it('la caja dice dónde está: si se cambió sin internet sigue, y si se quedó en la que perdió sale con el motivo', async () => {
  const norte = await prisma.venue.create({ data: { organizationId: orgId, name: `D ${SUF}`, slug: `d-${SUF}`, status: 'ACTIVE' } })
  await prisma.staffVenue.create({ data: { staffId, venueId: norte.id, role: StaffRole.CASHIER, active: true } })
  try {
    const entrada = await request(server)
      .post('/api/v1/mobile/auth/login')
      .set('X-Device-Id', `caja-d-${SUF}`)
      .set('X-Device-Platform', 'ANDROID')
      .send({ email: CORREO, password: CONTRASENA })
    const enCentro = await renovar(entrada.body.refreshToken, venueId)
    await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { active: false } })

    const seQuedo = await renovar(enCentro.body.refreshToken, undefined, venueId)
    expect({ status: seQuedo.status, code: seQuedo.body.code }).toEqual({ status: 401, code: 'VENUE_NOT_OPERATIONAL' })

    // El rechazo no gastó la llave: la misma, dicha desde la otra, renueva y sirve ahí.
    const seCambio = await renovar(enCentro.body.refreshToken, undefined, norte.id)
    expect(seCambio.status).toBe(200)
    const cuentas = await request(server)
      .get(`/api/v1/mobile/venues/${norte.id}/orders`)
      .set('Authorization', `Bearer ${seCambio.body.accessToken}`)
    expect(cuentas.status).toBe(200)
  } finally {
    await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { active: true } })
    await prisma.terminal.deleteMany({ where: { venueId: { in: [venueId, norte.id] } } })
    await prisma.staffVenue.deleteMany({ where: { staffId, venueId: norte.id } })
  }
})
