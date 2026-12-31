import { SimRegistrationService } from '@/services/serialized-inventory/simRegistration.service'

function makeDb(overrides: any = {}) {
  return {
    organization: { findUnique: jest.fn().mockResolvedValue({ simCustodyEnforcementMode: 'ENFORCE' }) },
    serializedItem: { findMany: jest.fn().mockResolvedValue([]) },
    simRegistrationRequest: {
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'req_1', ...data })),
    },
    simRegistrationRequestItem: { findMany: jest.fn().mockResolvedValue([]) },
    ...overrides,
  } as any
}

describe('SimRegistrationService.isApprovalModeEnabled', () => {
  it('returns true when org is ENFORCE', async () => {
    expect(await new SimRegistrationService(makeDb()).isApprovalModeEnabled('org_1')).toBe(true)
  })
  it('returns false when org is OFF', async () => {
    const db = makeDb({ organization: { findUnique: jest.fn().mockResolvedValue({ simCustodyEnforcementMode: 'OFF' }) } })
    expect(await new SimRegistrationService(db).isApprovalModeEnabled('org_1')).toBe(false)
  })
  it('returns false when org missing', async () => {
    const db = makeDb({ organization: { findUnique: jest.fn().mockResolvedValue(null) } })
    expect(await new SimRegistrationService(db).isApprovalModeEnabled('org_x')).toBe(false)
  })
})

describe('SimRegistrationService.createRequest', () => {
  it('returns bad-format ICCIDs in `invalid` and does not submit them', async () => {
    const res = await new SimRegistrationService(makeDb()).createRequest({
      organizationId: 'org_1',
      requestedByStaffId: 'staff_1',
      registeredFromVenueId: 'venue_1',
      proposedCategoryId: 'cat_1',
      serialNumbers: ['BADFORMAT123'],
    })
    expect(res.invalid).toContain('BADFORMAT123')
    expect(res.submitted).toBe(0)
  })
  it('marks already-existing SerializedItems as duplicates', async () => {
    const db = makeDb({ serializedItem: { findMany: jest.fn().mockResolvedValue([{ serialNumber: '8952140000001234567' }]) } })
    const res = await new SimRegistrationService(db).createRequest({
      organizationId: 'org_1',
      requestedByStaffId: 'staff_1',
      registeredFromVenueId: 'venue_1',
      proposedCategoryId: 'cat_1',
      serialNumbers: ['8952140000001234567'],
    })
    expect(res.duplicates).toContain('8952140000001234567')
    expect(res.submitted).toBe(0)
  })
  it('creates a request for valid new ICCIDs', async () => {
    const res = await new SimRegistrationService(makeDb()).createRequest({
      organizationId: 'org_1',
      requestedByStaffId: 'staff_1',
      registeredFromVenueId: 'venue_1',
      proposedCategoryId: 'cat_1',
      serialNumbers: ['8952140000001234567', '89521400000012345678'],
    })
    expect(res.submitted).toBe(2)
    expect(res.requestId).toBeTruthy()
  })
})

function makeApproveDb(items: any[], orgItems: any[] = []) {
  const yaExisten = new Set(orgItems.map((it: any) => it.serialNumber))
  const txStub = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
    simRegistrationRequest: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'req_1',
        organizationId: 'org_1',
        requestedByStaffId: 'staff_1',
        registeredFromVenueId: 'venue_1',
        proposedCategoryId: 'cat_1',
        status: 'PENDING',
        items,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    simRegistrationRequestItem: {
      updateMany: jest.fn().mockImplementation(({ where }: any) => Promise.resolve({ count: where.id.in.length })),
      findMany: jest.fn().mockResolvedValue(items.map((it: any) => ({ status: it._finalStatus ?? it.status }))),
    },
    serializedItem: {
      createManyAndReturn: jest
        .fn()
        .mockImplementation(({ data }: any) =>
          Promise.resolve(
            data
              .filter((d: any) => !yaExisten.has(d.serialNumber))
              .map((d: any) => ({ id: `item_${d.serialNumber}`, serialNumber: d.serialNumber })),
          ),
        ),
    },
  }
  const db: any = { $transaction: jest.fn().mockImplementation(async (fn: any) => fn(txStub)) }
  return { db, txStub }
}

describe('SimRegistrationService.approve', () => {
  it('creates the approved SIMs in ADMIN_HELD, in a single write', async () => {
    const { db, txStub } = makeApproveDb([{ id: 'it_1', serialNumber: '8952140000001234567', status: 'PENDING', _finalStatus: 'APPROVED' }])
    const res = await new (require('@/services/serialized-inventory/simRegistration.service').SimRegistrationService)(db).approve({
      organizationId: 'org_1',
      requestId: 'req_1',
      reviewedByStaffId: 'owner_1',
      categoryId: 'cat_1',
    })
    expect(txStub.serializedItem.createManyAndReturn).toHaveBeenCalledTimes(1)
    const createArg = txStub.serializedItem.createManyAndReturn.mock.calls[0][0].data[0]
    expect(createArg.custodyState).toBe('ADMIN_HELD')
    expect(createArg.organizationId).toBe('org_1')
    expect(createArg.createdBy).toBe('staff_1')
    expect(res.approved).toBe(1)
  })

  it('marks as DUPLICATE the SIMs the database skipped because they already existed', async () => {
    const { db, txStub } = makeApproveDb(
      [{ id: 'it_1', serialNumber: '8952140000001234567', status: 'PENDING', _finalStatus: 'DUPLICATE' }],
      [{ serialNumber: '8952140000001234567' }],
    )
    const res = await new (require('@/services/serialized-inventory/simRegistration.service').SimRegistrationService)(db).approve({
      organizationId: 'org_1',
      requestId: 'req_1',
      reviewedByStaffId: 'owner_1',
      categoryId: 'cat_1',
    })
    expect(txStub.simRegistrationRequestItem.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['it_1'] } },
      data: { status: 'DUPLICATE' },
    })
    expect(res.approved).toBe(0)
    expect(res.duplicates).toBe(1)
  })

  it('throws REQUEST_NOT_FOUND when request belongs to another org', async () => {
    const { db } = makeApproveDb([{ id: 'it_1', serialNumber: '8952140000001234567', status: 'PENDING' }])
    db.$transaction = jest.fn().mockImplementation(async (fn: any) =>
      fn({
        $queryRaw: jest.fn(),
        simRegistrationRequest: { findUnique: jest.fn().mockResolvedValue({ id: 'req_1', organizationId: 'OTHER', items: [] }) },
      }),
    )
    await expect(
      new (require('@/services/serialized-inventory/simRegistration.service').SimRegistrationService)(db).approve({
        organizationId: 'org_1',
        requestId: 'req_1',
        reviewedByStaffId: 'owner_1',
        categoryId: 'cat_1',
      }),
    ).rejects.toThrow('REQUEST_NOT_FOUND')
  })
})

describe('SimRegistrationService.reject', () => {
  it('marks items REJECTED with reason and creates no SerializedItem', async () => {
    const { db, txStub } = makeApproveDb([{ id: 'it_1', serialNumber: '8952140000001234567', status: 'PENDING', _finalStatus: 'REJECTED' }])
    const res = await new (require('@/services/serialized-inventory/simRegistration.service').SimRegistrationService)(db).reject({
      organizationId: 'org_1',
      requestId: 'req_1',
      reviewedByStaffId: 'owner_1',
      reason: 'ICCID ilegible',
    })
    expect(txStub.serializedItem.createManyAndReturn).not.toHaveBeenCalled()
    expect(txStub.simRegistrationRequestItem.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['it_1'] } },
      data: { status: 'REJECTED', rejectionReason: 'ICCID ilegible' },
    })
    expect(res.rejected).toBe(1)
  })
})

describe('SimRegistrationService.createRequest — case-insensitive dedup (Fix 1)', () => {
  it('treats stored lowercase serialNumber as duplicate of uppercase input', async () => {
    // Stored item has lowercase hex suffix; input is uppercased by normalizeSerial.
    // Without the fix, existingSet.has('8952140000001234567F') would miss '8952140000001234567f'.
    const db = makeDb({
      serializedItem: {
        findMany: jest.fn().mockResolvedValue([{ serialNumber: '8952140000001234567f' }]),
      },
    })
    const res = await new SimRegistrationService(db).createRequest({
      organizationId: 'org_1',
      requestedByStaffId: 'staff_1',
      serialNumbers: ['8952140000001234567F'],
    })
    expect(res.duplicates).toContain('8952140000001234567F')
    expect(res.submitted).toBe(0)
  })
})

describe('SimRegistrationService.listPendingPage', () => {
  const item = (id: string, requestId: string) => ({
    id,
    serialNumber: `ICC-${id}`,
    status: 'PENDING',
    requestId,
    request: { id: requestId, requestedByStaffId: 's1' },
  })
  const db = (rows: any[]) => makeDb({ simRegistrationRequestItem: { findMany: jest.fn().mockResolvedValue(rows) } })

  it('pide una página de SIMs con tope aunque le pidan 100000, y dice que hay más', async () => {
    const d = db(Array.from({ length: 201 }, (_, i) => item(`i${i}`, 'r1')))
    const page = await new SimRegistrationService(d).listPendingPage('org_1', { limit: 100000 })
    expect(d.simRegistrationRequestItem.findMany.mock.calls[0][0]).toMatchObject({
      take: 201,
      where: { status: 'PENDING', request: { organizationId: 'org_1', status: 'PENDING' } },
    })
    expect(page.requests[0].items).toHaveLength(200)
    expect(page.nextCursor).toBe('i199')
  })

  it('agrupa por solicitud, sin repetirla, y la última página no trae cursor', async () => {
    const d = db([item('a', 'r1'), item('b', 'r1'), item('c', 'r2')])
    const page = await new SimRegistrationService(d).listPendingPage('org_1', { cursor: 'z', search: ' icc ' })
    expect(page.requests.map(r => [r.id, r.items.map(i => i.id)])).toEqual([
      ['r1', ['a', 'b']],
      ['r2', ['c']],
    ])
    expect(page.nextCursor).toBeNull()
    expect(d.simRegistrationRequestItem.findMany.mock.calls[0][0]).toMatchObject({
      cursor: { id: 'z' },
      take: 51,
      where: { serialNumber: { contains: 'ICC' }, id: { not: 'z' } },
    })
  })
})
