/**
 * hz:00e03653:D9 — los controladores le dicen al servicio quién lo hizo. Si dejan de mandarlo, la Bitácora vuelve a decir «Sistema» y
 * las pruebas del servicio, que lo reciben a mano, no se enteran (Codex r1 #6).
 */
import { runNow } from '@/controllers/dashboard/auto-reorder.controller'
import { reactivateVenuePlan } from '@/controllers/dashboard/venue.dashboard.controller'
import { deleteRawMaterial } from '@/controllers/dashboard/inventory/rawMaterial.controller'
import { clearTable } from '@/controllers/mobile/table.mobile.controller'
import { runAutoReorderForVenue } from '@/services/dashboard/autoReorder.service'
import * as planState from '@/services/dashboard/planState.service'
import * as insumos from '@/services/dashboard/rawMaterial.service'
import * as mesas from '@/services/tpv/table.tpv.service'

jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn() }))

const PERSONA = 'staff-lupita'
const req = {
  params: { venueId: 'v1', tableId: 'm8', rawMaterialId: 'i1' },
  body: {},
  authContext: { userId: PERSONA, venueId: 'v1' },
} as any
const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as any
const next = jest.fn()

it('liberar una mesa desde el POS', async () => {
  const servicio = jest.spyOn(mesas, 'clearTable').mockResolvedValue(undefined as any)
  await clearTable(req, res)
  expect(servicio).toHaveBeenCalledWith('v1', 'm8', PERSONA)
})

it('borrar un insumo', async () => {
  const servicio = jest.spyOn(insumos, 'deleteRawMaterial').mockResolvedValue(undefined as any)
  await deleteRawMaterial(req, res, next)
  expect(servicio).toHaveBeenCalledWith('v1', 'i1', PERSONA)
})

it('«Ejecutar ahora» del reorden', async () => {
  await runNow(req, res, next)
  expect(runAutoReorderForVenue).toHaveBeenCalledWith('v1', undefined, undefined, 'manual', PERSONA)
})

it('deshacer la cancelación del plan', async () => {
  const servicio = jest.spyOn(planState, 'reactivatePlan').mockResolvedValue({} as any)
  await reactivateVenuePlan(req, res, next)
  expect(servicio).toHaveBeenCalledWith('v1', PERSONA)
})
