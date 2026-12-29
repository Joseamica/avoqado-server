/**
 * Un gasto, su póliza y su pago dicen siempre lo mismo, aunque dos personas lo toquen a la vez (hz:57ef22f9:D3, Codex plan r1 #1 y #2).
 *
 * 🔴 POR QUÉ EXISTE: la póliza se guardaba en una operación y el gasto en otra. Si uno generaba pólizas mientras otro lo marcaba
 * pagado, quedaba «Pagado» con su deuda viva en Proveedores; y dos pagos a la vez dejaban la póliza en caja y el gasto por
 * transferencia. Contra PostgreSQL real: un mock no tiene dos conexiones.
 */
import { createExpense, getAcreditablePagado, importExpenseFromXml } from '@/services/fiscal/expense.service'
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
      expect(generar).toMatchObject({ status: 'fulfilled', value: { posted: 1, skipped: 0 } })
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
