import { Prisma } from '@prisma/client'
import { getAll, getById, create, update, remove, duplicate } from '../../../../src/services/dashboard/permissionSet.service'
import { prismaMock } from '../../../__helpers__/setup'
import * as rangoEnLaSucursal from '../../../../src/services/access/rangoEnLaSucursal'
import { BadRequestError, ConflictError, NotFoundError } from '../../../../src/errors/AppError'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, permisosDeFabrica } from '../../../../src/lib/permissions'
import { abrirComodines } from '../../../../src/lib/permisosDelRol'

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
  // 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): el nombre viejo de la cortesía ya no llega aquí (lo rechaza la ruta,
  // `editorDePermisosAlDia`), y un conjunto existente se edita contra la lista con que se abrió el editor.
  describe('editar contra la lista que se abrió (4d-1)', () => {
    it('🔴 otra persona cambió la lista mientras el editor estaba abierto y quien guarda también la tocó: «Recarga» y no se escribe', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      const r = update(
        'venue-1',
        'ps-1',
        { permissions: ['orders:read', 'orders:comp'], basePermissions: ['orders:read', 'reports:read'] },
        'OWNER' as any,
      )
      await expect(r).rejects.toBeInstanceOf(ConflictError)
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.update).not.toHaveBeenCalled()
    })

    it('la misma lista que se abrió, tocada: se escribe', async () => {
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { permissions: ['orders:read', 'orders:comp'], basePermissions: ['orders:read'] }, 'OWNER' as any)
      expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data.permissions).toEqual(['orders:read', 'orders:comp'])
    })

    it('cambiar sólo el nombre con la lista sin tocar no choca aunque otra persona cambió la lista', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { name: 'Otro', permissions: ['reports:read'], basePermissions: ['reports:read'] }, 'OWNER' as any)
      expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data).toEqual({ name: 'Otro' })
    })

    it('un conjunto que ya traía el nombre viejo guardado: el panel de hoy lo devuelve en su lista y guarda sin él (Codex 4d código r4)', async () => {
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      const guardada = ['orders:read', 'orders:comp', 'tpv-orders:comp']
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: guardada }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { permissions: [...guardada, 'menu:read'], basePermissions: guardada }, 'MANAGER' as any)
      expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data.permissions).toEqual([
        'orders:read',
        'orders:comp',
        'menu:read',
      ])
    })

    it('si otra persona ya lo guardó sin el nombre viejo, la lista con que se abrió no choca por él', async () => {
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read', 'orders:comp'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      const base = ['orders:read', 'orders:comp', 'tpv-orders:comp']
      await update('venue-1', 'ps-1', { permissions: [...base, 'menu:read'], basePermissions: base }, 'OWNER' as any)
      expect(prismaMock.permissionSet.update).toHaveBeenCalled()
    })

    it('crear y duplicar no guardan el nombre viejo', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())
      await create('venue-1', { name: 'Caja', permissions: ['orders:comp', 'tpv-orders:comp'], withoutTeamSalesHistory: true }, 'staff-1')
      expect((prismaMock.permissionSet.create.mock.calls[0][0] as any).data.permissions).toEqual(['orders:comp'])
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:comp', 'tpv-orders:comp'] }))
      await duplicate('venue-1', 'ps-1', 'Copia', 'staff-1', 'MANAGER' as any)
      expect((prismaMock.permissionSet.create.mock.calls[1][0] as any).data.permissions).toEqual(['orders:comp'])
    })

    it('la revisión de rango corre en la transacción del guardado, no en otra conexión (Codex 4d código r4 #5)', async () => {
      const tx = Object.create(prismaMock)
      prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
      const rango = jest.spyOn(rangoEnLaSucursal, 'exigirRangoSobreConjunto').mockResolvedValue(undefined)
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['orders:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { permissions: ['orders:read', 'menu:read'], basePermissions: ['orders:read'] }, 'ADMIN' as any)
      expect(rango).toHaveBeenCalledWith('venue-1', 'ps-1', 'ADMIN', tx)
      rango.mockRestore()
    })

    it('la fila se aparta antes de leerla: dos guardados del mismo conjunto no se cruzan', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { name: 'Otro' })
      const [sql] = prismaMock.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray]
      expect(sql.join('?')).toContain('FOR UPDATE')
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.permissionSet.findFirst.mock.invocationCallOrder[0])
    })
  })

  // hz:1c2e2347:D3: el editor de conjuntos prende y apaga juntas las casillas que se necesitan (como el de puestos). El SERVIDOR
  // rechaza un guardado que DEJA una casilla sin lo que necesita y antes no estaba así; lo que ya venía así (los puestos de
  // fábrica traen «Inicio» sin «Analítica») no bloquea.
  describe('dependencias del editor (hz:1c2e2347:D3)', () => {
    const conRango = () => prismaMock.staffVenue.findFirst.mockResolvedValue(null)

    it('🔴 marcar «Entrar a Caja» sin «Procesar pagos»: «Recarga la página» y no se escribe', async () => {
      conRango()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['payments:read'] }))
      const r = update(
        'venue-1',
        'ps-1',
        { permissions: ['payments:read', 'cash-drawer:pos-section'], basePermissions: ['payments:read'] },
        'OWNER' as any,
      )
      await expect(r).rejects.toBeInstanceOf(ConflictError)
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.update).not.toHaveBeenCalled()
    })

    it('marcarla junto con lo que necesita: se escribe', async () => {
      conRango()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['payments:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      const lista = ['payments:read', 'payments:create', 'cash-drawer:pos-section']
      await update('venue-1', 'ps-1', { permissions: lista, basePermissions: ['payments:read'] }, 'OWNER' as any)
      expect((prismaMock.permissionSet.update.mock.calls[0][0] as any).data.permissions).toEqual(expect.arrayContaining(lista))
    })

    it('🔴 quitar «Ver pagos» dejando «Entrar a Pagos» marcada: «Recarga la página» y no se escribe', async () => {
      conRango()
      const guardada = ['payments:read', 'payments:pos-section']
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: guardada }))
      const r = update('venue-1', 'ps-1', { permissions: ['payments:pos-section'], basePermissions: guardada }, 'OWNER' as any)
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.update).not.toHaveBeenCalled()
    })

    it('🔴 un comodín nuevo que concede algo sin su dependencia también se rechaza', async () => {
      conRango()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['menu:read'] }))
      const r = update('venue-1', 'ps-1', { permissions: ['menu:read', 'area-tickets:*'], basePermissions: ['menu:read'] }, 'OWNER' as any)
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
    })

    it('lo que ya venía sin su dependencia (como un puesto de fábrica) no bloquea al cambiar otra casilla', async () => {
      conRango()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['home:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { permissions: ['home:read', 'menu:read'], basePermissions: ['home:read'] }, 'OWNER' as any)
      expect(prismaMock.permissionSet.update).toHaveBeenCalled()
    })

    // hz:58b9ff48:D2: un conjunto es lista exacta, así que el editor abre cada nivel con sus dependencias YA marcadas (la plantilla
    // cerrada). Se crea igual si llega con sus comodines o abierta en casillas, como la manda el panel.
    const plantillaCerrada = (nivel: 'CASHIER' | 'MANAGER' | 'ADMIN') => [...permisosDeFabrica(nivel)]
    const comoLaMandaElPanel = (nivel: 'CASHIER' | 'MANAGER' | 'ADMIN') => {
      const casillas = new Set(Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE).flat())
      return abrirComodines(plantillaCerrada(nivel)).filter(p => casillas.has(p))
    }
    it.each(['CASHIER', 'MANAGER', 'ADMIN'] as const)('crear la plantilla cerrada del nivel %s tal cual: se crea', async nivel => {
      for (const permissions of [plantillaCerrada(nivel), comoLaMandaElPanel(nivel)]) {
        prismaMock.permissionSet.count.mockResolvedValue(0)
        prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())
        await create('venue-1', { name: 'Caja', permissions, nivel }, 'staff-1')
        expect(prismaMock.permissionSet.create).toHaveBeenCalled()
        prismaMock.permissionSet.create.mockClear()
      }
    })

    // La fábrica cruda de un panel viejo: «Inicio» sin la «Analítica» que necesita.
    const cruda = (nivel: 'CASHIER' | 'MANAGER' | 'ADMIN') => DEFAULT_PERMISSIONS[nivel].filter(p => !p.startsWith('analytics:'))
    // Codex r1 #3 (de D3) decía que la fábrica cruda trae huecos («Inicio» sin «Analítica»). Con lista exacta esa persona no podría
    // usar «Inicio»: sólo la manda un panel de antes de D2, y recibe «Recarga la página».
    it.each(['CASHIER', 'MANAGER', 'ADMIN'] as const)('🔴 crear la fábrica CRUDA del nivel %s: «Recarga la página»', async nivel => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      const r = create('venue-1', { name: 'Caja', permissions: cruda(nivel), nivel }, 'staff-1')
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.create).not.toHaveBeenCalled()
    })

    it('🔴 crear desde un nivel con una casilla nueva sin lo que necesita: «Recarga la página» y no se crea', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      const lista = [...DEFAULT_PERMISSIONS.CASHIER.filter(p => p !== 'payments:create'), 'cash-drawer:pos-section']
      const r = create('venue-1', { name: 'Caja', permissions: lista, nivel: 'CASHIER' }, 'staff-1')
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.create).not.toHaveBeenCalled()
    })

    // Codex r1 #1: la lista de partida la pone el SERVIDOR con el nivel; el panel ya no la manda (no puede decir «ya venía así»).
    it('🔴 una lista de partida inventada por quien llama no cuenta como «ya venía así»', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      const lista = ['orders:read', 'cash-drawer:pos-section']
      const r = create('venue-1', { name: 'Caja', permissions: lista, nivel: 'CASHIER', basePermissions: lista } as any, 'staff-1')
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
    })

    // Codex r2 #1: un panel viejo (sin `nivel`) también se revisa. Sólo pasa lo que ya trae alguno de los niveles de fábrica del
    // SERVIDOR (los huecos de fábrica), nunca algo que quien llama diga que «ya venía así».
    it.each(['CASHIER', 'MANAGER', 'ADMIN'] as const)(
      'un panel que no dice de qué nivel partió crea la plantilla cerrada del nivel %s tal cual',
      async nivel => {
        prismaMock.permissionSet.count.mockResolvedValue(0)
        prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())
        await create('venue-1', { name: 'Caja', permissions: plantillaCerrada(nivel) }, 'staff-1')
        expect(prismaMock.permissionSet.create).toHaveBeenCalled()
      },
    )

    it.each(['CASHIER', 'MANAGER', 'ADMIN'] as const)(
      '🔴 un panel que no dice de qué nivel partió, con la fábrica CRUDA de %s: «Recarga la página»',
      async nivel => {
        prismaMock.permissionSet.count.mockResolvedValue(0)
        const r = create('venue-1', { name: 'Caja', permissions: cruda(nivel) }, 'staff-1')
        await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      },
    )

    it('🔴 un panel que no dice de qué nivel partió, con una casilla sin lo que necesita: «Recarga la página» y no se crea', async () => {
      prismaMock.permissionSet.count.mockResolvedValue(0)
      const r = create('venue-1', { name: 'Caja', permissions: ['orders:read', 'cash-drawer:pos-section'] }, 'staff-1')
      await expect(r).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.create).not.toHaveBeenCalled()
    })

    // hz:58b9ff48:D1: «Enviar comandos masivos» ya no necesita «tpv-commands:bulk» (sin casilla, no se podía guardar) sino «Enviar
    // comandos remotos», que su ruta también pide: sin ella, «Recarga la página»; con ella, se guarda.
    it('«Enviar comandos masivos» se guarda con «Enviar comandos remotos» y sin ella no', async () => {
      conRango()
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['tpv:read'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      const sinMando = update(
        'venue-1',
        'ps-1',
        { permissions: ['tpv:read', 'tpv:command:bulk'], basePermissions: ['tpv:read'] },
        'OWNER' as any,
      )
      await expect(sinMando).rejects.toMatchObject({ code: 'EDITOR_DESACTUALIZADO' })
      expect(prismaMock.permissionSet.update).not.toHaveBeenCalled()
      await update(
        'venue-1',
        'ps-1',
        { permissions: ['tpv:read', 'tpv:command', 'tpv:command:bulk'], basePermissions: ['tpv:read'] },
        'OWNER' as any,
      )
      expect(prismaMock.permissionSet.update).toHaveBeenCalled()
    })

    it('cambiar sólo el nombre de un conjunto con una dependencia rota guardada no la revisa', async () => {
      prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet({ permissions: ['payments:pos-section'] }))
      prismaMock.permissionSet.update.mockResolvedValue(mockPermissionSet())
      await update('venue-1', 'ps-1', { name: 'Otro' }, 'OWNER' as any)
      expect(prismaMock.permissionSet.update).toHaveBeenCalled()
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

// hz:58b9ff48:D4: un nombre que ya usa otro conjunto de la sucursal (índice único venueId + name) sale como 409 con su motivo,
// no como un 500 «inesperado».
describe('nombre repetido de un conjunto', () => {
  const choque = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })
  const otroError = () => new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'test' })
  const datos = { name: 'Bar Lead', permissions: ['products:read'] }

  it('🔴 crear con un nombre que ya existe: 409 NOMBRE_REPETIDO con el motivo en llano', async () => {
    prismaMock.permissionSet.count.mockResolvedValue(0)
    prismaMock.permissionSet.create.mockRejectedValue(choque())

    const falla = await create('venue-1', datos, 'staff-1').catch(e => e)

    expect(falla).toBeInstanceOf(ConflictError)
    expect(falla.statusCode).toBe(409)
    expect(falla.code).toBe('NOMBRE_REPETIDO')
    expect(falla.message).toBe('Ya existe un conjunto de permisos con ese nombre. Elige otro.')
  })

  it('🔴 renombrar a un nombre que ya existe: 409 NOMBRE_REPETIDO', async () => {
    prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
    prismaMock.permissionSet.update.mockRejectedValue(choque())

    const falla = await update('venue-1', 'ps-1', { name: 'Shift Manager' }).catch(e => e)

    expect(falla).toBeInstanceOf(ConflictError)
    expect(falla.code).toBe('NOMBRE_REPETIDO')
  })

  it('🔴 duplicar con un nombre que ya existe: 409 NOMBRE_REPETIDO', async () => {
    prismaMock.permissionSet.findFirst.mockResolvedValue(mockPermissionSet())
    prismaMock.permissionSet.count.mockResolvedValue(1)
    prismaMock.permissionSet.create.mockRejectedValue(choque())

    const falla = await duplicate('venue-1', 'ps-1', 'Bar Lead', 'staff-1').catch(e => e)

    expect(falla).toBeInstanceOf(ConflictError)
    expect(falla.code).toBe('NOMBRE_REPETIDO')
  })

  it('cualquier otro error de la base sigue saliendo tal cual (no se disfraza de nombre repetido)', async () => {
    prismaMock.permissionSet.count.mockResolvedValue(0)
    const raro = otroError()
    prismaMock.permissionSet.create.mockRejectedValue(raro)

    await expect(create('venue-1', datos, 'staff-1')).rejects.toBe(raro)
  })
})

// hz:76b83345:D1: «Crear Conjunto» con cualquiera de los tres niveles, guardado por el dueño o el administrador.
describe('techo al guardar un conjunto', () => {
  it.each([
    ['OWNER', 'CASHIER'],
    ['OWNER', 'MANAGER'],
    ['OWNER', 'ADMIN'],
    ['ADMIN', 'CASHIER'],
    ['ADMIN', 'MANAGER'],
    ['ADMIN', 'ADMIN'],
  ] as const)('🔴 %s crea un conjunto con el nivel de %s', async (quien, nivel) => {
    prismaMock.permissionSet.count.mockResolvedValue(0)
    prismaMock.permissionSet.create.mockResolvedValue(mockPermissionSet())

    // Lo que manda el panel al elegir un nivel: la plantilla cerrada (hz:58b9ff48:D2).
    await create('venue-1', { name: 'Nivel', permissions: [...permisosDeFabrica(nivel)], nivel }, 'staff-1', quien)

    expect(prismaMock.permissionSet.create).toHaveBeenCalledTimes(1)
  })

  it('🔒 el administrador con algo que sólo trae el dueño: 403 TECHO_DE_PERMISOS y no se escribe', async () => {
    prismaMock.permissionSet.count.mockResolvedValue(0)

    const falla = await create('venue-1', { name: 'Nivel', permissions: ['staffpay:close'] }, 'staff-1', 'ADMIN').catch(e => e)

    expect(falla.statusCode).toBe(403)
    expect(falla.code).toBe('TECHO_DE_PERMISOS')
    expect(falla.message).toContain('staffpay:close')
    expect(prismaMock.permissionSet.create).not.toHaveBeenCalled()
  })
})
