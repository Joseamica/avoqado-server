import { getAll, getById, create, update, remove, duplicate } from '../../../../src/services/dashboard/permissionSet.service'
import { prismaMock } from '../../../__helpers__/setup'
import { BadRequestError, NotFoundError } from '../../../../src/errors/AppError'

const mockPermissionSet = (overrides: Record<string, any> = {}) => ({
  id: 'ps-1',
  venueId: 'venue-1',
  name: 'Bar Lead',
  description: 'Permissions for bar team leads',
  permissions: ['products:read', 'shifts:create', 'inventory:read'],
  color: '#7C3AED',
  createdBy: 'staff-1',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  _count: { staffVenues: 3 },
  ...overrides,
})

describe('PermissionSet Service', () => {
  // ==========================================
  // CRUD OPERATIONS
  // ==========================================

  describe('getAll', () => {
    it('should return all permission sets for a venue', async () => {
      const mockSets = [mockPermissionSet(), mockPermissionSet({ id: 'ps-2', name: 'Shift Manager' })]
      prismaMock.permissionSet.findMany.mockResolvedValue(mockSets)

      const result = await getAll('venue-1')

      expect(result).toEqual(mockSets)
      expect(prismaMock.permissionSet.findMany).toHaveBeenCalledWith({
        where: { venueId: 'venue-1' },
        include: { _count: { select: { staffVenues: true } } },
        orderBy: { name: 'asc' },
      })
    })

    it('should return empty array when no permission sets exist', async () => {
      prismaMock.permissionSet.findMany.mockResolvedValue([])

      const result = await getAll('venue-1')

      expect(result).toEqual([])
    })
  })

  describe('getById', () => {
    it('should return a permission set by id', async () => {
      const mock = mockPermissionSet()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mock)

      const result = await getById('venue-1', 'ps-1')

      expect(result).toEqual(mock)
      expect(prismaMock.permissionSet.findFirst).toHaveBeenCalledWith({
        where: { id: 'ps-1', venueId: 'venue-1' },
        include: { _count: { select: { staffVenues: true } } },
      })
    })

    it('should throw NotFoundError when set does not exist', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(null)

      await expect(getById('venue-1', 'nonexistent')).rejects.toThrow(NotFoundError)
    })
  })

  describe('create', () => {
    it('should create a permission set with valid data', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      const mock = mockPermissionSet()
      prismaMock.permissionSet.create.mockResolvedValue(mock)

      const result = await create(
        'venue-1',
        {
          name: 'Bar Lead',
          description: 'Permissions for bar team leads',
          permissions: ['products:read', 'shifts:create', 'inventory:read'],
          color: '#7C3AED',
        },
        'staff-1',
      )

      expect(result).toEqual(mock)
      expect(prismaMock.permissionSet.create).toHaveBeenCalledWith({
        data: {
          venueId: 'venue-1',
          name: 'Bar Lead',
          description: 'Permissions for bar team leads',
          permissions: ['products:read', 'shifts:create', 'inventory:read'],
          color: '#7C3AED',
          createdBy: 'staff-1',
        },
        include: { _count: { select: { staffVenues: true } } },
      })
    })

    it('should throw BadRequestError when max limit reached', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(20)

      await expect(
        create(
          'venue-1',
          {
            name: 'New Set',
            permissions: ['products:read'],
          },
          'staff-1',
        ),
      ).rejects.toThrow(BadRequestError)
    })

    it('should throw BadRequestError for invalid permission format', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)

      await expect(
        create(
          'venue-1',
          {
            name: 'Bad Set',
            permissions: ['not-a-valid-permission'],
          },
          'staff-1',
        ),
      ).rejects.toThrow(BadRequestError)
    })
  })

  describe('update', () => {
    it('should update a permission set', async () => {
      const existing = mockPermissionSet()
      prismaMock.permissionSet.findFirst.mockResolvedValue(existing)
      const updated = mockPermissionSet({ name: 'Updated Name' })
      prismaMock.permissionSet.update.mockResolvedValue(updated)

      const result = await update('venue-1', 'ps-1', { name: 'Updated Name' })

      expect(result.name).toBe('Updated Name')
    })

    it('should throw NotFoundError when set does not exist', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(null)

      await expect(update('venue-1', 'nonexistent', { name: 'X' })).rejects.toThrow(NotFoundError)
    })

    it('should validate permissions when updating them', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())

      await expect(update('venue-1', 'ps-1', { permissions: ['invalid:perm:extra:segments'] })).rejects.toThrow(BadRequestError)
    })
  })

  // «Ver el historial de ventas de todo el equipo» (orders:read-all): un conjunto reemplaza al rol, así que un panel que no
  // conoce el permiso lo guardaría sin él. El servidor lo conserva salvo que quien guarda lo quite a propósito.
  describe('cortesía con el nombre viejo desde un panel de antes de 4d (Codex 4d código r2)', () => {
    it('crear: `tpv-orders:comp` se guarda como `orders:comp`, el nombre que concede', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())

      await create('venue-1', { name: 'Caja', permissions: ['orders:create', 'tpv-orders:comp'], withoutTeamSalesHistory: true }, 'staff-1')

      expect(prismaMock.permissionSet.create.mock.calls[0][0].data.permissions).toEqual(['orders:create', 'orders:comp'])
    })

    it('editar: igual, y si ya traía el nuevo no lo repite', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:create'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', {
        permissions: ['orders:create', 'tpv-orders:comp', 'orders:comp'],
        withoutTeamSalesHistory: true,
      })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data.permissions).toEqual(['orders:create', 'orders:comp'])
    })

    it('editar desde el panel de hoy: apagar «Cortesía» la apaga aunque el conjunto guardara también el nombre viejo, que no se ve (Codex 4d código r3 #1)', async () => {
      const guardada = ['orders:create', 'tpv-orders:comp', 'orders:comp']
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: guardada }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', {
        permissions: ['orders:create', 'tpv-orders:comp'],
        basePermissions: guardada,
        withoutTeamSalesHistory: true,
      })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data.permissions).toEqual(['orders:create'])
    })

    it('editar desde el panel de hoy sin tocar la lista: no escribe permisos aunque guardara el nombre viejo', async () => {
      const guardada = ['orders:create', 'tpv-orders:comp', 'orders:comp']
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: guardada }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', { name: 'Otro', permissions: guardada, basePermissions: guardada, withoutTeamSalesHistory: true })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data.permissions).toBeUndefined()
    })

    it('regresión: una lista sin el nombre viejo se guarda tal cual', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())

      await create('venue-1', { name: 'Caja', permissions: ['orders:create', 'orders:comp'], withoutTeamSalesHistory: true }, 'staff-1')

      expect(prismaMock.permissionSet.create.mock.calls[0][0].data.permissions).toEqual(['orders:create', 'orders:comp'])
    })
  })

  describe('historial del equipo en conjuntos', () => {
    const cuerpo = (extra: Record<string, any> = {}) => ({ name: 'Caja', permissions: ['orders:read', 'payments:create'], ...extra })

    it('🔴 crear desde un panel que no conoce el permiso: se guarda CON el historial del equipo', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())

      await create('venue-1', cuerpo(), 'staff-1')

      expect(prismaMock.permissionSet.create.mock.calls[0][0].data.permissions).toEqual([
        'orders:read',
        'payments:create',
        'orders:read-all',
      ])
    })

    it('crear quitándolo a propósito: se guarda la lista tal cual, y la marca no se guarda', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())

      await create('venue-1', cuerpo({ withoutTeamSalesHistory: true }), 'staff-1')

      const data = prismaMock.permissionSet.create.mock.calls[0][0].data as Record<string, any>
      expect(data.permissions).toEqual(['orders:read', 'payments:create'])
      expect(data).not.toHaveProperty('withoutTeamSalesHistory')
    })

    it('🔴 editar con la lista vieja abierta (sin el permiso): no lo borra', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read', 'orders:read-all'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', { permissions: ['orders:read'] })

      // Queda igual que estaba: ni lo borra ni vuelve a escribir la lista (hz:4f44541a:D3, Codex r3 #4).
      expect(prismaMock.permissionSet.update.mock.calls[0][0].data).not.toHaveProperty('permissions')
    })

    it('editar quitándolo a propósito: se quita', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read', 'orders:read-all'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', { permissions: ['orders:read'], withoutTeamSalesHistory: true })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data).toEqual({ permissions: ['orders:read'] })
    })

    it('🔴 un conjunto ya restringido sigue restringido aunque lo guarde un panel que no conoce el permiso', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', { permissions: ['orders:read', 'products:read'] })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data).toEqual({ permissions: ['orders:read', 'products:read'] })
    })

    it('cambiar sólo el nombre no toca los permisos', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())

      await update('venue-1', 'ps-1', { name: 'Caja de noche' })

      expect(prismaMock.permissionSet.update.mock.calls[0][0].data).toEqual({ name: 'Caja de noche' })
    })
  })

  describe('remove', () => {
    it('should delete a permission set and return affected staff count', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
      prismaMock.permissionSet.delete.mockResolvedValue(mockPermissionSet())

      const result = await remove('venue-1', 'ps-1')

      expect(result).toEqual({ deleted: true, affectedStaff: 3 })
      expect(prismaMock.permissionSet.delete).toHaveBeenCalledWith({ where: { id: 'ps-1' } })
    })

    it('should throw NotFoundError when set does not exist', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(null)

      await expect(remove('venue-1', 'nonexistent')).rejects.toThrow(NotFoundError)
    })
  })

  describe('duplicate', () => {
    it('should duplicate a permission set with a new name', async () => {
      const original = mockPermissionSet()
      prismaMock.permissionSet.findFirst.mockResolvedValue(original)
      prismaMock.permissionSet.count.mockResolvedValue(1)
      const duplicated = mockPermissionSet({ id: 'ps-2', name: 'Bar Lead (Copy)' })
      prismaMock.permissionSet.create.mockResolvedValue(duplicated)

      const result = await duplicate('venue-1', 'ps-1', 'Bar Lead (Copy)', 'staff-1')

      expect(result.name).toBe('Bar Lead (Copy)')
      expect(prismaMock.permissionSet.create).toHaveBeenCalledWith({
        data: {
          venueId: 'venue-1',
          name: 'Bar Lead (Copy)',
          description: original.description,
          permissions: original.permissions,
          color: original.color,
          createdBy: 'staff-1',
        },
        include: { _count: { select: { staffVenues: true } } },
      })
    })

    it('should throw NotFoundError when source does not exist', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(null)

      await expect(duplicate('venue-1', 'nonexistent', 'Copy', 'staff-1')).rejects.toThrow(NotFoundError)
    })

    it('should throw BadRequestError when max limit reached', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
      prismaMock.permissionSet.count.mockResolvedValue(20)

      await expect(duplicate('venue-1', 'ps-1', 'Copy', 'staff-1')).rejects.toThrow(BadRequestError)
    })
  })

  // ==========================================
  // REGRESSION TESTS
  // ==========================================

  describe('Venue isolation', () => {
    it('should always filter by venueId in getAll', async () => {
      prismaMock.permissionSet.findMany.mockResolvedValue([])

      await getAll('venue-specific')

      expect(prismaMock.permissionSet.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-specific' },
        }),
      )
    })

    it('should always filter by venueId in getById', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())

      await getById('venue-specific', 'ps-1')

      expect(prismaMock.permissionSet.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ps-1', venueId: 'venue-specific' },
        }),
      )
    })

    it('should always filter by venueId in remove', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ venueId: 'venue-specific' }))
      prismaMock.permissionSet.delete.mockResolvedValue({})

      await remove('venue-specific', 'ps-1')

      expect(prismaMock.permissionSet.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ps-1', venueId: 'venue-specific' },
        }),
      )
    })
  })
})

// hz:4f44541a:D3 — con un conjunto la persona tiene EXACTAMENTE lo del conjunto (también el dueño): cambiarlo o borrarlo es
// cambiarle sus permisos. Quien es de rango menor no lo hace.
describe('rango de quien usa el conjunto', () => {
  const RANGO_MAYOR = 'Este conjunto lo usa alguien con un rol mayor al tuyo: no lo puedes cambiar.'
  beforeEach(() => {
    prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
    prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
    prismaMock.permissionSet.delete.mockResolvedValue(mockPermissionSet())
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as any)
  })

  it('🔴 un ADMIN no cambia los permisos de un conjunto que usa el DUEÑO: nada se escribe', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-dueno' } as any)
    await expect(update('venue-1', 'ps-1', { permissions: ['products:read'] }, 'ADMIN' as any)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.permissionSet.update).not.toHaveBeenCalled()
    // Busca a alguien de rango mayor entre quienes lo usan, también a la dueña de la organización con una ficha menor.
    const where = (prismaMock.staffVenue.findFirst.mock.calls[0][0] as any).where
    expect(where).toMatchObject({ venueId: 'venue-1', permissionSetId: 'ps-1' })
    expect(where.OR[0].role.in).toEqual(expect.arrayContaining(['OWNER', 'SUPERADMIN']))
    expect(where.OR[0].role.in).not.toContain('ADMIN')
    expect(where.OR[1]).toEqual({ staff: { active: true, venues: { some: { role: 'SUPERADMIN', active: true } } } })
    expect(where.OR[2]).toEqual({
      staff: { organizations: { some: { organizationId: 'org-1', role: 'OWNER', isActive: true } } },
    })
  })

  it('🔴 un ADMIN no borra un conjunto que usa el DUEÑO', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-dueno' } as any)
    await expect(remove('venue-1', 'ps-1', 'ADMIN' as any)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.permissionSet.delete).not.toHaveBeenCalled()
  })

  it('el ADMIN sigue cambiando un conjunto que sólo usan gerentes y meseros', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await update('venue-1', 'ps-1', { permissions: ['products:read'] }, 'ADMIN' as any)
    expect(prismaMock.permissionSet.update).toHaveBeenCalled()
  })

  it('cambiar sólo el nombre o el color no pregunta el rango', async () => {
    await update('venue-1', 'ps-1', { name: 'Otro', color: '#000000' }, 'ADMIN' as any)
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.permissionSet.update).toHaveBeenCalled()
  })

  it('🔴 el editor manda la lista completa sin tocarla al cambiar sólo el nombre: se guarda sin preguntar el rango (Codex r2 #4)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-dueno' } as any) // lo usa el DUEÑO
    const mismaListaEnOtroOrden = [...mockPermissionSet().permissions].reverse()
    await update('venue-1', 'ps-1', { name: 'Otro', permissions: mismaListaEnOtroOrden }, 'ADMIN' as any)
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.permissionSet.update).toHaveBeenCalled()
    // 🔴 Codex r3 #4: tampoco se vuelve a escribir la lista (no pisa un cambio que el dueño acaba de hacer).
    expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data).not.toHaveProperty('permissions')
  })

  it('🔴 renombrar un conjunto con un permiso que quien guarda no puede dar ya no falla (la lista no cambia; Codex r3 #4)', async () => {
    const conUnoMayor = { ...mockPermissionSet(), permissions: [...mockPermissionSet().permissions, 'role-permissions:update'] }
    prismaMock.permissionSet.findFirst.mockResolvedValue(conUnoMayor as any)
    await update('venue-1', 'ps-1', { name: 'Otro', permissions: conUnoMayor.permissions }, 'MANAGER' as any)
    expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data).toEqual({ name: 'Otro' })
  })

  // Codex r4 #1: la pestaña vieja manda la lista que tenía al abrir (`basePermissions`). Si quien guarda no la tocó, sólo
  // renombra: no revive un permiso que el dueño quitó mientras tanto.
  it('🔴 renombrar desde una pestaña vieja (lista sin tocar desde que se abrió) no revive lo que el dueño quitó', async () => {
    const vieja = [...mockPermissionSet().permissions, 'reports:read']
    await update('venue-1', 'ps-1', { name: 'Otro', permissions: vieja, basePermissions: [...vieja].reverse() }, 'ADMIN' as any)
    expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data).toEqual({ name: 'Otro' })
  })

  it('si quien guarda sí cambió la lista desde que la abrió, se escribe', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    const base = mockPermissionSet().permissions
    await update('venue-1', 'ps-1', { permissions: ['products:read'], basePermissions: base }, 'ADMIN' as any)
    expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data).toHaveProperty('permissions')
  })

  it('🔴 #1 el ADMIN tampoco cambia un conjunto que usa alguien que es SUPERADMIN en otra sucursal', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await update('venue-1', 'ps-1', { permissions: ['menu:read'] }, 'ADMIN' as any).catch(() => undefined)
    const { where } = prismaMock.staffVenue.findFirst.mock.calls[0][0] as any
    expect(where.OR).toContainEqual({ staff: { active: true, venues: { some: { role: 'SUPERADMIN', active: true } } } })
  })

  it('el DUEÑO cambia cualquier conjunto que no use un superadmin', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await update('venue-1', 'ps-1', { permissions: ['products:read'] }, 'OWNER' as any)
    const where = (prismaMock.staffVenue.findFirst.mock.calls[0][0] as any).where
    // la dueña de la organización no le queda arriba; quien es SUPERADMIN en otra sucursal sí (Codex r3 #1)
    expect(where.OR).toEqual([
      { role: { in: ['SUPERADMIN'] } },
      { staff: { active: true, venues: { some: { role: 'SUPERADMIN', active: true } } } },
    ])
    expect(prismaMock.permissionSet.update).toHaveBeenCalled()
  })
})
