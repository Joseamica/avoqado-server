/**
 * Huella en lugar del PIN (hz:45c542ef:D1, Codex plan-c-r3 #8): el lector de huellas de una caja se apaga en la BASE cuando la caja
 * se muda de sucursal o su estado pasa a «Retirado» o a «Activa» desde otro (migración `…_terminal_apaga_lector`). Vale para todo
 * escritor: aquí el panel del negocio (`updateTpv`) y un UPDATE directo como los del SUPERADMIN y la migración de terminales.
 * También borra el hash del secreto de la caja (revisión final #2, migración `…_dactilar_secreto_y_texto`): el secreto viejo ya no
 * sirve y hay que activar otra vez.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { updateTerminal } from '@/services/dashboard/terminals.superadmin.service'
import { updateTpv } from '@/services/dashboard/tpv.dashboard.service'

const sello = `lector-${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let otraId: string | undefined
let terminalId: string

async function sucursal(nombre: string) {
  return (
    await prisma.venue.create({
      data: { organizationId: orgId!, name: `${nombre} ${sello}`, slug: `${nombre}-${sello}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
}

/** La caja, en esa sucursal y ese estado, con el lector activado. */
async function cajaActivada(status: 'ACTIVE' | 'RETIRED' | 'MAINTENANCE' | 'INACTIVE', v: string = venueId!) {
  await prisma.terminal.update({ where: { id: terminalId }, data: { venueId: v, status } })
  await prisma.terminal.update({
    where: { id: terminalId },
    data: {
      dactilarActivadaAt: new Date(),
      dactilarActivadaPorStaffVenueId: 'cgerente00000000000000000',
      dactilarSecretoHash: 'a'.repeat(64),
    },
  })
}
const lector = async () =>
  prisma.terminal.findUniqueOrThrow({
    where: { id: terminalId },
    select: { dactilarActivadaAt: true, dactilarActivadaPorStaffVenueId: true, dactilarSecretoHash: true },
  })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${sello}`, email: `${sello}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = await sucursal('centro')
  otraId = await sucursal('norte')
  terminalId = (
    await prisma.terminal.create({ data: { venueId, name: 'Caja 1', type: 'TPV_ANDROID', status: 'ACTIVE', deviceUid: `uid-${sello}` } })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con un id undefined borraría tablas enteras.
  if (!orgId || !venueId || !otraId) return
  await prisma.terminal.deleteMany({ where: { venueId: { in: [venueId, otraId] } } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('mudar la caja a otra sucursal apaga el lector', async () => {
  await cajaActivada('ACTIVE')
  await prisma.terminal.update({ where: { id: terminalId }, data: { venueId: otraId } })
  expect(await lector()).toEqual({ dactilarActivadaAt: null, dactilarActivadaPorStaffVenueId: null, dactilarSecretoHash: null })
})

it('pasar a «Retirado» en el panel del negocio lo apaga, y que Avoqado la regrese a «Activa» también', async () => {
  await cajaActivada('ACTIVE')
  await updateTpv(venueId!, terminalId, { status: 'RETIRED' as any }, { staffId: 'x', role: 'OWNER' })
  expect(await lector()).toMatchObject({ dactilarActivadaAt: null, dactilarSecretoHash: null })

  // Una caja retirada que alguien dejó con la activación vieja (un escritor que no sabe del lector) no la recupera al volver.
  await cajaActivada('RETIRED')
  // De «Retirado» sólo la regresa Avoqado (hz:7d798c6d:D3): el dueño recibe un no, y el lector se apaga con la ruta del SUPERADMIN.
  await expect(updateTpv(venueId!, terminalId, { status: 'ACTIVE' as any }, { staffId: 'x', role: 'OWNER' })).rejects.toThrow('retirada')
  await updateTerminal(terminalId, { status: 'ACTIVE' })
  expect(await lector()).toEqual({ dactilarActivadaAt: null, dactilarActivadaPorStaffVenueId: null, dactilarSecretoHash: null })

  await cajaActivada('MAINTENANCE')
  await prisma.terminal.update({ where: { id: terminalId }, data: { status: 'ACTIVE' } })
  expect(await lector()).toMatchObject({ dactilarActivadaAt: null, dactilarSecretoHash: null })
})

it('lo que no muda la caja ni la pasa a «Retirado» o «Activa» deja el lector como estaba', async () => {
  await cajaActivada('ACTIVE')
  // Otro campo; el mismo estado que ya tenía (el formulario lo reenvía siempre); la misma sucursal.
  await updateTpv(venueId!, terminalId, { name: 'Caja 2', status: 'ACTIVE' as any }, { staffId: 'x', role: 'OWNER' })
  await prisma.terminal.update({ where: { id: terminalId }, data: { venueId } })
  // Un estado que no es «Retirado» ni «Activa».
  await prisma.terminal.update({ where: { id: terminalId }, data: { status: 'MAINTENANCE' } })
  expect(await lector()).toEqual({
    dactilarActivadaAt: expect.any(Date),
    dactilarActivadaPorStaffVenueId: 'cgerente00000000000000000',
    dactilarSecretoHash: 'a'.repeat(64),
  })
})
