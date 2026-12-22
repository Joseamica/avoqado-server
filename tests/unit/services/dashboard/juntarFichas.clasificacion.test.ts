/**
 * hz:95925cb6:D13 — juntar fichas: TODO lo que guarda el id de una ficha de cliente está clasificado como «se mueve» o «frena».
 *
 * Las tablas con llave foránea a `Customer` se clasifican solas (lo que no se mueve, frena). Las que guardan el id SIN llave foránea
 * no las ve el esquema como relación: esta prueba las busca por nombre de campo y falla si aparece una nueva sin clasificar, para que
 * nadie junte fichas dejando algo colgando de la que se fue.
 */
import { Prisma } from '@prisma/client'
import { SE_MUEVEN, SUELTAS_QUE_FRENAN, tablasQueFrenan } from '@/services/dashboard/juntarFichas.service'

/** Campos que se llaman parecido pero NO son una ficha de cliente de Avoqado (son de Stripe o de Facturapi). */
const NO_SON_FICHAS = new Set(['Venue.stripeCustomerId', 'HybridPurchase.stripeCustomerId', 'BillingTaxProfile.facturapiCustomerId'])

describe('juntar fichas · clasificación de lo que cuelga de una ficha', () => {
  const clave = (t: { modelo: string; campo: string }) => `${t.modelo}.${t.campo}`
  const clasificadas = new Set([...SE_MUEVEN, ...tablasQueFrenan()].map(clave))

  it('toda llave foránea a Customer se mueve o frena (la tarjeta de sellos la mueve el libro de sellos)', () => {
    for (const m of Prisma.dmmf.datamodel.models) {
      for (const f of m.fields) {
        if (f.kind !== 'object' || f.type !== 'Customer' || !f.relationFromFields?.length) continue
        for (const campo of f.relationFromFields) {
          if (m.name === 'StampCard') continue
          expect({ campo: `${m.name}.${campo}`, clasificada: clasificadas.has(`${m.name}.${campo}`) }).toEqual({
            campo: `${m.name}.${campo}`,
            clasificada: true,
          })
        }
      }
    }
  })

  it('todo campo que guarda el id de una ficha SIN llave foránea está en SE_MUEVEN o en SUELTAS_QUE_FRENAN', () => {
    const conLlave = new Set<string>()
    for (const m of Prisma.dmmf.datamodel.models)
      for (const f of m.fields)
        if (f.kind === 'object' && f.relationFromFields) f.relationFromFields.forEach(c => conLlave.add(`${m.name}.${c}`))
    const sueltas = new Set([...SE_MUEVEN, ...SUELTAS_QUE_FRENAN].map(clave))
    const sinClasificar: string[] = []
    for (const m of Prisma.dmmf.datamodel.models) {
      for (const f of m.fields) {
        const c = `${m.name}.${f.name}`
        if (f.kind !== 'scalar' || !/customerid$/i.test(f.name) || conLlave.has(c) || NO_SON_FICHAS.has(c)) continue
        if (!sueltas.has(c)) sinClasificar.push(c)
      }
    }
    expect(sinClasificar).toEqual([])
  })

  it('lo que se mueve y lo que frena no se enciman', () => {
    const mueve = new Set(SE_MUEVEN.map(clave))
    expect(
      tablasQueFrenan()
        .map(clave)
        .filter(c => mueve.has(c)),
    ).toEqual([])
  })
})
