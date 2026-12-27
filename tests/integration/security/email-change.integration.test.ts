/**
 * Cambiar el correo del perfil exige demostrar que el correo NUEVO es tuyo — contra Postgres real.
 *
 * 🔴 El defecto (Codex gpt-6-astra, 24-sep): el perfil reemplazaba el correo al instante,
 * conservando `emailVerified` y la contraseña. Un intruso ponía en SU cuenta el correo (aún libre)
 * de otra persona; cuando esa persona entraba con Google, el login la encontraba por correo, la
 * veía verificada y conservaba la contraseña del intruso: los dos compartían la cuenta.
 *
 * Ahora el correo sólo cambia al abrir un enlace firmado que llega AL CORREO NUEVO.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret-email-change'

const enviar = jest.fn().mockResolvedValue(true)
jest.mock('../../../src/services/email.service', () => ({ __esModule: true, default: { sendEmail: (...a: unknown[]) => enviar(...a) } }))

import jwt from 'jsonwebtoken'
import prisma from '../../../src/utils/prismaClient'
import { logAction } from '../../../src/services/dashboard/activity-log.service'
import { confirmarCambioDeCorreo, solicitarCambioDeCorreo } from '../../../src/services/dashboard/cambioDeCorreo.service'
import { _olvidarSuperadmins } from '../../../src/services/access/sesionDeSuperadmin'
import { getCrmAccess } from '../../../src/services/crm/access.service'

const sufijo = `ec${Date.now()}`
const ids: string[] = []

async function persona(nombre: string) {
  const s = await prisma.staff.create({
    data: { email: `${nombre}-${sufijo}@test.mx`, firstName: nombre, lastName: 'Prueba', emailVerified: true, password: 'hash-propio' },
  })
  ids.push(s.id)
  return s
}
/** El token viaja en el enlace del correo: se saca de ahí, como lo haría la persona. */
function tokenDelCorreo(): string {
  const html: string = enviar.mock.calls.at(-1)[0].html
  const m = html.match(/confirm-email-change\?token=([^"&\s<]+)/)
  if (!m) throw new Error('el correo no trae el enlace')
  return decodeURIComponent(m[1])
}

beforeEach(() => enviar.mockClear())

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids } } })
  await prisma.$disconnect()
})

it('🔴 pedir el cambio NO cambia el correo: manda el enlace al correo NUEVO', async () => {
  const yo = await persona('yo')
  const nuevo = `nuevo-${sufijo}@test.mx`
  await solicitarCambioDeCorreo(yo.id, nuevo)

  expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(yo.email)
  expect(enviar).toHaveBeenCalledTimes(1)
  expect(enviar.mock.calls[0][0].to).toBe(nuevo)
})

it('abrir el enlace cambia el correo, lo deja verificado y queda en la bitácora', async () => {
  const yo = await persona('yo2')
  const nuevo = `NUEVO2-${sufijo}@test.mx`
  await solicitarCambioDeCorreo(yo.id, nuevo)
  await confirmarCambioDeCorreo(tokenDelCorreo())

  const despues = await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })
  expect(despues.email).toBe(nuevo.toLowerCase())
  expect(despues.emailVerified).toBe(true)
  // `logAction` está simulado globalmente en integración: se revisa la llamada.
  expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_EMAIL_CHANGED', staffId: yo.id, entityId: yo.id }))
})

it('🔴 un correo que ya usa otra persona no se puede pedir', async () => {
  const yo = await persona('yo3')
  const otra = await persona('otra3')
  await expect(solicitarCambioDeCorreo(yo.id, otra.email)).rejects.toMatchObject({ statusCode: 409 })
  expect(enviar).not.toHaveBeenCalled()
})

it('🔴 si el correo nuevo se ocupó entre pedir y confirmar, el enlace ya no sirve', async () => {
  const yo = await persona('yo4')
  const nuevo = `carrera-${sufijo}@test.mx`
  await solicitarCambioDeCorreo(yo.id, nuevo)
  const token = tokenDelCorreo()
  const ganadora = await prisma.staff.create({ data: { email: nuevo, firstName: 'G', lastName: 'G' } })
  ids.push(ganadora.id)
  await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 409 })
})

it('🔴 un enlace viejo (el correo ya cambió después) no se puede reusar', async () => {
  const yo = await persona('yo5')
  await solicitarCambioDeCorreo(yo.id, `primero-${sufijo}@test.mx`)
  const viejo = tokenDelCorreo()
  await solicitarCambioDeCorreo(yo.id, `segundo-${sufijo}@test.mx`)
  await confirmarCambioDeCorreo(tokenDelCorreo())
  await expect(confirmarCambioDeCorreo(viejo)).rejects.toMatchObject({ statusCode: 400 })
})

it('🔴 un enlace inventado o de sesión no sirve', async () => {
  const yo = await persona('yo6')
  const falso = jwt.sign(
    { sub: yo.id, correoNuevo: `robado-${sufijo}@test.mx`, correoAnterior: yo.email },
    process.env.ACCESS_TOKEN_SECRET!,
  )
  await expect(confirmarCambioDeCorreo(falso)).rejects.toMatchObject({ statusCode: 400 })
  await expect(confirmarCambioDeCorreo('basura')).rejects.toMatchObject({ statusCode: 400 })
})

it('🔴 el enlace NO sirve como sesión: no lo firma la llave de las sesiones', async () => {
  const yo = await persona('yo7')
  await solicitarCambioDeCorreo(yo.id, `sesion-${sufijo}@test.mx`)
  expect(() => jwt.verify(tokenDelCorreo(), process.env.ACCESS_TOKEN_SECRET!, { algorithms: ['HS256'] })).toThrow()
})

describe('segunda pasada de Codex', () => {
  it('🔴 N3: si el correo NO se pudo enviar, pedir el cambio falla (no se promete un enlace que no existe)', async () => {
    const yo = await persona('n3')
    enviar.mockResolvedValueOnce(false)
    await expect(solicitarCambioDeCorreo(yo.id, `n3-nuevo-${sufijo}@test.mx`)).rejects.toMatchObject({ statusCode: 503 })
  })

  it('🔴 N4: el cambio queda en la bitácora CON su organización (si no, el dueño no lo ve)', async () => {
    const yo = await persona('n4')
    const org = await prisma.organization.create({ data: { name: `N4 ${sufijo}`, email: `n4org-${sufijo}@test.mx`, phone: '5555555555' } })
    await prisma.staffOrganization.create({
      data: { staffId: yo.id, organizationId: org.id, role: 'OWNER', isActive: true, isPrimary: true },
    })
    await solicitarCambioDeCorreo(yo.id, `n4-nuevo-${sufijo}@test.mx`)
    await confirmarCambioDeCorreo(tokenDelCorreo())
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'STAFF_EMAIL_CHANGED', staffId: yo.id, organizationId: org.id }),
    )
    await prisma.staffOrganization.deleteMany({ where: { organizationId: org.id } })
    await prisma.organization.delete({ where: { id: org.id } })
  })

  it('🔴 N1: si la dueña cambió su contraseña DESPUÉS de pedirse el cambio, el enlace ya no sirve', async () => {
    // Quien robó una sesión pide cambiar el correo a SU buzón; la dueña recupera su cuenta.
    const yo = await persona('n1')
    await solicitarCambioDeCorreo(yo.id, `n1-ladron-${sufijo}@test.mx`)
    const token = tokenDelCorreo()
    await prisma.staff.update({ where: { id: yo.id }, data: { lastPasswordReset: new Date(Date.now() + 60_000) } })
    await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 400 })
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(yo.email)
  })
})

describe('tercera pasada (25-sep)', () => {
  it('🔴 N1/H4: un cambio de contraseña 2 s DESPUÉS del enlace también lo mata (el margen de 5 s de las sesiones no aplica)', async () => {
    const yo = await persona('n1b')
    await solicitarCambioDeCorreo(yo.id, `n1b-ladron-${sufijo}@test.mx`)
    const token = tokenDelCorreo()
    await prisma.staff.update({ where: { id: yo.id }, data: { lastPasswordReset: new Date(Date.now() + 2_000) } })
    await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 400 })
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(yo.email)
  })

  it('🔴 PEDIR el cambio ya deja rastro en la bitácora, aunque el enlace nunca se abra', async () => {
    const yo = await persona('pedido')
    const nuevo = `pedido-nuevo-${sufijo}@test.mx`
    await solicitarCambioDeCorreo(yo.id, nuevo)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAFF_EMAIL_CHANGE_REQUESTED',
        staffId: yo.id,
        entityId: yo.id,
        data: expect.objectContaining({ correoAnterior: yo.email, correoNuevo: nuevo }),
      }),
    )
  })
})

/**
 * D4 (6-nov): las llaves del CRM se buscan por el correo. Contra el disparador REAL de `PlatformAccess` (L11: apaga las 8 finas
 * en toda escritura que no sube `llavesVersion`): cambiar el correo no le quita a nadie sus llaves, ni las finas.
 */
describe('D4: cambiar el correo conserva las llaves del CRM', () => {
  const FINAS = {
    cerrar: true,
    bajas: true,
    plantillas: true,
    preparar: true,
    mandar: true,
    verCampanas: true,
    equipo: true,
    configurar: true,
  }
  const filas: string[] = []
  async function llaves(email: string, createdById: string) {
    const fila = await prisma.platformAccess.create({
      data: { email, verScope: 'todos', editarScope: 'propios', contactar: true, ...FINAS, createdById },
    })
    filas.push(fila.id)
    return fila
  }
  afterAll(async () => {
    if (filas.length) await prisma.platformAccess.deleteMany({ where: { id: { in: filas } } })
  })

  it('🔴 /crm/me contesta lo mismo antes y después: la fila se muda al correo nuevo con las finas prendidas', async () => {
    const yo = await persona('d4')
    const fila = await llaves(yo.email, yo.id)
    const antes = await getCrmAccess(yo.id) // el primer acceso la reclama
    expect(antes).toMatchObject({ staffId: yo.id, ver: 'todos', editar: 'propios', ...FINAS })

    const nuevo = `d4-nuevo-${sufijo}@test.mx`
    await solicitarCambioDeCorreo(yo.id, nuevo)
    await confirmarCambioDeCorreo(tokenDelCorreo())

    expect(await getCrmAccess(yo.id)).toEqual(antes)
    const guardada = await prisma.platformAccess.findUniqueOrThrow({ where: { id: fila.id } })
    expect(guardada).toMatchObject({ email: nuevo, staffId: yo.id, ...FINAS })
    expect(guardada.llavesVersion).toBeGreaterThan(fila.llavesVersion)
  })

  it('🔴 si el correo nuevo ya tiene OTRAS llaves, no se puede pedir ni confirmar, y nada cambia', async () => {
    const yo = await persona('d4b')
    const mia = await llaves(yo.email, yo.id)
    await getCrmAccess(yo.id)
    const nuevo = `d4b-nuevo-${sufijo}@test.mx`
    await solicitarCambioDeCorreo(yo.id, nuevo) // aún no hay otra fila: sale el enlace
    const token = tokenDelCorreo()
    const otra = await llaves(nuevo, yo.id)

    await expect(solicitarCambioDeCorreo(yo.id, nuevo)).rejects.toMatchObject({ statusCode: 409, code: 'CRM_KEYS_EMAIL_IN_USE' })
    await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 409, code: 'CRM_KEYS_EMAIL_IN_USE' })
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(yo.email)
    expect(await prisma.platformAccess.findUniqueOrThrow({ where: { id: mia.id } })).toMatchObject({ email: yo.email, ...FINAS })
    expect(await prisma.platformAccess.findUniqueOrThrow({ where: { id: otra.id } })).toMatchObject({ staffId: null })
  })

  it('sin llaves propias, el cambio no escribe ninguna fila de llaves', async () => {
    const yo = await persona('d4c')
    await solicitarCambioDeCorreo(yo.id, `d4c-nuevo-${sufijo}@test.mx`)
    await confirmarCambioDeCorreo(tokenDelCorreo())
    expect(await prisma.platformAccess.findUnique({ where: { staffId: yo.id } })).toBeNull()
    expect(await getCrmAccess(yo.id)).toBeNull()
  })
})

it('🔴 hz:4c6cc82a:D1: el pedido queda guardado ANTES de que salga el enlace: quien lo abre al instante ya lo encuentra', async () => {
  const yo = await persona('orden')
  let guardado = false
  jest.mocked(logAction).mockImplementationOnce(async () => {
    await new Promise(r => setTimeout(r, 50))
    guardado = true
  })
  enviar.mockImplementationOnce(async () => {
    expect(guardado).toBe(true)
    return true
  })
  await solicitarCambioDeCorreo(yo.id, `orden-nuevo-${sufijo}@test.mx`)
  expect(enviar).toHaveBeenCalledTimes(1)
})

describe('hz:4c6cc82a:D1 — la cuenta de un SUPERADMIN sólo cambia de correo si el SERVIDOR guardó que lo pidió', () => {
  async function superadmin(nombre: string) {
    const yo = await persona(nombre)
    const org = await prisma.organization.create({ data: { name: nombre, email: `${nombre}org-${sufijo}@test.mx`, phone: '5555555555' } })
    const venue = await prisma.venue.create({ data: { name: nombre, slug: `${nombre}-${sufijo}`, organizationId: org.id } })
    await prisma.staffVenue.create({ data: { staffId: yo.id, venueId: venue.id, role: 'SUPERADMIN', active: true } })
    _olvidarSuperadmins() // la lista se recuerda 60 s
    const limpiar = async () => {
      await prisma.staffVenue.deleteMany({ where: { venueId: venue.id } })
      await prisma.venue.delete({ where: { id: venue.id } })
      await prisma.organization.delete({ where: { id: org.id } })
    }
    return { yo, limpiar }
  }
  /** Lo que hace `logAction` de verdad con lo que se le pasó (aquí está simulado). */
  const guardarPedido = async ({ staffId, action, entity, entityId, data }: any) =>
    void (await prisma.activityLog.create({ data: { staffId, action, entity, entityId, data } }))

  it('🔴 sin SU pedido guardado el enlace no cambia nada; con él, cambia', async () => {
    const { yo, limpiar } = await superadmin('sad1')
    const nuevo = `sad1-nuevo-${sufijo}@test.mx`
    jest.mocked(logAction).mockImplementationOnce(guardarPedido)
    await solicitarCambioDeCorreo(yo.id, nuevo)
    const token = tokenDelCorreo()
    const suyo = await prisma.activityLog.findFirstOrThrow({ where: { staffId: yo.id } })

    await prisma.activityLog.delete({ where: { id: suyo.id } })
    await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 400, code: 'EMAIL_CHANGE_LINK_STALE' })
    // el mismo pedido para otro correo, u otro pedido para el mismo correo, no son el suyo
    await guardarPedido({ ...suyo, data: { ...(suyo.data as object), correoNuevo: `otro-${sufijo}@test.mx` } })
    await guardarPedido({ ...suyo, data: { ...(suyo.data as object), emitidoMs: 1 } })
    await expect(confirmarCambioDeCorreo(token)).rejects.toMatchObject({ statusCode: 400 })
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(yo.email)

    await guardarPedido(suyo)
    await confirmarCambioDeCorreo(token)
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: yo.id } })).email).toBe(nuevo)
    await limpiar()
  })

  it('🔴 si ESTE pedido no se pudo guardar no se manda el enlace, aunque haya otro reciente para el mismo correo', async () => {
    const { yo, limpiar } = await superadmin('sad2')
    const nuevo = `sad2-nuevo-${sufijo}@test.mx`
    jest.mocked(logAction).mockImplementationOnce(guardarPedido)
    await solicitarCambioDeCorreo(yo.id, nuevo)
    expect(enviar).toHaveBeenCalledTimes(1)
    await expect(solicitarCambioDeCorreo(yo.id, nuevo)).rejects.toMatchObject({ statusCode: 503 }) // `logAction` no guarda
    expect(enviar).toHaveBeenCalledTimes(1)
    await limpiar()
  })
})
