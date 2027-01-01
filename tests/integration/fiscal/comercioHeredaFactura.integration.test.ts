/**
 * hz:0e700fcf:D1 y hz:9d7aece9:D2: qué factura cada comercio, con la base real. El negocio tiene UN interruptor para el QR del ticket; un
 * comercio agregado es una excepción que no toca a los demás y que se puede regresar. Dos sucursales cobran con la MISMA cuenta y cada una
 * decide la suya.
 * hz:9d7aece9:D3: lo mismo para la factura global, y desde cuándo cuenta (`globalDesde`).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  COMERCIO_YA_AGREGADO,
  COMERCIO_YA_QUITADO,
  QUITAR_COMERCIO_VARIOS_RFC,
  MOTIVO_GLOBAL_VARIOS_RFC,
  getFiscalConfig,
  quitarComercio,
  upsertEmisor,
  upsertMerchantFiscalConfig,
} from '@/services/fiscal/fiscalConfig.service'

describe('agregar un comercio en Facturación (base real)', () => {
  const f = `hereda-${randomUUID()}`
  const cuenta = `${f}-compartida`
  const deLaOrg = `${f}-org`
  const deLaTerminal = `${f}-terminal`
  const venue = { A: `${f}-A`, B: `${f}-B` }
  const rfc = { A: `${f}-rfcA`, B: `${f}-rfcB` }

  const crearRfc = (s: 'A' | 'B', id: string, clave = 'AAA010101AAA') =>
    prisma.fiscalEmisor.create({
      data: {
        id,
        venueId: venue[s],
        rfc: clave,
        legalName: f,
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        autofacturaSinComercio: true,
        csdStatus: 'ACTIVE',
      },
    })

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: f, name: f, email: `${f}@example.test`, phone: '5500000000' } })
    await prisma.paymentProvider.create({ data: { id: f, code: f, name: f, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
    for (const id of [cuenta, deLaOrg, deLaTerminal])
      await prisma.merchantAccount.create({
        data: { id, providerId: f, externalMerchantId: id, displayName: id, credentialsEncrypted: {} },
      })
    await prisma.organizationPaymentConfig.create({ data: { organizationId: f, primaryAccountId: deLaOrg } })
    for (const s of ['A', 'B'] as const)
      await prisma.venue.create({ data: { id: venue[s], organizationId: f, name: venue[s], slug: venue[s], seatCapExempt: true } })
  })
  const SIN_COMISION = { feePercentage: 0, feeAmount: 0, netAmount: 100 }
  const LLAVES = (id: string) => ({ publicKey: `pk_${id}`, secretKeyHash: id, providerCredentials: {} })
  const borrarCobros = async () => {
    await prisma.order.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.ecommerceMerchant.deleteMany({ where: { venue: { organizationId: f } } })
  }

  beforeEach(async () => {
    await borrarCobros()
    await prisma.merchantAccount.updateMany({ where: { providerId: f }, data: { active: true } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.terminal.deleteMany({ where: { venue: { organizationId: f } } })
    for (const s of ['A', 'B'] as const) {
      await prisma.venuePaymentConfig.create({ data: { venueId: venue[s], primaryAccountId: cuenta } })
      await crearRfc(s, rfc[s])
    }
  })
  afterAll(async () => {
    await borrarCobros()
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.organizationPaymentConfig.deleteMany({ where: { organizationId: f } })
    await prisma.terminal.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.activityLog.deleteMany({ where: { OR: [{ organizationId: f }, { venueId: { in: Object.values(venue) } }] } })
    await prisma.venue.deleteMany({ where: { organizationId: f } })
    await prisma.merchantAccount.deleteMany({ where: { providerId: f } })
    await prisma.paymentProvider.deleteMany({ where: { id: f } })
    await prisma.organization.deleteMany({ where: { id: f } })
    await prisma.$disconnect()
  })

  const agregar = (s: 'A' | 'B', o: Partial<Parameters<typeof upsertMerchantFiscalConfig>[0]> = {}) =>
    upsertMerchantFiscalConfig({
      venueId: venue[s],
      merchantAccountId: cuenta,
      fiscalEmisorId: rfc[s],
      facturacionEnabled: true,
      includeInGlobal: false,
      ...o,
    })
  const sinLigar = async (s: 'A' | 'B') => (await getFiscalConfig({ venueId: venue[s] })).comerciosSinLigar
  const laFila = (s: 'A' | 'B' = 'A') =>
    prisma.merchantFiscalConfig.findUnique({ where: { venueId_merchantAccountId: { venueId: venue[s], merchantAccountId: cuenta } } })
  const qrDelNegocio = async (s: 'A' | 'B') =>
    (await prisma.fiscalEmisor.findUniqueOrThrow({ where: { id: rfc[s] } })).autofacturaSinComercio
  const unComercio = (id: string, enUso = true) => ({ kind: 'merchantAccount', id, nombre: id, seAgrega: true, enUso })

  it('🔴 dos sucursales con la misma cuenta: cada una agrega la suya y decide lo suyo', async () => {
    await agregar('A', { facturacionEnabled: false, autofacturaEnabled: false })
    expect(await sinLigar('B')).toEqual([unComercio(cuenta)])
    await agregar('B', { includeInGlobal: true })
    expect(await laFila('A')).toMatchObject({ fiscalEmisorId: rfc.A, facturacionEnabled: false, includeInGlobal: false })
    expect(await laFila('B')).toMatchObject({
      fiscalEmisorId: rfc.B,
      facturacionEnabled: true,
      autofacturaEnabled: true,
      includeInGlobal: true,
    })
    expect([await sinLigar('A'), await sinLigar('B')]).toEqual([[], []])
    expect((await getFiscalConfig({ venueId: venue.B })).merchantConfigs.map(c => c.fiscalEmisorId)).toEqual([rfc.B])
  })

  it('🔴 las dos al mismo tiempo ⇒ entran las dos', async () => {
    await Promise.all([agregar('A'), agregar('B')])
    expect([(await laFila('A'))?.fiscalEmisorId, (await laFila('B'))?.fiscalEmisorId]).toEqual([rfc.A, rfc.B])
  })

  it('🔴 ligar el RFC de otra sucursal no se puede', async () => {
    await expect(agregar('B', { fiscalEmisorId: rfc.A })).rejects.toThrow('not found')
    expect(await laFila('B')).toBeNull()
  })

  it('🔴 lo que se le apague a un comercio no toca el interruptor del negocio', async () => {
    await agregar('A')
    expect(await qrDelNegocio('A')).toBe(true)
    await agregar('A', { facturacionEnabled: false, autofacturaEnabled: false })
    expect(await qrDelNegocio('A')).toBe(true)
  })

  it('🔴 la cuenta que sólo tiene asignada una terminal, y la de la organización, también se agregan', async () => {
    await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
    expect(await sinLigar('A')).toEqual(expect.arrayContaining([unComercio(cuenta), unComercio(deLaTerminal)]))
    expect(await agregar('A', { merchantAccountId: deLaTerminal })).toMatchObject({ venueId: venue.A })
    await prisma.venuePaymentConfig.deleteMany({ where: { venueId: venue.B } })
    expect(await sinLigar('B')).toEqual([unComercio(deLaOrg)])
    expect(await agregar('B', { merchantAccountId: deLaOrg })).toMatchObject({ venueId: venue.B })
  })

  it('🔴 cambiar un comercio no mueve su tarjeta de lugar: el siguiente toque caería en otro', async () => {
    await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
    // En el orden contrario al de sus ids: sin orden propio, la base los contesta por el id o por el último guardado.
    const enOrden = [cuenta, deLaTerminal].sort().reverse()
    for (const merchantAccountId of enOrden) await agregar('A', { merchantAccountId })
    const tarjetas = async () => (await getFiscalConfig({ venueId: venue.A })).merchantConfigs
    expect((await tarjetas()).map(c => c.merchantAccountId)).toEqual(enOrden)
    await agregar('A', { merchantAccountId: enOrden[0], configId: (await tarjetas())[0].id, includeInGlobal: true })
    expect((await tarjetas()).map(c => c.merchantAccountId)).toEqual(enOrden)
  })

  it('🔴 una cuenta con la que esta sucursal no cobra no se agrega', async () => {
    await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
    await expect(agregar('B', { merchantAccountId: deLaTerminal })).rejects.toThrow('Merchant not found')
  })

  it('🔴 el que ya se agregó se puede seguir cambiando aunque la terminal ya no lo use', async () => {
    await agregar('A')
    await prisma.venuePaymentConfig.deleteMany({ where: { venueId: venue.A } })
    expect(await agregar('A', { autofacturaEnabled: false })).toMatchObject({ autofacturaEnabled: false })
  })

  /** Una venta de `s` cobrada con esa cuenta (o canal). */
  const cobrada = (s: 'A' | 'B', con: { merchantAccountId: string } | { ecommerceMerchantId: string }, createdAt = new Date()) =>
    prisma.order.create({
      data: {
        venueId: venue[s],
        orderNumber: randomUUID(),
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        payments: {
          create: { venueId: venue[s], ...con, amount: 100, method: 'CREDIT_CARD', status: 'COMPLETED', createdAt, ...SIN_COMISION },
        },
      },
    })

  it('🔴 la cuenta que ya no se usa pero cobró ventas aquí se regresa y se puede volver a agregar, aunque la hayan desactivado', async () => {
    await cobrada('A', { merchantAccountId: cuenta })
    const deA = await agregar('A', { includeInGlobal: true })
    await prisma.venuePaymentConfig.update({ where: { venueId: venue.A }, data: { primaryAccountId: deLaTerminal } })
    await prisma.merchantAccount.update({ where: { id: cuenta }, data: { active: false } })
    await quitarComercio({ venueId: venue.A, configId: deA.id })
    expect(await sinLigar('A')).toEqual(expect.arrayContaining([unComercio(cuenta, false), unComercio(deLaTerminal)]))
    expect(await agregar('A', { includeInGlobal: true })).toMatchObject({ venueId: venue.A, includeInGlobal: true })
  })

  it('🔴 y el canal en línea que desactivaron, también', async () => {
    const canal = await prisma.ecommerceMerchant.create({
      data: {
        venueId: venue.A,
        providerId: f,
        channelName: f,
        businessName: f,
        contactEmail: `${f}@example.test`,
        active: false,
        ...LLAVES(f),
      },
    })
    expect(await sinLigar('A')).toEqual([unComercio(cuenta)])
    await cobrada('A', { ecommerceMerchantId: canal.id })
    expect(await sinLigar('A')).toEqual([
      unComercio(cuenta),
      { kind: 'ecommerceMerchant', id: canal.id, nombre: f, seAgrega: true, enUso: false },
    ])
  })

  it('control — lo que cobró OTRA sucursal con esa cuenta, o ésta hace más de cinco años, no la trae', async () => {
    await cobrada('B', { merchantAccountId: deLaTerminal })
    await cobrada('A', { merchantAccountId: deLaTerminal }, new Date(Date.now() - 6 * 366 * 24 * 60 * 60 * 1000))
    expect(await sinLigar('A')).toEqual([unComercio(cuenta)])
    await expect(agregar('A', { merchantAccountId: deLaTerminal })).rejects.toThrow('Merchant not found')
  })

  describe('regresarlo a «Igual que tu negocio»', () => {
    it('🔴 quita sólo lo de esta sucursal, y vuelve a salir entre los que van igual que el negocio', async () => {
      const deA = await agregar('A', { autofacturaEnabled: false })
      await agregar('B')
      expect(await quitarComercio({ venueId: venue.A, configId: deA.id })).toMatchObject({ id: deA.id, merchantAccountId: cuenta })
      expect(await laFila('A')).toBeNull()
      expect(await sinLigar('A')).toEqual([unComercio(cuenta)])
      expect(await laFila('B')).not.toBeNull()
      expect(await qrDelNegocio('A')).toBe(true)
    })

    it('🔴 otra vez (respuesta perdida, doble toque) contesta igual de bien: ya no hay nada que quitar', async () => {
      const deA = await agregar('A')
      await quitarComercio({ venueId: venue.A, configId: deA.id })
      expect(await quitarComercio({ venueId: venue.A, configId: deA.id })).toBeNull()
    })

    it('🔴 quien tenía la lista vieja y le cambia algo no lo revive: 409 y sigue igual que el negocio', async () => {
      const deA = await agregar('A')
      await quitarComercio({ venueId: venue.A, configId: deA.id })
      await expect(agregar('A', { configId: deA.id, autofacturaEnabled: false })).rejects.toThrow(COMERCIO_YA_QUITADO)
      expect(await laFila('A')).toBeNull()
    })

    it('control — con la fila viva, editarla por su id la cambia; con el id de otra sucursal, no', async () => {
      const deA = await agregar('A')
      expect(await agregar('A', { configId: deA.id, autofacturaEnabled: false })).toMatchObject({ id: deA.id, autofacturaEnabled: false })
      await expect(agregar('B', { configId: deA.id, autofacturaEnabled: true })).rejects.toThrow(COMERCIO_YA_QUITADO)
      expect(await laFila('A')).toMatchObject({ fiscalEmisorId: rfc.A, autofacturaEnabled: false })
    })

    it('🔴 una sucursal no quita la de otra', async () => {
      const deA = await agregar('A')
      expect(await quitarComercio({ venueId: venue.B, configId: deA.id })).toBeNull()
      expect(await laFila('A')).not.toBeNull()
    })

    it('🔴 con varios RFC no se puede: sus ventas se quedarían sin saber con cuál facturar', async () => {
      const deA = await agregar('A', { autofacturaEnabled: true })
      await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
      await expect(quitarComercio({ venueId: venue.A, configId: deA.id })).rejects.toThrow(QUITAR_COMERCIO_VARIOS_RFC)
      expect(await laFila('A')).not.toBeNull()
    })
  })

  it('🔴 el alta sin decir la autofactura nace como la tenían sus ventas EN ESE MOMENTO, no como la leyó el panel', async () => {
    await agregar('A', { autofacturaEnabled: false })
    await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
    // El otro comercio está apagado y no cuenta: nace con lo del negocio.
    expect((await agregar('A', { merchantAccountId: deLaTerminal })).autofacturaEnabled).toBe(true)
    await prisma.fiscalEmisor.update({ where: { id: rfc.B }, data: { autofacturaSinComercio: false } })
    expect((await agregar('B')).autofacturaEnabled).toBe(false)
  })

  it('🔴 la cuenta que sólo tenía una terminal RETIRADA ya no sale', async () => {
    await prisma.terminal.create({
      data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', status: 'RETIRED', assignedMerchantIds: [deLaTerminal] },
    })
    expect(await sinLigar('A')).toEqual([unComercio(cuenta)])
  })

  it.each([{ includeInAccounting: false }, { fiscalEmisorId: `${f}-otro` }])(
    '🔴 agregar lo que ya quedó distinto sólo en %j ⇒ 409 y no se pisa',
    async cambio => {
      await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
      await agregar('A', { autofacturaEnabled: true })
      await agregar('A', { autofacturaEnabled: true, includeInAccounting: true, ...cambio })
      const antes = await laFila()
      await expect(agregar('A', { includeInAccounting: true })).rejects.toThrow(COMERCIO_YA_AGREGADO)
      expect(await laFila()).toEqual(antes)
    },
  )

  it('🔴 si sólo cambió la autofactura (el alta no la dice), contesta lo que quedó: apagada sigue apagada', async () => {
    await agregar('A', { autofacturaEnabled: false })
    expect((await agregar('A')).autofacturaEnabled).toBe(false)
    expect((await laFila())?.autofacturaEnabled).toBe(false)
  })

  it('🔴 dos paneles abiertos: agregar lo que otra persona ya agregó y apagó no lo vuelve a prender', async () => {
    await agregar('A')
    await agregar('A', { facturacionEnabled: false, autofacturaEnabled: true })
    await expect(agregar('A')).rejects.toThrow(COMERCIO_YA_AGREGADO)
    expect(await laFila()).toMatchObject({ facturacionEnabled: false, autofacturaEnabled: true })
  })

  it('control — el mismo alta dos veces (respuesta perdida o doble toque) contesta la que ya quedó', async () => {
    const primera = await agregar('A')
    expect(await agregar('A')).toEqual(primera)
  })

  it('control — lo que el dueño sí dice manda: en el alta y en un cambio', async () => {
    expect((await agregar('A', { autofacturaEnabled: false })).autofacturaEnabled).toBe(false)
    expect(await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })).toMatchObject({
      autofacturaEnabled: true,
      includeInGlobal: true,
    })
  })

  // hz:9d7aece9:D3: el interruptor del negocio para la factura global.
  describe('la factura global del negocio', () => {
    const guardarRfc = (o: Partial<Parameters<typeof upsertEmisor>[0]> = {}) =>
      upsertEmisor({
        venueId: venue.A,
        emisorId: rfc.A,
        rfc: 'AAA010101AAA',
        legalName: f,
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        ...o,
      })
    const elRfc = (id = rfc.A) => prisma.fiscalEmisor.findUniqueOrThrow({ where: { id } })
    const ANTES = new Date('2026-01-15T12:00:00Z')
    /** ¿El guardado hace que la global cuente desde hoy? Parte de una fecha vieja para verla moverse. */
    const cuentaDesdeHoy = async (guardar: () => Promise<unknown>) => {
      await prisma.fiscalEmisor.update({ where: { id: rfc.A }, data: { globalDesde: ANTES } })
      await guardar()
      return (await elRfc()).globalDesde!.getTime() !== ANTES.getTime()
    }

    it('🔴 la casilla: con un solo guardado entra la terminal y se prende la del negocio, sólo en esta sucursal', async () => {
      const antes = Date.now()
      expect(await agregar('A', { includeInGlobal: true, globalDelNegocio: true })).toMatchObject({ includeInGlobal: true })
      const a = await elRfc()
      expect(a.globalDelNegocio).toBe(true)
      expect(a.globalDesde!.getTime()).toBeGreaterThanOrEqual(antes)
      expect(await elRfc(rfc.B)).toMatchObject({ globalDelNegocio: false, globalDesde: null })
    })
    it('🔴 al revés: con un solo guardado sale la terminal y se apaga la del negocio; sin decirlo, sigue prendida', async () => {
      await agregar('A', { includeInGlobal: true, globalDelNegocio: true })
      const fuera = { autofacturaEnabled: true, includeInGlobal: false }
      await agregar('A', fuera)
      expect((await elRfc()).globalDelNegocio).toBe(true)
      expect(await cuentaDesdeHoy(() => agregar('A', { ...fuera, globalDelNegocio: false }))).toBe(false)
      expect((await elRfc()).globalDelNegocio).toBe(false)
      expect(await laFila()).toMatchObject({ includeInGlobal: false })
    })
    it('🔴 la casilla sobre un comercio que alguien ya quitó ⇒ 409 y no prende nada', async () => {
      const deA = await agregar('A')
      await quitarComercio({ venueId: venue.A, configId: deA.id })
      await expect(agregar('A', { configId: deA.id, includeInGlobal: true, globalDelNegocio: true })).rejects.toThrow(COMERCIO_YA_QUITADO)
      expect(await elRfc()).toMatchObject({ globalDelNegocio: false, globalDesde: null })
    })
    it('🔴 la casilla con varios RFC ⇒ 400 y no se guarda nada', async () => {
      await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
      await expect(agregar('A', { includeInGlobal: true, globalDelNegocio: true })).rejects.toThrow(MOTIVO_GLOBAL_VARIOS_RFC)
      expect(await laFila()).toBeNull()
      expect((await elRfc()).globalDelNegocio).toBe(false)
    })
    it.each([
      [true, undefined],
      [false, undefined],
      [true, false], // un panel de antes manda `false` en toda alta, sin que nadie lo eligiera
    ])(
      '🔴 agregar un comercio con la del negocio en %s y mandando %s: nace como la del negocio',
      async (globalDelNegocio, includeInGlobal) => {
        await prisma.fiscalEmisor.update({ where: { id: rfc.A }, data: { globalDelNegocio } })
        expect((await agregar('A', { includeInGlobal })).includeInGlobal).toBe(globalDelNegocio)
        // Otra vez (respuesta perdida): contesta la misma, no un 409.
        expect((await agregar('A', { includeInGlobal })).includeInGlobal).toBe(globalDelNegocio)
      },
    )
    it('🔴 con varios RFC nace fuera: no se sabe si le toca', async () => {
      await prisma.fiscalEmisor.update({ where: { id: rfc.A }, data: { globalDelNegocio: true } })
      await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
      expect((await agregar('A', { includeInGlobal: undefined })).includeInGlobal).toBe(false)
    })
    it('un cambio que no la dice no la mueve', async () => {
      const deA = await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })
      const r = await agregar('A', { configId: deA.id, autofacturaEnabled: false, includeInGlobal: undefined })
      expect(r).toMatchObject({ autofacturaEnabled: false, includeInGlobal: true })
    })

    describe('desde cuándo cuenta: sólo se mueve cuando entran ventas nuevas', () => {
      it.each([
        ['prender la del negocio', { globalDelNegocio: true }],
        ['prender «fuera de la terminal»', { includeOffTerminalSalesInGlobal: true }],
        ['prender «Facturar efectivo»', { invoiceCashSales: true }],
      ])('🔴 %s ⇒ sí; volver a guardarlo igual, cambiar el nombre o apagarlo ⇒ no', async (_caso, prender) => {
        expect(await cuentaDesdeHoy(() => guardarRfc(prender))).toBe(true)
        expect(await cuentaDesdeHoy(() => guardarRfc({ ...prender, legalName: `${f} S.A.` }))).toBe(false)
        const apagar = Object.fromEntries(Object.keys(prender).map(k => [k, false]))
        expect(await cuentaDesdeHoy(() => guardarRfc(apagar))).toBe(false)
        expect(await cuentaDesdeHoy(() => guardarRfc(prender))).toBe(true) // y otra vez al volver a prenderlo
      })
      it('🔴 meter un comercio a la global ⇒ sí, aunque ya entraran otros; sacarlo ⇒ no', async () => {
        await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
        await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })
        const otra = { merchantAccountId: deLaTerminal, autofacturaEnabled: true }
        expect(await cuentaDesdeHoy(() => agregar('A', { ...otra, includeInGlobal: true }))).toBe(true)
        expect(await cuentaDesdeHoy(() => agregar('A', { ...otra, includeInGlobal: false }))).toBe(false)
      })
      it('🔴 agregar un comercio que ya entraba por la del negocio ⇒ no: nada nuevo; regresar uno que estaba fuera ⇒ sí', async () => {
        await guardarRfc({ globalDelNegocio: true })
        expect(await cuentaDesdeHoy(() => agregar('A', { includeInGlobal: undefined }))).toBe(false)
        const fila = await agregar('A', { autofacturaEnabled: true, includeInGlobal: false })
        expect(await cuentaDesdeHoy(() => quitarComercio({ venueId: venue.A, configId: fila.id }))).toBe(true)
      })
      it('🔴 pasar un comercio a otro RFC ⇒ sólo en el RFC que lo recibe', async () => {
        await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
        await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })
        const mover = () => agregar('A', { autofacturaEnabled: true, includeInGlobal: true, fiscalEmisorId: `${f}-otro` })
        expect(await cuentaDesdeHoy(mover)).toBe(false)
        expect((await elRfc(`${f}-otro`)).globalDesde).not.toBeNull()
      })
      it('🔴 dos personas a la vez, una saca el único comercio y otra mete otro: queda con fecha', async () => {
        await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
        await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })
        await prisma.fiscalEmisor.update({ where: { id: rfc.A }, data: { globalDesde: null } })
        await Promise.all([
          agregar('A', { autofacturaEnabled: true, includeInGlobal: false }),
          agregar('A', { merchantAccountId: deLaTerminal, autofacturaEnabled: true, includeInGlobal: true }),
        ])
        expect((await elRfc()).globalDesde).not.toBeNull()
      })
    })
  })
})
