import { prismaMock } from '@tests/__helpers__/setup'
import { organizacionesDelDueno, panelDeLaSesion } from '@/services/negocios/sucursalesDelDueno'

const membresia = (organizationId: string, role: string) => ({ organizationId, role })

it('organizacionesDelDueno: sólo sus membresías OWNER', () => {
  expect(organizacionesDelDueno([membresia('a', 'OWNER'), membresia('b', 'MEMBER'), membresia('c', 'OWNER')])).toEqual(['a', 'c'])
  expect(organizacionesDelDueno([membresia('b', 'ADMIN')])).toEqual([])
})

it('panelDeLaSesion: los negocios van por su nombre, sin que acentos ni mayúsculas cambien el orden, y no por el de sus sucursales', async () => {
  const duena = { venueId: 'v1', role: 'OWNER' }
  prismaMock.staff.findUnique.mockResolvedValue({ organizations: [membresia('a', 'OWNER')], venues: [duena] } as any)
  // Como las lee la base: por nombre de sucursal.
  prismaMock.venue.findMany.mockResolvedValue([
    { id: 'v1', name: 'Centro', organizationId: 'a', organization: { name: 'Zapatería' }, timezone: 'America/Mexico_City' },
    { id: 'v2', name: 'Norte', organizationId: 'b', organization: { name: 'barbería' }, timezone: 'America/Mexico_City' },
    { id: 'v3', name: 'Oriente', organizationId: 'a', organization: { name: 'Zapatería' }, timezone: 'America/Mexico_City' },
    { id: 'v4', name: 'Sur', organizationId: 'c', organization: { name: 'Ático' }, timezone: 'America/Mexico_City' },
  ] as any)
  const { organizations } = await panelDeLaSesion('s', new Set(['a']))
  expect(organizations).toEqual([
    { id: 'c', name: 'Ático' },
    { id: 'b', name: 'barbería' },
    { id: 'a', name: 'Zapatería' },
  ])
})
