/**
 * Un gasto, su póliza y su pago dicen siempre lo mismo, aunque dos personas lo toquen a la vez (hz:57ef22f9:D3, Codex plan r1 #1 y #2).
 *
 * 🔴 POR QUÉ EXISTE: la póliza se guardaba en una operación y el gasto en otra. Si uno generaba pólizas mientras otro lo marcaba
 * pagado, quedaba «Pagado» con su deuda viva en Proveedores; y dos pagos a la vez dejaban la póliza en caja y el gasto por
 * transferencia. Contra PostgreSQL real: un mock no tiene dos conexiones.
 */
import { closePeriod, reopenPeriod } from '@/services/fiscal/accountingPeriodLock.service'
import { createExpense, getAcreditablePagado, importExpenseFromXml, type CreateExpenseInput } from '@/services/fiscal/expense.service'
import { generateExpensePoliciesForVenue, markExpensePaid } from '@/services/fiscal/expensePosting.service'
import prisma from '@/utils/prismaClient'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

const nadie = { staffId: null }
const pagoCon = (formaPago: string) => ({ fechaPago: '2026-06-20', formaPago })

describe('gasto, póliza y pago a la vez', () => {
  let x: Negocio
  beforeAll(async () => {
    x = await nuevoNegocio()
  })
  afterAll(async () => {
    if (!x) return
    await prisma.expense.deleteMany({ where: { organizationId: x.organizationId } })
    await limpiarNegocios()
  })

  /** Factura a crédito de $2,900 (IVA $400): en efectivo deja de ser deducible; por transferencia, no. */
  const aCredito = async (folio: string) =>
    (
      await createExpense(
        x.venueId,
        {
          proveedorRfc: 'AAA010101AAA',
          proveedorNombre: 'Taller',
          fechaEmision: '2026-06-10',
          metodoPago: 'PPD',
          subtotalCents: 2500_00,
          ivaCents: 400_00,
          totalCents: 2900_00,
          folio,
        },
        nadie,
      )
    ).id

  /** Saldo (debe − haber) de cada cuenta, sólo con las pólizas de ESTE gasto. */
  async function saldos(expenseId: string) {
    const lineas = await prisma.journalLine.findMany({
      where: { journalEntry: { organizationId: x.organizationId, sourceId: expenseId } },
      select: { debitCents: true, creditCents: true, ledgerAccount: { select: { code: true } } },
    })
    const s: Record<string, number> = {}
    for (const l of lineas) s[l.ledgerAccount.code] = (s[l.ledgerAccount.code] ?? 0) + l.debitCents - l.creditCents
    return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== 0))
  }

  const EN_EFECTIVO = { '601.84': 2900_00, '101.01': -2900_00 }
  const POR_TRANSFERENCIA = { '601.84': 2500_00, '118.01': 400_00, '102.01': -2900_00 }

  /** Lo que diga el gasto es lo que dicen sus pólizas; si alguien ganó a medias, se vuelve a intentar como lo haría la persona. */
  async function comprobar(expenseId: string) {
    let e = await prisma.expense.findUniqueOrThrow({ where: { id: expenseId } })
    if (e.paymentStatus !== 'PAID') await markExpensePaid(x.venueId, expenseId, pagoCon('01'), nadie)
    await generateExpensePoliciesForVenue(x.venueId)
    e = await prisma.expense.findUniqueOrThrow({ where: { id: expenseId } })
    expect(e).toMatchObject({ paymentStatus: 'PAID', posted: true })
    expect(e.deducible).toBe(e.formaPago !== '01')
    expect(await saldos(expenseId)).toEqual(e.formaPago === '01' ? EN_EFECTIVO : POR_TRANSFERENCIA)
  }

  it('generar pólizas mientras otro lo marca pagado: no queda pagado con la deuda viva', async () => {
    for (let i = 0; i < 12; i++) {
      const id = await aCredito(`G-${i}`)
      const [generar] = await Promise.allSettled([
        generateExpensePoliciesForVenue(x.venueId),
        new Promise(r => setTimeout(r, i * 4)).then(() => markExpensePaid(x.venueId, id, pagoCon('01'), nadie)),
      ])
      // Quien generaba no tiene que volver a hacerlo: si el pago ganó, se vuelve a leer y sale ya pagado.
      // Entonces son dos pólizas, la compra y el pago, porque se pagó otro día (hz:5c5a6715:D3).
      expect(generar).toMatchObject({ status: 'fulfilled', value: { skipped: 0 } })
      expect([1, 2]).toContain((generar as PromiseFulfilledResult<{ posted: number }>).value.posted)
      await comprobar(id)
    }
  })

  it('honorarios en efectivo: no se deducen, pero lo que se le retuvo a la persona se sigue debiendo al SAT', async () => {
    const e = await createExpense(
      x.venueId,
      {
        proveedorRfc: 'HOAA800101AB1',
        proveedorNombre: 'Honorarios',
        fechaEmision: '2026-05-10',
        categoria: 'HONORARIOS',
        formaPago: '01',
        subtotalCents: 3000_00,
        ivaCents: 480_00,
        ivaRetenidoCents: 320_00,
        isrRetenidoCents: 300_00,
        totalCents: 2860_00,
      },
      nadie,
    )
    expect(e).toMatchObject({ deducible: false, ivaAcreditable: false })
    expect(await getAcreditablePagado(x.venueId, '2026-05')).toMatchObject({
      acreditablePagadoCents: 0,
      expenseCount: 0,
      ivaRetenidoTercerosCents: 320_00,
      isrRetenidoTercerosCents: 300_00,
    })
  })

  const xmlDe = (clave: string, uuid: string, forma = 'FormaPago="01"', tipo = 'I') => `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Fecha="2026-04-10T10:00:00" TipoDeComprobante="${tipo}" MetodoPago="PUE" ${forma} Moneda="MXN" SubTotal="1000.00" Total="1160.00">
  <cfdi:Emisor Rfc="GAS010101AB1" Nombre="GASOLINERA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${x.rfc}" UsoCFDI="G03"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="${clave}" Cantidad="1" ValorUnitario="1000.00" Importe="1000.00" Descripcion="Concepto"/></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="160.00"><cfdi:Traslados><cfdi:Traslado Base="1000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="160.00"/></cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital UUID="${uuid}"/></cfdi:Complemento>
</cfdi:Comprobante>`

  it('🔴 lo que se le retuvo al proveedor se acredita el mes siguiente al del pago, una sola vez, también de diciembre a enero (hz:f2a864fc:D2)', async () => {
    const honorarios = { categoria: 'HONORARIOS' as const, ivaRetenidoCents: 106_67, isrRetenidoCents: 100_00, totalCents: 953_33 }
    const base = { proveedorRfc: 'HOBB800101AB1', proveedorNombre: 'Honorarios', subtotalCents: 1000_00, ivaCents: 160_00, formaPago: '03' }
    await createExpense(x.venueId, { ...base, ...honorarios, fechaEmision: '2028-12-10' }, nadie)
    const acreditable = async (mes: string) => (await getAcreditablePagado(x.venueId, mes))!.acreditablePagadoCents
    expect([await acreditable('2028-12'), await acreditable('2029-01'), await acreditable('2029-02')]).toEqual([53_33, 106_67, 0])
    // Lo que hay que enterar es de lo que se retuvo en el mes: no se recorre.
    expect(await getAcreditablePagado(x.venueId, '2028-12')).toMatchObject({
      ivaRetenidoTercerosCents: 106_67,
      retenidoPorAcreditarCents: 106_67,
    })
    expect(await getAcreditablePagado(x.venueId, '2029-01')).toMatchObject({
      ivaRetenidoTercerosCents: 0,
      retenidoMesAnteriorCents: 106_67,
    })
  })

  it('🔴 factura de hotel con impuesto y retención del estado: entra, el IVA no cambia y su póliza cuadra (hz:f2a864fc:D1)', async () => {
    const hotel = xmlDe('90111800', '6F9619FF-8B86-4D01-B42D-00CF4FC964FA', 'FormaPago="03"')
      .replace('Total="1160.00"', 'Total="1170.00"')
      .replace(
        '<cfdi:Complemento>',
        '<cfdi:Complemento><implocal:ImpuestosLocales xmlns:implocal="http://www.sat.gob.mx/implocal" version="1.0" TotaldeRetenciones="20.00" TotaldeTraslados="30.00"/>',
      )
    const e = await importExpenseFromXml(x.venueId, hotel, nadie)
    expect(e).toMatchObject({ ivaCents: 160_00, impuestosLocalesCents: 30_00, retencionesLocalesCents: 20_00, totalCents: 1170_00 })
    expect(await generateExpensePoliciesForVenue(x.venueId, { period: '2026-04' })).toMatchObject({ skipped: 0, missingMappings: [] })
    expect(await saldos(e.id)).toEqual({ '601.84': 1030_00, '118.01': 160_00, '216.12': -20_00, '102.01': -1170_00 })
  })

  it('factura de gasolina importada: entra como combustible, y en efectivo no es deducible aunque sea poco', async () => {
    const magna = await importExpenseFromXml(x.venueId, xmlDe('15101514', '6F9619FF-8B86-4D01-B42D-00CF4FC964F1'), nadie)
    expect(magna).toMatchObject({ categoria: 'COMBUSTIBLE', formaPago: '01', deducible: false, ivaAcreditable: false })
    // El gas LP de la cocina no mueve un vehículo: la regla de combustible no es para él.
    const gasLp = await importExpenseFromXml(x.venueId, xmlDe('15111510', '6F9619FF-8B86-4D01-B42D-00CF4FC964F2'), nadie)
    expect(gasLp).toMatchObject({ categoria: 'GASTO_GENERAL', deducible: true, ivaAcreditable: true })
  })

  it('factura de contado que no dice con qué se pagó (sin FormaPago, 99 o una clave que no existe): entra pendiente, no como pagada desde el banco', async () => {
    const casos = [
      ['', '6F9619FF-8B86-4D01-B42D-00CF4FC964F3'],
      ['FormaPago="99"', '6F9619FF-8B86-4D01-B42D-00CF4FC964F4'],
      ['FormaPago="1"', '6F9619FF-8B86-4D01-B42D-00CF4FC964F5'],
      ['FormaPago="00"', '6F9619FF-8B86-4D01-B42D-00CF4FC964F8'],
      ['FormaPago="98"', '6F9619FF-8B86-4D01-B42D-00CF4FC964F9'],
    ]
    for (const [forma, uuid] of casos) {
      const e = await importExpenseFromXml(x.venueId, xmlDe('15101514', uuid, forma), nadie)
      expect(e).toMatchObject({ metodoPago: 'PUE', paymentStatus: 'UNPAID', categoria: 'COMBUSTIBLE' })
    }
  })

  it('nota de crédito del proveedor sin forma de pago: no es una compra, no se pide pagarla', async () => {
    const e = await importExpenseFromXml(x.venueId, xmlDe('84111506', '6F9619FF-8B86-4D01-B42D-00CF4FC964F6', 'FormaPago="99"', 'E'), nadie)
    expect(e).toMatchObject({ comprobanteTipo: 'EGRESO', paymentStatus: 'PAID' })
  })

  /**
   * hz:5c5a6715:D3 — pagado otro día que el de la factura y sin pólizas todavía. Salía UNA, con la fecha de la factura: el dinero salía
   * del banco y el IVA se acreditaba en enero, aunque se pagó en febrero (y la declaración sí lo cuenta en febrero).
   */
  describe('pagado otro día, antes de generar pólizas', () => {
    const compra = async (folio: string, mas: Partial<CreateExpenseInput> = {}) =>
      (
        await createExpense(
          x.venueId,
          {
            proveedorRfc: 'BBB010101BB1',
            proveedorNombre: 'Proveedor',
            fechaEmision: '2027-01-28',
            metodoPago: 'PPD',
            subtotalCents: 1000_00,
            ivaCents: 160_00,
            totalCents: 1160_00,
            folio,
            ...mas,
          },
          nadie,
        )
      ).id
    const pagar = (id: string, formaPago = '03', fechaPago = '2027-02-05') =>
      markExpensePaid(x.venueId, id, { fechaPago, formaPago }, nadie)
    const generar = () => generateExpensePoliciesForVenue(x.venueId, { period: '2027-01' })

    /** Las pólizas de un gasto: fecha, mes, concepto y sus renglones, en orden. */
    async function polizasDe(expenseId: string) {
      const filas = await prisma.journalEntry.findMany({
        where: { organizationId: x.organizationId, sourceId: expenseId },
        orderBy: [{ date: 'asc' }, { folio: 'asc' }],
        include: { lines: { include: { ledgerAccount: { select: { code: true } } } } },
      })
      return filas.map(f => ({
        fecha: f.date.toISOString().slice(0, 10),
        mes: f.period,
        concepto: f.concept.split(' · ')[0],
        renglones: Object.fromEntries(f.lines.map(l => [l.ledgerAccount.code, l.debitCents - l.creditCents])),
      }))
    }

    it('enero queda con la deuda; febrero, con la salida del banco y el IVA acreditable', async () => {
      const id = await compra('D-1')
      await pagar(id)
      expect(await generar()).toMatchObject({ candidates: 1, posted: 2, skipped: 0 })
      expect(await polizasDe(id)).toEqual([
        { fecha: '2027-01-28', mes: '2027-01', concepto: 'Gasto', renglones: { '601.84': 1000_00, '119.01': 160_00, '201.01': -1160_00 } },
        {
          fecha: '2027-02-05',
          mes: '2027-02',
          concepto: 'Pago gasto',
          renglones: { '201.01': 1160_00, '102.01': -1160_00, '118.01': 160_00, '119.01': -160_00 },
        },
      ])
      // El libro y la declaración cuentan el IVA en el mismo mes.
      expect(await getAcreditablePagado(x.venueId, '2027-01')).toMatchObject({ acreditablePagadoCents: 0 })
      expect(await getAcreditablePagado(x.venueId, '2027-02')).toMatchObject({ acreditablePagadoCents: 160_00 })
      expect(await prisma.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ posted: true, paymentStatus: 'PAID' })
      expect(await generar()).toMatchObject({ candidates: 0, posted: 0 }) // repetir no duplica
      expect(await polizasDe(id)).toHaveLength(2)
    })

    it('da lo mismo generar antes o después de pagar: transferencia, efectivo, contado que se pagó después, honorarios con retenciones, redondeo y pago adelantado', async () => {
      const casos: Array<[string, Partial<CreateExpenseInput>, string, string]> = [
        ['transferencia', {}, '03', '2027-02-05'],
        ['efectivo', {}, '01', '2027-02-05'],
        ['contado', { metodoPago: 'PUE', paid: false }, '04', '2027-01-30'],
        [
          'honorarios',
          { categoria: 'HONORARIOS', ivaRetenidoCents: 106_67, isrRetenidoCents: 100_00, totalCents: 953_33 },
          '03',
          '2027-02-05',
        ],
        ['redondeo', { totalCents: 1160_01 }, '03', '2027-02-05'],
        ['pagado antes de que llegara la factura', {}, '03', '2027-01-20'],
      ]
      for (const [caso, mas, forma, fecha] of casos) {
        const antes = await compra(`A-${caso}`, mas)
        await generar()
        await pagar(antes, forma, fecha)
        const despues = await compra(`B-${caso}`, mas)
        await pagar(despues, forma, fecha)
        await generar()
        expect({ caso, polizas: await polizasDe(despues) }).toEqual({ caso, polizas: await polizasDe(antes) })
      }
    })

    it('efectivo de más de $2,000: el IVA va al costo desde la compra y no aparece como acreditable en ningún mes', async () => {
      const id = await compra('D-2', { subtotalCents: 2500_00, ivaCents: 400_00, totalCents: 2900_00 })
      await pagar(id, '01')
      await generar()
      expect((await polizasDe(id)).map(p => p.renglones)).toEqual([
        { '601.84': 2900_00, '201.01': -2900_00 },
        { '201.01': 2900_00, '101.01': -2900_00 },
      ])
    })

    it('quien registró el gasto en efectivo dijo que sí se deduce: la póliza del pago le hace caso, igual que la declaración', async () => {
      const id = await compra('D-3', {
        subtotalCents: 2500_00,
        ivaCents: 400_00,
        totalCents: 2900_00,
        metodoPago: 'PUE',
        paid: true,
        formaPago: '01',
        fechaPago: '2027-02-05',
        deducible: true,
      })
      await generar()
      expect((await polizasDe(id))[1].renglones).toMatchObject({ '118.01': 400_00, '119.01': -400_00 })
    })

    it('pagado el mismo día de la factura: una sola póliza, como siempre', async () => {
      const id = await compra('D-4')
      await pagar(id, '03', '2027-01-28')
      expect(await generar()).toMatchObject({ posted: 1 })
      expect(await polizasDe(id)).toEqual([
        { fecha: '2027-01-28', mes: '2027-01', concepto: 'Gasto', renglones: { '601.84': 1000_00, '118.01': 160_00, '102.01': -1160_00 } },
      ])
    })

    it('el mes en que se pagó está cerrado: ese gasto se queda sin pólizas y lo dice; los demás sí salen, y al reabrir se completa', async () => {
      const cerrado = await compra('D-5')
      await pagar(cerrado, '03', '2026-12-30') // se pagó antes de que llegara la factura, y diciembre ya se cerró
      const otro = await compra('D-6')
      await closePeriod(x.venueId, '2026-12', nadie)
      await expect(generar()).rejects.toThrow(
        /^1 gasto se quedó sin póliza\. El periodo 2026-12 está cerrado\. .*vuelve a generarlas\. Las demás sí se generaron \(1\)\.$/,
      )
      expect(await polizasDe(cerrado)).toEqual([])
      expect(await prisma.expense.findUniqueOrThrow({ where: { id: cerrado } })).toMatchObject({ posted: false })
      expect(await polizasDe(otro)).toHaveLength(1)
      await reopenPeriod(x.venueId, '2026-12', nadie)
      expect(await generar()).toMatchObject({ posted: 2 })
      expect((await polizasDe(cerrado)).map(p => p.mes)).toEqual(['2026-12', '2027-01'])
    })

    // Codex r1 #1, #3 y #5: con la compra guardada y el pago no, reasignar Proveedores y volver a generar dejaba la deuda abierta en la
    // cuenta de antes, y el gasto decía «Posteado».
    it('una cuenta inactiva: ese gasto se queda sin ninguna de las dos, los demás salen, y al corregirla se completa', async () => {
      const activa = (code: string, isActive: boolean) =>
        prisma.ledgerAccount.updateMany({ where: { organizationId: x.organizationId, rfc: x.rfc, code }, data: { isActive } })
      for (const code of ['201.01', '102.01']) {
        const id = await compra(`D-7-${code}`)
        await pagar(id)
        const otro = await compra(`D-7-${code}-otro`)
        await pagar(otro, '01', '2027-01-28') // en caja y el mismo día: no usa ninguna de las dos cuentas
        await activa(code, false)
        await expect(generar()).rejects.toThrow(new RegExp(`cuenta inactiva: ${code} .*Las demás sí se generaron \\(1\\)`))
        expect(await polizasDe(id)).toEqual([])
        expect(await prisma.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ posted: false, journalEntryId: null })
        expect(await polizasDe(otro)).toHaveLength(1)
        await activa(code, true)
        expect(await generar()).toMatchObject({ posted: 2 })
        expect((await polizasDe(id)).map(p => p.concepto)).toEqual(['Gasto', 'Pago gasto'])
        expect(await saldos(id)).toEqual({ '601.84': 1000_00, '118.01': 160_00, '102.01': -1160_00 })
      }
    })

    it('una factura tan grande que su pago no cabe en una póliza: ninguna de las dos, y lo dice', async () => {
      const id = await compra('D-8', { subtotalCents: 17_000_000_00, ivaCents: 2_720_000_00, totalCents: 19_720_000_00 })
      await pagar(id)
      await expect(generar()).rejects.toThrow('$21,474,836.47')
      expect(await polizasDe(id)).toEqual([])
      await prisma.expense.delete({ where: { id } })
    })

    it('una fecha que no existe se rechaza: JavaScript la pasaba al mes siguiente y la declaración se quedaba en febrero', async () => {
      await expect(compra('D-9', { paid: true, fechaPago: '2027-02-29' })).rejects.toThrow("La fecha de pago '2027-02-29' no es válida.")
      await expect(compra('D-9', { fechaEmision: '2027-02-30' })).rejects.toThrow("La fecha de emisión '2027-02-30' no es válida.")
      const id = await compra('D-9')
      await expect(pagar(id, '03', '2027-02-29')).rejects.toThrow("La fecha de pago '2027-02-29' no es válida.")
      expect(await prisma.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ paymentStatus: 'UNPAID', fechaPago: null })
      await prisma.expense.delete({ where: { id } })
    })

    it('dos personas generan a la vez: una compra y un pago, no cuatro', async () => {
      for (let i = 0; i < 8; i++) {
        const id = await compra(`E-${i}`)
        await pagar(id)
        const r = await Promise.allSettled([generar(), generar()])
        expect(r.filter(y => y.status === 'fulfilled').length).toBeGreaterThan(0)
        await generar()
        expect((await polizasDe(id)).map(p => p.concepto)).toEqual(['Gasto', 'Pago gasto'])
        expect(await prisma.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ posted: true })
      }
    })
  })

  it('dos lo pagan a la vez, uno en efectivo y otro por transferencia: el gasto y la póliza dicen lo mismo', async () => {
    for (let i = 0; i < 12; i++) {
      const id = await aCredito(`P-${i}`)
      await generateExpensePoliciesForVenue(x.venueId)
      const r = await Promise.allSettled([
        markExpensePaid(x.venueId, id, pagoCon('01'), nadie),
        markExpensePaid(x.venueId, id, pagoCon('03'), nadie),
      ])
      expect(r.filter(y => y.status === 'fulfilled' && y.value.marked)).toHaveLength(1)
      await comprobar(id)
    }
  })
})
