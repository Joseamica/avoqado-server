/**
 * hz:de3ca3e4:D1 (salida A, S1) contra Postgres REAL: el número de las cajas de una sucursal.
 *
 *  - Nace en 1 con el primer cambio y sube de uno en uno; una sucursal sin cambios lee 0.
 *  - Dos transacciones a la vez: la segunda espera a que la primera guarde y recibe el número siguiente. El número sigue el orden en
 *    que se GUARDAN los cambios, que es lo que el POS necesita para ordenar dos respuestas.
 *  - Una transacción que se deshace no gasta el número.
 *  - Abrir (también su reintento), cerrar y cambiar la caja de un aparato suben el número una vez; lo rechazado o sin cambio, no.
 *
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import { leerVersionDeCajas, subirVersionDeCajas } from '@/services/shared/versionDeCajas'
import { abrirTurnoDeCaja } from '@/services/shared/turnoDeCaja'
import { closeSession, getCajaActual } from '@/services/mobile/cash-drawer.mobile.service'
import * as memoria from '@/services/shared/cajasAbiertasEnMemoria'
import { fotoDeHoy } from '@/services/shared/cajasAbiertasEnMemoria'
import { setCajaDelAparato } from '@/services/shared/setCajaDelAparato'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'

jest.setTimeout(60_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

// Sin relación con Venue (a propósito): basta un id único por prueba.
const sucursal = () => `ver-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

describe('Versión de las cajas (S1)', () => {
  it('nace en 1, sube de uno en uno, y una sucursal sin cambios lee 0', async () => {
    const venueId = sucursal()
    expect(await leerVersionDeCajas(prisma, venueId)).toBe(0n)
    expect(await subirVersionDeCajas(prisma, venueId)).toBe(1n)
    expect(await subirVersionDeCajas(prisma, venueId)).toBe(2n)
    expect(await leerVersionDeCajas(prisma, venueId)).toBe(2n)
    // Otra sucursal no se mueve.
    expect(await leerVersionDeCajas(prisma, sucursal())).toBe(0n)
  })

  it('dos a la vez: la segunda espera a que la primera guarde y recibe el número siguiente', async () => {
    const venueId = sucursal()
    await subirVersionDeCajas(prisma, venueId) // 1

    let soltarA!: () => void
    const aEspera = new Promise<void>(r => (soltarA = r))
    let aSubio!: () => void
    const aYaSubio = new Promise<void>(r => (aSubio = r))
    const orden: string[] = []

    const a = prisma.$transaction(async tx => {
      const v = await subirVersionDeCajas(tx, venueId)
      aSubio()
      await aEspera
      orden.push('A guarda')
      return v
    })
    await aYaSubio
    const b = prisma.$transaction(async tx => {
      const v = await subirVersionDeCajas(tx, venueId)
      orden.push('B sube')
      return v
    })
    // B no puede terminar mientras A no guarde (la fila está tomada).
    await new Promise(r => setTimeout(r, 300))
    expect(orden).toEqual([])
    soltarA()
    const [va, vb] = await Promise.all([a, b])
    expect(va).toBe(2n)
    expect(vb).toBe(3n)
    expect(orden).toEqual(['A guarda', 'B sube'])
  })

  it('una transacción que se deshace no gasta el número', async () => {
    const venueId = sucursal()
    await subirVersionDeCajas(prisma, venueId) // 1
    await expect(
      prisma.$transaction(async tx => {
        await subirVersionDeCajas(tx, venueId)
        throw new Error('se deshace')
      }),
    ).rejects.toThrow('se deshace')
    expect(await leerVersionDeCajas(prisma, venueId)).toBe(1n)
    expect(await subirVersionDeCajas(prisma, venueId)).toBe(2n)
  })
})

/** Un negocio con la principal y «Barra», sin nada abierto, y un POS en la principal. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Version ${s}`, email: `version-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Version ${s}`, slug: `version-${s}`, seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `version-${s}@staff.test`, firstName: 'Caja', lastName: 'Version', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barraId = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  const terminalId = (
    await prisma.terminal.create({
      data: {
        venueId,
        serialNumber: `SER-${randomUUID().slice(0, 12)}`,
        name: 'POS',
        type: 'POS_ANDROID',
        systemInfo: { versionCode: 900 },
      },
    })
  ).id
  const abrir = (localId: string, startingCash = 500) =>
    abrirTurnoDeCaja({
      venueId,
      staffId,
      staffName: 'Caja Version',
      startingCash,
      source: 'CAJA_MOVIL',
      localId,
      caja: { tipo: 'PRINCIPAL' },
    })
  return { venueId, staffId, barraId, terminalId, abrir }
}

describe('Cada escritor sube el número (S1)', () => {
  it('abrir sube una vez; su reintento también (la foto sale igual, con un número mayor); cerrar sube una vez', async () => {
    const n = await negocio()
    const llave = randomUUID()

    const abierta = await n.abrir(llave)
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(1n)

    await n.abrir(llave) // reintento con la misma llave
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(2n)

    await closeSession({
      venueId: n.venueId,
      staffId: n.staffId,
      staffName: 'Caja',
      actualAmount: 500,
      sessionId: abierta.cashDrawerSessionId,
    })
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(3n)
  })

  it('una apertura rechazada no sube el número', async () => {
    const n = await negocio()
    await expect(n.abrir(randomUUID(), -1)).rejects.toThrow()
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(0n)
  })

  it('cambiar la caja de un aparato sube una vez; elegir la que ya tiene no sube', async () => {
    // Pasar a una caja extra sólo vale con una app que ya entiende varias cajas (hoy la mínima está en null): se sube sólo aquí.
    const antes = VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID
    VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
    try {
      await cambiarYRepetir()
    } finally {
      VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = antes
    }
  })

  async function cambiarYRepetir() {
    const n = await negocio()
    const actor = { staffId: n.staffId, source: 'DASHBOARD' as const }

    const r = await setCajaDelAparato({ venueId: n.venueId, terminalId: n.terminalId, destino: { id: n.barraId }, actor })
    expect(r.cambio).toBe(true)
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(1n)

    const igual = await setCajaDelAparato({ venueId: n.venueId, terminalId: n.terminalId, destino: { id: n.barraId }, actor })
    expect(igual.cambio).toBe(false)
    expect(await leerVersionDeCajas(prisma, n.venueId)).toBe(1n)
  }

  it('el número de una sucursal no se mueve por los cambios de otra', async () => {
    const [a, b] = [await negocio(), await negocio()]
    await a.abrir(randomUUID())
    expect(await leerVersionDeCajas(prisma, a.venueId)).toBe(1n)
    expect(await leerVersionDeCajas(prisma, b.venueId)).toBe(0n)
  })
})

describe('La foto de hoy (S2/S3)', () => {
  it('tras abrir, la foto dice la gaveta abierta con el número que dejó la apertura; tras cerrar, cerrada con el siguiente', async () => {
    const n = await negocio()
    const abierta = await n.abrir(randomUUID())
    expect(await fotoDeHoy(n.venueId, { tipo: 'PRINCIPAL' })).toMatchObject({
      abierta: { sesionId: abierta.cashDrawerSessionId },
      version: '1',
    })
    await closeSession({
      venueId: n.venueId,
      staffId: n.staffId,
      staffName: 'Caja',
      actualAmount: 500,
      sessionId: abierta.cashDrawerSessionId,
    })
    expect(await fotoDeHoy(n.venueId, { tipo: 'PRINCIPAL' })).toMatchObject({ abierta: null, version: '2' })
  })

  it('/current: la sesión y la foto salen de la misma lectura (dicen la misma gaveta y el número de hoy)', async () => {
    const n = await negocio()
    const sinNada = await getCajaActual(n.venueId, false, 'PRINCIPAL')
    expect(sinNada.sesion).toBeNull()
    expect(sinNada.fotoDeLaCaja).toMatchObject({ abierta: null, version: '0' })

    const abierta = await n.abrir(randomUUID())
    const r = await getCajaActual(n.venueId, false, 'PRINCIPAL')
    expect(r.sesion?.id).toBe(abierta.cashDrawerSessionId)
    expect(r.fotoDeLaCaja).toMatchObject({ abierta: { sesionId: abierta.cashDrawerSessionId }, version: '1' })
    expect(() => JSON.stringify(r)).not.toThrow() // sin bigint crudo en la respuesta (r2 #8)
  })

  // Codex a-codigo-r1 #5 y r2 #1: si la transacción falla, /current responde como antes (la sesión) y la foto se lee aparte, fiel a su
  // número (la hoja de ANDROID sólo mira la foto); si su lectura suelta también falla, sale sin foto ni número inventado.
  it('/current: si falla la transacción, la caja sale igual y la foto se lee aparte con su número', async () => {
    const n = await negocio()
    const abierta = await n.abrir(randomUUID())
    const espia = jest.spyOn(memoria, 'leerFotoEn').mockRejectedValueOnce(new Error('se cayó la lectura de aparatos'))
    try {
      const r = await getCajaActual(n.venueId, false, 'PRINCIPAL')
      expect(r.sesion?.id).toBe(abierta.cashDrawerSessionId)
      expect(r.fotoDeLaCaja).toMatchObject({ abierta: { sesionId: abierta.cashDrawerSessionId }, version: '1' })
    } finally {
      espia.mockRestore()
    }
  })

  it('/current: si fallan la transacción y la foto suelta, la caja sale igual, sin foto', async () => {
    const n = await negocio()
    const abierta = await n.abrir(randomUUID())
    const enTx = jest.spyOn(memoria, 'leerFotoEn').mockRejectedValueOnce(new Error('se cayó la lectura'))
    const suelta = jest.spyOn(memoria, 'leerFotoSinTransaccion').mockRejectedValueOnce(new Error('tampoco'))
    try {
      const r = await getCajaActual(n.venueId, false, 'PRINCIPAL')
      expect(r.sesion?.id).toBe(abierta.cashDrawerSessionId)
      expect(r.fotoDeLaCaja).toBeNull()
    } finally {
      enTx.mockRestore()
      suelta.mockRestore()
    }
  })
})
