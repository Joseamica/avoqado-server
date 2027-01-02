/**
 * Integration Tests: TPV Customer Lookup
 *
 * Tests the customer lookup flow at checkout with real database.
 * Covers: search by phone, email, general search, quick create, recent customers.
 *
 * @see src/services/tpv/customer.tpv.service.ts
 */

import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import * as customerTpvService from '@/services/tpv/customer.tpv.service'
import * as orderTpvService from '@/services/tpv/order.tpv.service'

describe('TPV Customer Lookup - Integration Tests', () => {
  let testVenueId: string
  let testCustomerId: string
  let testCustomerGroupId: string

  // Setup: Create test venue and customers
  beforeAll(async () => {
    // Create test organization
    const org = await prisma.organization.create({
      data: {
        name: 'TPV Customer Test Org',
        email: `tpv-test-${Date.now()}@test.com`,
        phone: '5550000000',
      },
    })

    // Create test venue
    const venue = await prisma.venue.create({
      data: {
        name: 'TPV Customer Test Venue',
        slug: `tpv-customer-test-venue-${Date.now()}`,
        organizationId: org.id,
        address: 'Test Address',
        city: 'Test City',
        state: 'Test State',
        country: 'MX',
        zipCode: '12345',
        timezone: 'America/Mexico_City',
      },
    })
    testVenueId = venue.id

    // Create customer group
    const group = await prisma.customerGroup.create({
      data: {
        venueId: testVenueId,
        name: 'VIP Test',
        color: '#FFD700',
      },
    })
    testCustomerGroupId = group.id

    // Create test customers with variety
    const customer1 = await prisma.customer.create({
      data: {
        venueId: testVenueId,
        firstName: 'María',
        lastName: 'González',
        email: 'maria.test@example.com',
        phone: '5551234567',
        customerGroupId: testCustomerGroupId,
        loyaltyPoints: 500,
        totalVisits: 15,
        totalSpent: 2500,
        lastVisitAt: new Date(),
      },
    })
    testCustomerId = customer1.id

    // Customer with only phone
    await prisma.customer.create({
      data: {
        venueId: testVenueId,
        firstName: 'Carlos',
        lastName: 'Hernández',
        phone: '5559876543',
        loyaltyPoints: 100,
        totalVisits: 5,
        totalSpent: 800,
        lastVisitAt: new Date(Date.now() - 86400000), // Yesterday
      },
    })

    // Customer with only email
    await prisma.customer.create({
      data: {
        venueId: testVenueId,
        firstName: 'Ana',
        lastName: 'López',
        email: 'ana.lopez@test.com',
        loyaltyPoints: 200,
        totalVisits: 8,
        totalSpent: 1200,
        lastVisitAt: new Date(Date.now() - 172800000), // 2 days ago
      },
    })

    // Inactive customer (should not appear in searches)
    await prisma.customer.create({
      data: {
        venueId: testVenueId,
        firstName: 'Inactive',
        lastName: 'Customer',
        phone: '5550000000',
        active: false,
      },
    })
  })

  // Cleanup: Remove test data
  afterAll(async () => {
    // Delete in correct order (foreign key constraints)
    await prisma.customer.deleteMany({ where: { venueId: testVenueId } })
    await prisma.customerGroup.deleteMany({ where: { venueId: testVenueId } })
    await prisma.venue.deleteMany({ where: { id: testVenueId } })
    await prisma.organization.deleteMany({ where: { email: { startsWith: 'tpv-test-' } } })
    await prisma.$disconnect()
  })

  // ==========================================
  // SEARCH BY PHONE
  // ==========================================

  describe('findCustomerByPhone', () => {
    it('should find customer by exact phone number', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '5551234567')

      expect(results).toHaveLength(1)
      expect(results[0].firstName).toBe('María')
      expect(results[0].phone).toBe('5551234567')
      expect(results[0].customerGroup).not.toBeNull()
      expect(results[0].customerGroup?.name).toBe('VIP Test')
    })

    it('should find customer by partial phone number', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '555123')

      expect(results.length).toBeGreaterThanOrEqual(1)
      expect(results[0].phone).toContain('555123')
    })

    it('should normalize phone with dashes/spaces', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '555-123-4567')

      expect(results).toHaveLength(1)
      expect(results[0].firstName).toBe('María')
    })

    it('should NOT return inactive customers', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '5550000000')

      expect(results).toHaveLength(0)
    })

    it('should return empty array for non-existent phone', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '9999999999')

      expect(results).toHaveLength(0)
    })

    it('should respect limit parameter', async () => {
      const results = await customerTpvService.findCustomerByPhone(testVenueId, '555', 1)

      expect(results).toHaveLength(1)
    })
  })

  // ==========================================
  // SEARCH BY EMAIL
  // ==========================================

  describe('findCustomerByEmail', () => {
    it('should find customer by exact email', async () => {
      const results = await customerTpvService.findCustomerByEmail(testVenueId, 'maria.test@example.com')

      expect(results).toHaveLength(1)
      expect(results[0].firstName).toBe('María')
      expect(results[0].email).toBe('maria.test@example.com')
    })

    it('should find customer by partial email (case insensitive)', async () => {
      const results = await customerTpvService.findCustomerByEmail(testVenueId, 'MARIA.TEST')

      expect(results.length).toBeGreaterThanOrEqual(1)
    })

    it('should return empty for non-existent email', async () => {
      const results = await customerTpvService.findCustomerByEmail(testVenueId, 'nonexistent@test.com')

      expect(results).toHaveLength(0)
    })
  })

  // ==========================================
  // GENERAL SEARCH
  // ==========================================

  describe('searchCustomers', () => {
    it('should search by firstName', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, 'María')

      expect(results.length).toBeGreaterThanOrEqual(1)
      expect(results[0].firstName).toBe('María')
    })

    it('should search by lastName', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, 'González')

      expect(results.length).toBeGreaterThanOrEqual(1)
      expect(results[0].lastName).toBe('González')
    })

    it('should search by email', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, 'ana.lopez')

      expect(results.length).toBeGreaterThanOrEqual(1)
      expect(results[0].email).toContain('ana.lopez')
    })

    it('should search by phone', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, '9876543')

      expect(results.length).toBeGreaterThanOrEqual(1)
      expect(results[0].phone).toContain('9876543')
    })

    it('should return empty for query less than 2 characters', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, 'M')

      expect(results).toHaveLength(0)
    })

    // hz:575c6f3a:D3: el teléfono GUARDADO con espacios, guiones o «+52» también se encuentra tecleado junto (la regla del panel).
    it('encuentra una ficha guardada con espacios o «+52» tecleando el número de otra forma (hz:575c6f3a:D3)', async () => {
      const guardadas = await Promise.all([
        prisma.customer.create({ data: { venueId: testVenueId, firstName: 'ConEspacios', phone: '55 5444 3322' } }),
        prisma.customer.create({ data: { venueId: testVenueId, firstName: 'ConLada', phone: '+52 (55) 5777-1100' } }),
      ])
      const nombres = (r: { firstName: string | null }[]) => r.map(c => c.firstName)
      try {
        expect(nombres(await customerTpvService.searchCustomers(testVenueId, '5554443322'))).toEqual(['ConEspacios'])
        expect(nombres(await customerTpvService.searchCustomers(testVenueId, '+52 555 444 3322'))).toEqual(['ConEspacios'])
        expect(nombres(await customerTpvService.searchCustomers(testVenueId, '5557771100'))).toEqual(['ConLada'])
        expect(nombres(await customerTpvService.findCustomerByPhone(testVenueId, '5554443322'))).toEqual(['ConEspacios'])
        expect(nombres(await customerTpvService.findCustomerByPhone(testVenueId, '55 5777 1100'))).toEqual(['ConLada'])
        // Lo de siempre sigue igual: un pedazo del número y una búsqueda corta.
        expect(nombres(await customerTpvService.searchCustomers(testVenueId, '5444'))).toEqual(['ConEspacios'])
        expect(nombres(await customerTpvService.findCustomerByPhone(testVenueId, '555', 10))).toEqual(
          expect.arrayContaining(['María', 'Carlos']),
        )
      } finally {
        await prisma.customer.deleteMany({ where: { id: { in: guardadas.map(g => g.id) } } })
      }
    })

    // hz:575c6f3a:D3 (Codex r1 H2): con más de 5000 coincidencias, la clienta frecuente y ANTIGUA sigue saliendo primero.
    it('con más de 5000 coincidencias del número, sale primero la de más visitas aunque sea la más antigua (hz:575c6f3a:D3)', async () => {
      const frecuente = await prisma.customer.create({
        data: { venueId: testVenueId, firstName: 'Frecuente', phone: '55 7777 8888', totalVisits: 99 },
      })
      await prisma.customer.createMany({
        data: Array.from({ length: 5002 }, (_, i) => ({
          venueId: testVenueId,
          firstName: 'LoteD3',
          phone: `557777${String(i).padStart(4, '0')}`,
        })),
      })
      try {
        expect((await customerTpvService.searchCustomers(testVenueId, '7777', 10))[0].firstName).toBe('Frecuente')
        expect((await customerTpvService.findCustomerByPhone(testVenueId, '7777', 5))[0].firstName).toBe('Frecuente')
      } finally {
        await prisma.customer.deleteMany({ where: { venueId: testVenueId, OR: [{ id: frecuente.id }, { firstName: 'LoteD3' }] } })
      }
    })

    // hz:2d85d6fc:D30: la regla del panel también para el nombre: cada palabra en nombre, apellido o correo, sin importar acentos.
    describe('nombre y apellido juntos, y sin acentos (hz:2d85d6fc:D30)', () => {
      const buscar = async (q: string, sinContacto = false) =>
        (await customerTpvService.searchCustomers(testVenueId, q, 10, sinContacto)).map(c => c.firstName)

      it.each(['Ana López', 'ana lopez', 'LÓPEZ  ana', 'lópez', 'Lopez', 'an lop'])('«%s» encuentra a Ana López', async q => {
        expect(await buscar(q)).toEqual(['Ana'])
        expect(await buscar(q, true)).toEqual(['Ana']) // igual para el puesto que no ve el contacto
      })

      it('todas las palabras tienen que estar: «Ana González» no es nadie', async () => {
        expect(await buscar('Ana González')).toEqual([])
      })

      it('lo de siempre sigue: pedazo del correo, pedazo corto o con puntos del teléfono', async () => {
        expect(await buscar('lopez@test')).toEqual(['Ana'])
        expect(await buscar('lopez@test', true)).toEqual([])
        expect(await buscar('543')).toEqual(['Carlos'])
        const conPuntos = await prisma.customer.create({
          data: { venueId: testVenueId, firstName: 'ConPuntos', lastName: 'Nguyễn', phone: '55.1234.0000' },
        })
        try {
          expect(await buscar('55.1234')).toEqual(['ConPuntos'])
          expect(await buscar('Nguyễn')).toEqual(['ConPuntos']) // una letra que la regla del panel no pliega
        } finally {
          await prisma.customer.delete({ where: { id: conPuntos.id } })
        }
      })

      it('sólo guiones no es un teléfono: no trae a todo el negocio', async () => {
        expect(await buscar('--')).toEqual([])
      })

      it('con más coincidencias que el tope, salen las de más visitas', async () => {
        await prisma.customer.createMany({
          data: Array.from({ length: 14 }, (_, i) => ({
            venueId: testVenueId,
            firstName: `Lote${i}`,
            lastName: 'Núñez',
            totalVisits: i,
          })),
        })
        try {
          expect(await buscar('lote nunez')).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map(i => `Lote${i}`))
        } finally {
          await prisma.customer.deleteMany({ where: { venueId: testVenueId, lastName: 'Núñez' } })
        }
      })
    })

    it('should return results with customer group info', async () => {
      const results = await customerTpvService.searchCustomers(testVenueId, 'María')

      expect(results[0].customerGroup).not.toBeNull()
      expect(results[0].customerGroup?.id).toBe(testCustomerGroupId)
    })
  })

  // ==========================================
  // GET CUSTOMER FOR CHECKOUT
  // ==========================================

  describe('getCustomerForCheckout', () => {
    it('should get customer by ID with full details', async () => {
      const customer = await customerTpvService.getCustomerForCheckout(testVenueId, testCustomerId)

      expect(customer.id).toBe(testCustomerId)
      expect(customer.firstName).toBe('María')
      expect(customer.loyaltyPoints).toBe(500)
      expect(customer.totalVisits).toBe(15)
      expect(customer.totalSpent).toBe(2500)
      expect(customer.customerGroup?.name).toBe('VIP Test')
    })

    it('should throw NotFoundError for non-existent customer', async () => {
      await expect(customerTpvService.getCustomerForCheckout(testVenueId, 'non-existent-id')).rejects.toThrow('not found')
    })

    it('should throw NotFoundError for customer in different venue', async () => {
      await expect(customerTpvService.getCustomerForCheckout('different-venue-id', testCustomerId)).rejects.toThrow('not found')
    })
  })

  // ==========================================
  // QUICK CREATE CUSTOMER
  // ==========================================

  describe('quickCreateCustomer', () => {
    it('should create customer with phone only', async () => {
      const customer = await customerTpvService.quickCreateCustomer(testVenueId, {
        firstName: 'Quick',
        lastName: 'Test',
        phone: '5551111111',
      })

      expect(customer.id).toBeDefined()
      expect(customer.firstName).toBe('Quick')
      expect(customer.phone).toBe('5551111111')
      expect(customer.loyaltyPoints).toBe(0)

      // Cleanup
      await prisma.customer.delete({ where: { id: customer.id } })
    })

    it('should create customer with email only', async () => {
      const customer = await customerTpvService.quickCreateCustomer(testVenueId, {
        firstName: 'Email',
        lastName: 'Only',
        email: 'emailonly@test.com',
      })

      expect(customer.id).toBeDefined()
      expect(customer.email).toBe('emailonly@test.com')

      // Cleanup
      await prisma.customer.delete({ where: { id: customer.id } })
    })

    it('should return existing customer if phone already exists', async () => {
      const result = await customerTpvService.quickCreateCustomer(testVenueId, {
        firstName: 'Duplicate',
        phone: '5551234567', // María's phone
      })

      // Should return María, not create new
      expect(result.firstName).toBe('María')
      expect(result.id).toBe(testCustomerId)
    })

    it('should return existing customer if email already exists', async () => {
      const result = await customerTpvService.quickCreateCustomer(testVenueId, {
        firstName: 'Duplicate',
        email: 'maria.test@example.com', // María's email
      })

      expect(result.firstName).toBe('María')
      expect(result.id).toBe(testCustomerId)
    })

    it('should throw error if neither phone nor email provided', async () => {
      await expect(
        customerTpvService.quickCreateCustomer(testVenueId, {
          firstName: 'No Contact',
        }),
      ).rejects.toThrow('phone or email')
    })

    it('should normalize phone number on create', async () => {
      const customer = await customerTpvService.quickCreateCustomer(testVenueId, {
        phone: '(555) 222-3333',
      })

      expect(customer.phone).toBe('5552223333') // Normalized

      // Cleanup
      await prisma.customer.delete({ where: { id: customer.id } })
    })

    // hz:575c6f3a:D2: la terminal reconoce el mismo teléfono escrito de otra forma (como el panel y el POS desde D9).
    it('regresa a la clienta que ya existe aunque la terminal mande el teléfono con «+52» y espacios', async () => {
      const antes = await prisma.customer.count({ where: { venueId: testVenueId } })
      const result = await customerTpvService.quickCreateCustomer(testVenueId, { firstName: 'Otra vez', phone: '+52 555 123 4567' })

      expect(result.id).toBe(testCustomerId) // María, guardada como «5551234567»
      expect(await prisma.customer.count({ where: { venueId: testVenueId } })).toBe(antes)
    })

    it('regresa a la ficha guardada con espacios cuando la terminal manda los 10 dígitos juntos', async () => {
      const conEspacios = await prisma.customer.create({ data: { venueId: testVenueId, firstName: 'Espacios', phone: '55 5444 3322' } })
      try {
        const result = await customerTpvService.quickCreateCustomer(testVenueId, { phone: '5554443322' })
        expect(result.id).toBe(conEspacios.id)
        expect(await prisma.customer.count({ where: { venueId: testVenueId, firstName: null, phone: '5554443322' } })).toBe(0)
      } finally {
        await prisma.customer.deleteMany({ where: { venueId: testVenueId, phone: { in: ['55 5444 3322', '5554443322'] } } })
      }
    })

    it('unos dígitos sueltos no regresan a otra persona cuyo teléfono los contiene', async () => {
      const result = await customerTpvService.quickCreateCustomer(testVenueId, { phone: '1234567' })
      try {
        expect(result.id).not.toBe(testCustomerId) // María «5551234567» contiene «1234567»
        expect(result.phone).toBe('1234567')
      } finally {
        await prisma.customer.deleteMany({ where: { id: result.id, NOT: { id: testCustomerId } } })
      }
    })
  })

  describe('createAndAddCustomerToOrder (hz:575c6f3a:D2)', () => {
    it('no crea otra ficha si el teléfono ya es de alguien, escrito de otra forma', async () => {
      const order = await prisma.order.create({
        data: {
          venueId: testVenueId,
          orderNumber: `TPV-D2-${Date.now()}`,
          subtotal: 50,
          taxAmount: 0,
          total: 50,
          status: 'PENDING',
          paymentStatus: 'PENDING',
        },
      })
      try {
        const antes = await prisma.customer.count({ where: { venueId: testVenueId } })
        await expect(
          orderTpvService.createAndAddCustomerToOrder(testVenueId, order.id, { firstName: 'Repetida', phone: '+52 (555) 123-4567' }),
        ).rejects.toThrow('Ya existe un cliente con ese teléfono')
        expect(await prisma.customer.count({ where: { venueId: testVenueId } })).toBe(antes)
      } finally {
        await prisma.order.delete({ where: { id: order.id } })
      }
    })
  })

  // ==========================================
  // RECENT CUSTOMERS
  // ==========================================

  describe('getRecentCustomers', () => {
    it('should return customers ordered by lastVisitAt', async () => {
      const results = await customerTpvService.getRecentCustomers(testVenueId)

      expect(results.length).toBeGreaterThanOrEqual(1)
      // María has most recent lastVisitAt
      expect(results[0].firstName).toBe('María')
    })

    it('should respect limit parameter', async () => {
      const results = await customerTpvService.getRecentCustomers(testVenueId, 2)

      expect(results.length).toBeLessThanOrEqual(2)
    })

    it('should only return active customers', async () => {
      const results = await customerTpvService.getRecentCustomers(testVenueId, 100)

      const inactiveCustomer = results.find(c => c.firstName === 'Inactive')
      expect(inactiveCustomer).toBeUndefined()
    })

    it('should include customer group info', async () => {
      const results = await customerTpvService.getRecentCustomers(testVenueId)

      const maria = results.find(c => c.firstName === 'María')
      expect(maria?.customerGroup).not.toBeNull()
      expect(maria?.customerGroup?.name).toBe('VIP Test')
    })
  })

  // ==========================================
  // MULTI-TENANT ISOLATION
  // ==========================================

  describe('Multi-tenant isolation', () => {
    it('should NOT find customers from other venues', async () => {
      const results = await customerTpvService.findCustomerByPhone('other-venue-id', '5551234567')

      expect(results).toHaveLength(0)
    })

    it('should NOT create customer in wrong venue context', async () => {
      const customer = await customerTpvService.quickCreateCustomer(testVenueId, {
        phone: '5553333333',
      })

      // Verify customer belongs to correct venue
      const dbCustomer = await prisma.customer.findUnique({ where: { id: customer.id } })
      expect(dbCustomer?.venueId).toBe(testVenueId)

      // Cleanup
      await prisma.customer.delete({ where: { id: customer.id } })
    })
  })
})
