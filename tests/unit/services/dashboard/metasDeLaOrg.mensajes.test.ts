/**
 * Metas de la organización: lo que el servidor contesta en un 4xx llega tal cual al aviso del panel
 * (hz:f65dda20:D1), así que tiene que venir en español.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { createOrgGoal, deleteOrgGoal, updateOrgGoal } from '../../../../src/services/dashboard/commission/goal-resolution.service'

describe('Metas de la organización · mensajes en español', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' })
  })

  it('una meta repetida (mismo periodo y tipo) lo dice en español', async () => {
    prismaMock.organizationSalesGoalConfig.findUnique.mockResolvedValue({ id: 'meta-1' })

    await expect(createOrgGoal('venue-1', { goal: 1000, goalType: 'AMOUNT', period: 'MONTHLY' })).rejects.toThrow(
      'Ya hay una meta de la organización con ese periodo y tipo. Edita la que ya existe.',
    )
    expect(prismaMock.organizationSalesGoalConfig.create).not.toHaveBeenCalled()
  })

  it('editar o borrar una meta que ya no existe lo dice en español', async () => {
    prismaMock.organizationSalesGoalConfig.findFirst.mockResolvedValue(null)

    await expect(updateOrgGoal('venue-1', 'meta-x', { goal: 5 })).rejects.toThrow('Esa meta ya no existe. Recarga la página.')
    await expect(deleteOrgGoal('venue-1', 'meta-x')).rejects.toThrow('Esa meta ya no existe. Recarga la página.')
  })

  it('una sucursal que no existe lo dice en español', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)

    await expect(createOrgGoal('venue-x', { goal: 1000 })).rejects.toThrow('No encontramos la sucursal.')
  })
})
