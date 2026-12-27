/**
 * hz:e6676f0f:D1: los extras de un grupo salen siempre en el orden en que se capturaron (el de la tienda en línea). Sin decirlo en la
 * consulta, Postgres mandaba al final el extra que se editara y el mesero encontraba otro en su lugar. Contra Postgres REAL.
 */
import type { NextFunction, Request, Response } from 'express'

import { listProducts } from '@/controllers/mobile/product.mobile.controller'
import {
  createModifierGroup,
  getMenuById,
  getModifierGroupById,
  getModifierGroups,
  updateModifier,
  updateModifierGroup,
} from '@/services/dashboard/menu.dashboard.service'
import { getProduct, getProductByBarcode, getProducts } from '@/services/dashboard/product.dashboard.service'
import { buildMenuSnapshot } from '@/services/delivery-channels/core/menuSnapshot.service'
import prisma from '@/utils/prismaClient'
import { conProducto, limpiarNegocios, nuevoNegocio } from '../fiscal/exclusionContable.fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

jest.setTimeout(120_000)

const CAPTURADOS = ['Ranch', 'BBQ', 'Chipotle']
afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

const nombres = (grupo: { modifiers: { name: string }[] }) => grupo.modifiers.map(m => m.name)

it('editar un extra no lo mueve de lugar en ninguna lectura del menú', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  const { venueId } = x
  const { productId } = await conProducto(x)
  const creado = (await createModifierGroup(venueId, {
    name: 'Aderezos',
    modifiers: CAPTURADOS.map(name => ({ name, price: 10 })),
  } as any)) as any
  expect(nombres(creado)).toEqual(CAPTURADOS)
  await prisma.productModifierGroup.create({ data: { productId, groupId: creado.id } })
  const producto = await prisma.product.findUniqueOrThrow({ where: { id: productId } })
  const menu = await prisma.menu.create({ data: { venueId, name: 'Menú', categories: { create: { categoryId: producto.categoryId } } } })

  await updateModifier(venueId, creado.id, creado.modifiers[0].id, { price: 12 })
  // Postgres puede leer por la tabla o por el índice de `groupId`, y un cambio de precio a veces no mueve el índice. Cambiar esa columna
  // y regresarla mueve los dos: sin el orden en la consulta, la prueba falla lea como lea.
  const otro = await prisma.modifierGroup.create({ data: { venueId, name: 'Otro', active: false } })
  // El hueco donde cae la fila lo elige Postgres, y puede ser el primero otra vez: se mueve la siguiente hasta que el orden ya no sea el capturado.
  const enLaTabla = async () =>
    (await prisma.$queryRaw<{ name: string }[]>`SELECT name FROM "Modifier" WHERE "groupId" = ${creado.id} ORDER BY ctid`).map(f => f.name)
  for (let i = 0; i < 12 && (i === 0 || String(await enLaTabla()) === String(CAPTURADOS)); i++)
    for (const groupId of [otro.id, creado.id])
      await prisma.modifier.update({ where: { id: creado.modifiers[i % 3].id }, data: { groupId } })
  expect(await enLaTabla()).not.toEqual(CAPTURADOS)

  const delProducto = (p: any) => nombres(p.modifierGroups[0].group)
  const enCaja = await new Promise<any>((resolve, reject) => {
    const res = {
      status: () => res,
      setHeader: () => res,
      set: () => res,
      type: () => res,
      json: resolve,
      send: (b: string) => resolve(JSON.parse(b)),
    }
    void listProducts(
      { params: { venueId }, query: {}, headers: {}, get: () => undefined } as unknown as Request,
      res as unknown as Response,
      reject as NextFunction,
    )
  })
  const lecturas = {
    'lista de productos (terminal y panel)': delProducto((await getProducts(venueId)).find(p => p.id === productId)),
    'lista de productos (tableta y PC)': delProducto((enCaja.data ?? enCaja.products).find((p: any) => p.id === productId)),
    'ficha del producto': delProducto(await getProduct(venueId, productId)),
    'código de barras': delProducto(await getProductByBarcode(venueId, producto.sku)),
    menú: delProducto(((await getMenuById(venueId, menu.id)) as any).categories[0].category.products[0]),
    'menú de reparto': nombres((await buildMenuSnapshot(venueId)).categories[0].products[0].modifierGroups[0]),
    'grupos del panel': nombres(((await getModifierGroups(venueId)) as any)[0]),
    'un grupo del panel': nombres(await getModifierGroupById(venueId, creado.id)),
    'al guardar el grupo': nombres(await updateModifierGroup(venueId, creado.id, { name: 'Aderezos 2' })),
  }
  expect(lecturas).toEqual(Object.fromEntries(Object.keys(lecturas).map(k => [k, CAPTURADOS])))
})
